import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { ProxySecrets, parseProxyUrl } from './proxy-secrets.js';
import { z } from 'zod';
import { ProxyAgent, buildConnector } from 'undici';
import type { PoolKvStorage } from './core-storage.js';

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/);
const sshProfileSchema = z.object({
  id, version: z.number().int().positive(), label: z.string().min(1).max(120),
  node: id, hostIds: z.array(id).min(1).max(32),
  transport: z.literal('ssh-connect'),
  // A fleet-owned SSH LocalForward. Never a credential-bearing public proxy.
  endpoint: z.string().url().refine(value => {
    const u = new URL(value);
    return u.protocol === 'http:' && u.hostname === '127.0.0.1' && !!u.port &&
      !u.username && !u.password && u.pathname === '/' && !u.search && !u.hash;
  }),
  dns: z.literal('remote'), ipv4: z.literal(true), ipv6: z.literal(false),
  failure: z.literal('closed'),
  expectedExit: z.array(z.ipv4()).min(1).max(16),
  assurance: z.literal('proxy-enforced'),
}).strict();
const httpProfileSchema = z.object({
  id, version:z.number().int().positive(),label:z.string().min(1).max(120),
  hostIds:z.array(id).min(1).max(32),transport:z.literal('http-connect'),
  endpoint:z.string().max(2048).refine(value=>{try{const u=parseProxyUrl(value);return !u.username&&!u.password;}catch{return false;}}),
  secretRef:z.string().uuid(), failure:z.literal('closed'),
}).strict();
export const egressProfileSchema=z.discriminatedUnion('transport',[sshProfileSchema,httpProfileSchema]);
export const accountProxyInputSchema=z.object({accountId:z.string().uuid(),url:z.string().min(1).max(4096)}).strict();
export type EgressProfile = z.infer<typeof egressProfileSchema>;
const refSchema = z.object({id, version:z.number().int().positive()}).strict();
export const egressStateSchema = z.object({schema:z.literal(1),profiles:z.array(egressProfileSchema).max(128),
  bindings:z.record(z.string().uuid(),refSchema),
  pins:z.record(z.string().max(2048),z.object({accountId:z.string().uuid(),ref:refSchema}).strict()).default({}),
  // Absence of a profile is also an immutable route decision. Keep it per
  // account so unassigned providers retain their existing selection policy.
  unassigned:z.record(z.string().max(2048),z.array(z.string().uuid()).min(1).max(128)).default({}),
  assignmentBlocked:z.boolean().default(false),
}).strict();
type EgressState = z.infer<typeof egressStateSchema>;
const egressPinRowSchema = z.object({
  session_key: z.string().max(2048),
  account_id: z.string().uuid(),
  profile_id: id,
  profile_version: z.number().int().positive(),
});
const egressUnassignedRowSchema = z.object({
  session_key: z.string().max(2048),
  account_id: z.string().uuid(),
});
const threadRouteKeySchema = z.tuple([
  z.string().min(1),
  z.string().nullable(),
  z.string().min(1),
  z.string().min(1),
]);
export type ThreadDeletionStatus = 'exists' | 'confirmed-deleted' | 'uncertain';
export interface EgressPruneResult {
  removedPins: number;
  removedUnassigned: number;
  preservedUncertain: number;
}
export type EgressLegacyExportResult =
  | { ok: true; bytes: number; pins: number; unassigned: number }
  | { ok: false; reason: string; bytes: number; decisionCount: number };
export function extractEgressThreadId(sessionKey: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(sessionKey);
  } catch {
    return null;
  }
  const tuple = threadRouteKeySchema.safeParse(parsed);
  return tuple.success ? tuple.data[2] : null;
}
export async function classifyThreadForEgressPrune(
  getThread: (threadId: string) => Promise<{ deletedAt?: number | null }>,
  threadId: string,
): Promise<ThreadDeletionStatus> {
  try {
    const thread = await getThread(threadId);
    if (typeof thread.deletedAt === 'number') return 'confirmed-deleted';
    if (thread.deletedAt === null || thread.deletedAt === undefined) return 'exists';
    return 'uncertain';
  } catch (error) {
    if (error && typeof error === 'object') {
      const status = 'status' in error ? (error as { status?: unknown }).status : undefined;
      const code = 'code' in error ? (error as { code?: unknown }).code : undefined;
      if (status === 404 && code === 'thread_not_found') return 'confirmed-deleted';
    }
    return 'uncertain';
  }
}
export async function reconcileDeletedEgressThreads(
  egress: Pick<AccountEgress, 'pruneConfirmedDeletedThreads'>,
  threads: {
    list: (args: { archived: boolean; includeHidden: boolean; limit: number; offset: number }) => Promise<Array<{ id: string }>>;
    get: (args: { threadId: string }) => Promise<{ deletedAt?: number | null }>;
  },
  pageLimit = 200,
): Promise<EgressPruneResult> {
  const prefilterExisting = async (): Promise<ReadonlySet<string>> => {
    const ids = new Set<string>();
    for (const archived of [false, true]) {
      for (let offset = 0; ; offset += pageLimit) {
        const page = await threads.list({ archived, includeHidden: true, limit: pageLimit, offset });
        for (const thread of page) ids.add(thread.id);
        if (page.length < pageLimit) break;
      }
    }
    return ids;
  };
  return egress.pruneConfirmedDeletedThreads(
    (threadId) => classifyThreadForEgressPrune((id) => threads.get({ threadId: id }), threadId),
    prefilterExisting,
  );
}
const MAX_REGISTRY_BYTES=240*1024; // Reserve space below the SDK's 256 KiB value bound.
const registryBytes=(state:unknown)=>Buffer.byteLength(JSON.stringify(state),'utf8');
const decisionCount=(state:EgressState)=>Object.keys(state.pins).length+
  Object.values(state.unassigned).reduce((n,accounts)=>n+accounts.length,0);
function requireRegistrySpace(state:unknown){
  if(registryBytes(state)>MAX_REGISTRY_BYTES)throw Error('Egress registry byte capacity reached.');
}
export class EgressUnavailable extends Error {
  readonly code = 'POOL_EGRESS_UNAVAILABLE';
  constructor(){super('Assigned account egress unavailable; no fallback or replay.');}
}
export interface AccountRoute {
  assigned:boolean;
  profile:Readonly<EgressProfile>|null;
  fetch(ipv4:boolean):typeof fetch|undefined;
}

/** Server-owned selection, never read from client headers or model names. */
export class AccountEgress {
  private state:EgressState = {schema:1,profiles:[],bindings:{},pins:{},unassigned:{},assignmentBlocked:false};
  private readonly agents = new Map<string,ProxyAgent>();
  private readonly sessions = new Map<string,{accountId:string;route:AccountRoute}>();
  private mutation:Promise<unknown> = Promise.resolve();
  constructor(private readonly kv:PoolKvStorage,private readonly hostId:()=>Promise<string>,
    private readonly accountExists:(id:string)=>Promise<boolean>,private readonly proxySecrets?:ProxySecrets,
    private readonly db?:Database.Database){}
  private kvMetadata(state:EgressState):EgressState{
    return {schema:1,profiles:state.profiles,bindings:state.bindings,pins:{},unassigned:{},assignmentBlocked:false};
  }
  async initialize(){
    const stored=await this.kv.get('account-egress-v1');
    const parsed=stored!==undefined?egressStateSchema.parse(stored):{schema:1 as const,profiles:[],bindings:{},pins:{},unassigned:{},assignmentBlocked:false};
    if(!this.db){
      this.state=parsed;
      if(decisionCount(this.state)>=4096 || registryBytes(this.state)>=MAX_REGISTRY_BYTES)this.state.assignmentBlocked=true;
      return;
    }
    const db=this.db;
    const pinRows=z.array(egressPinRowSchema).parse(db.prepare('SELECT session_key, account_id, profile_id, profile_version FROM egress_pins').all());
    const unassignedRows=z.array(egressUnassignedRowSchema).parse(db.prepare('SELECT session_key, account_id FROM egress_unassigned').all());
    const pins:EgressState['pins']={};
    for(const row of pinRows){
      pins[row.session_key]={accountId:row.account_id,ref:{id:row.profile_id,version:row.profile_version}};
    }
    const unassigned:EgressState['unassigned']={};
    for(const row of unassignedRows){
      const list=unassigned[row.session_key]??[];
      if(!list.includes(row.account_id))list.push(row.account_id);
      unassigned[row.session_key]=list;
    }
    const hasLegacyDecisions=Object.keys(parsed.pins).length>0 || Object.keys(parsed.unassigned).length>0 || parsed.assignmentBlocked;
    if(hasLegacyDecisions){
      const insertPin=db.prepare('INSERT OR IGNORE INTO egress_pins (session_key, account_id, profile_id, profile_version) VALUES (?, ?, ?, ?)');
      const insertUnassigned=db.prepare('INSERT OR IGNORE INTO egress_unassigned (session_key, account_id) VALUES (?, ?)');
      db.transaction(()=>{
        for(const [key,pin] of Object.entries(parsed.pins)){
          insertPin.run(key,pin.accountId,pin.ref.id,pin.ref.version);
          if(!pins[key])pins[key]=pin;
        }
        for(const [key,accountIds] of Object.entries(parsed.unassigned)){
          const list=unassigned[key]??[];
          for(const accountId of accountIds){
            insertUnassigned.run(key,accountId);
            if(!list.includes(accountId))list.push(accountId);
          }
          if(list.length>0)unassigned[key]=list;
        }
      })();
    }
    this.state={schema:1,profiles:parsed.profiles,bindings:parsed.bindings,pins,unassigned,assignmentBlocked:false};
    if(hasLegacyDecisions){
      await this.kv.set('account-egress-v1',this.kvMetadata(this.state));
    }
  }
  snapshot(){return structuredClone(this.state);}
  /** Only assigned pins constrain account selection; ordinary affinity may fail over. */
  pinnedAccount(sessionKey:string):string|null{return this.state.pins[sessionKey]?.accountId??null;}
  // Account failover must never change the session's network identity.
  sharesPinnedRoute(key:string, accountId:string):boolean {
    const pin=this.state.pins[key], ref=this.state.bindings[accountId];
    return !!pin && !!ref && pin.ref.id===ref.id && pin.ref.version===ref.version;
  }
  async switchPinnedAccount(key:string, expected:string, accountId:string) {
    await this.update(async()=>{
      const pin=this.state.pins[key];
      if(!pin || !this.sharesPinnedRoute(key,accountId)) throw new EgressUnavailable();
      if(pin.accountId===accountId) return;
      if(pin.accountId!==expected) throw new EgressUnavailable();
      const next={...this.state,pins:{...this.state.pins,[key]:{...pin,accountId}}};
      if(this.db){
        this.db.prepare('UPDATE egress_pins SET account_id = ? WHERE session_key = ?').run(accountId,key);
      }else{
        await this.kv.set('account-egress-v1',next);
      }
      this.state=next;
      this.sessions.delete(key);
    });
  }
  validateNativeProfile(ref:{id:string;version:number},hostId:string):void{
    const profile=this.state.profiles.find(p=>p.id===ref.id&&p.version===ref.version);
    if(!profile||profile.transport!=='ssh-connect'||!profile.hostIds.includes(hostId))throw new EgressUnavailable();
  }
  private update<T>(change:()=>Promise<T>):Promise<T>{
    const next=this.mutation.then(change);this.mutation=next.catch(()=>undefined);return next;
  }
  configure(input:unknown){return this.update(async()=>{
    const profile=egressProfileSchema.parse(input);
    const old=this.state.profiles.find(p=>p.id===profile.id&&p.version===profile.version);
    if(old && JSON.stringify(old)!==JSON.stringify(profile))throw new Error('Egress versions are immutable.');
    if(old)return;
    const next=egressStateSchema.parse({...this.state,profiles:[...this.state.profiles,profile]});
    const toPersist=this.db?this.kvMetadata(next):next;
    requireRegistrySpace(toPersist);
    await this.kv.set('account-egress-v1',toPersist);this.state=next;
  });}
  /** Raw URLs enter only through the private operator RPC, never provider env. */
  async configureProxy(input:unknown){
    const parsed=accountProxyInputSchema.safeParse(input);
    if(!parsed.success)throw Error('Invalid account proxy settings.');
    const {accountId,url}=parsed.data;
    const u=parseProxyUrl(url);
    if(!this.proxySecrets || !await this.accountExists(accountId))throw Error('Account proxy unavailable.');
    const host=await this.hostId(),secretRef=randomUUID();
    await this.proxySecrets.write(secretRef,u.href);
    u.username='';u.password='';
    const ref={id:'proxy-'+secretRef,version:1};
    await this.configure({...ref,label:('Proxy '+u.hostname).slice(0,120),hostIds:[host],transport:'http-connect',endpoint:u.href,secretRef,failure:'closed'});
    await this.bind(accountId,ref);
  }
  bind(accountId:string,ref:z.infer<typeof refSchema>|null){return this.update(async()=>{
    z.string().uuid().parse(accountId);
    if(!await this.accountExists(accountId))throw Error('Account unavailable or its native transport is not supported.');
    const bindings={...this.state.bindings};
    if(ref===null)delete bindings[accountId];else{
      if(!this.db && this.state.assignmentBlocked)throw Error('Egress tracking capacity reached; new assignments require a coordinated drain/reset.');
      const parsed=refSchema.parse(ref);
      if(!this.state.profiles.some(p=>p.id===parsed.id&&p.version===parsed.version))throw Error('Configure the egress version first.');
      bindings[accountId]=parsed;
    }
    const next=egressStateSchema.parse({...this.state,bindings});
    const toPersist=this.db?this.kvMetadata(next):next;
    // An old larger snapshot may still be safely reduced during rollback.
    if(ref!==null || registryBytes(toPersist)>=registryBytes(this.db?this.kvMetadata(this.state):this.state) || registryBytes(toPersist)>256*1024)requireRegistrySpace(toPersist);
    await this.kv.set('account-egress-v1',toPersist);this.state=next;
  });}
  /**
   * Reverse-migrates the current registry (including SQLite-backed pins and
   * unassigned decisions) back into legacy KV format for downgrade rollback.
   * Fails closed without mutating KV if the snapshot exceeds legacy KV bounds.
   */
  exportToLegacyKv():Promise<EgressLegacyExportResult>{
    return this.update(async()=>{
      const legacy=egressStateSchema.parse({
        schema:1,
        profiles:this.state.profiles,
        bindings:this.state.bindings,
        pins:this.state.pins,
        unassigned:this.state.unassigned,
        assignmentBlocked:false,
      });
      const bytes=registryBytes(legacy);
      const count=decisionCount(legacy);
      if(bytes>MAX_REGISTRY_BYTES || count>=4096){
        return {
          ok:false as const,
          reason:`Egress registry (${bytes} bytes, ${count} decisions) exceeds legacy KV capacity (${MAX_REGISTRY_BYTES} bytes, 4096 decisions).`,
          bytes,
          decisionCount:count,
        };
      }
      await this.kv.set('account-egress-v1',legacy);
      return {
        ok:true as const,
        bytes,
        pins:Object.keys(legacy.pins).length,
        unassigned:Object.keys(legacy.unassigned).length,
      };
    });
  }
  pruneThreads(threadIds:readonly string[]):Promise<EgressPruneResult>{
    if(threadIds.length===0)return Promise.resolve({removedPins:0,removedUnassigned:0,preservedUncertain:0});
    return this.update(async()=>{
      const targets=new Set(threadIds);
      const removedPinKeys:string[]=[];
      const removedUnassignedKeys:string[]=[];
      const pins:EgressState['pins']={};
      for(const [key,pin] of Object.entries(this.state.pins)){
        const tid=extractEgressThreadId(key);
        if(tid!==null && targets.has(tid))removedPinKeys.push(key);
        else pins[key]=pin;
      }
      const unassigned:EgressState['unassigned']={};
      for(const [key,accounts] of Object.entries(this.state.unassigned)){
        const tid=extractEgressThreadId(key);
        if(tid!==null && targets.has(tid))removedUnassignedKeys.push(key);
        else unassigned[key]=accounts;
      }
      if(removedPinKeys.length===0 && removedUnassignedKeys.length===0){
        return {removedPins:0,removedUnassigned:0,preservedUncertain:0};
      }
      if(this.db){
        const db=this.db;
        const delPin=db.prepare('DELETE FROM egress_pins WHERE session_key = ?');
        const delUnassigned=db.prepare('DELETE FROM egress_unassigned WHERE session_key = ?');
        db.transaction(()=>{
          for(const key of removedPinKeys)delPin.run(key);
          for(const key of removedUnassignedKeys)delUnassigned.run(key);
        })();
        this.state={...this.state,pins,unassigned,assignmentBlocked:false};
      }else{
        const candidate:EgressState={...this.state,pins,unassigned,assignmentBlocked:false};
        const assignmentBlocked=decisionCount(candidate)>=4096 || registryBytes(candidate)>=MAX_REGISTRY_BYTES;
        const next:EgressState={...candidate,assignmentBlocked};
        await this.kv.set('account-egress-v1',next);
        this.state=next;
      }
      for(const key of removedPinKeys)this.sessions.delete(key);
      return {removedPins:removedPinKeys.length,removedUnassigned:removedUnassignedKeys.length,preservedUncertain:0};
    });
  }
  /**
   * Prunes only threads positively confirmed as deleted by `verifyThread`.
   * An optional `prefilterExisting` may skip verification for threads known to
   * exist, but absence from `prefilterExisting` alone never causes pruning:
   * every omitted thread is verified individually and all uncertain outcomes
   * are preserved.
   */
  async pruneConfirmedDeletedThreads(
    verifyThread:(threadId:string)=>Promise<ThreadDeletionStatus>,
    prefilterExisting?:()=>Promise<ReadonlySet<string>>,
  ):Promise<EgressPruneResult>{
    const referenced=new Set<string>();
    for(const key of Object.keys(this.state.pins)){
      const tid=extractEgressThreadId(key);
      if(tid!==null)referenced.add(tid);
    }
    for(const key of Object.keys(this.state.unassigned)){
      const tid=extractEgressThreadId(key);
      if(tid!==null)referenced.add(tid);
    }
    if(referenced.size===0)return {removedPins:0,removedUnassigned:0,preservedUncertain:0};
    let knownExisting:ReadonlySet<string>=new Set();
    if(prefilterExisting){
      try{knownExisting=await prefilterExisting();}
      catch{knownExisting=new Set();}
    }
    const confirmedDeleted:string[]=[];
    let preservedUncertain=0;
    for(const tid of referenced){
      if(knownExisting.has(tid))continue;
      let status:ThreadDeletionStatus='uncertain';
      try{status=await verifyThread(tid);}
      catch{status='uncertain';}
      if(status==='confirmed-deleted')confirmedDeleted.push(tid);
      else if(status==='uncertain')preservedUncertain++;
    }
    const pruned=await this.pruneThreads(confirmedDeleted);
    return {removedPins:pruned.removedPins,removedUnassigned:pruned.removedUnassigned,preservedUncertain};
  }
  async acquire(accountId:string,sessionKey?:string|null):Promise<AccountRoute>{
    const old=sessionKey?this.sessions.get(sessionKey):undefined;
    if(old){if(old.accountId!==accountId || old.route.profile && !old.route.profile.hostIds.includes(await this.hostId()))throw new EgressUnavailable();return old.route;}
    const pin=sessionKey?this.state.pins[sessionKey]:undefined;
    if(pin && pin.accountId!==accountId)throw new EgressUnavailable();
    const previousUnassigned=sessionKey && this.state.unassigned[sessionKey]!==undefined;
    const ref=pin?.ref??(previousUnassigned?undefined:this.state.bindings[accountId]);
    let route:AccountRoute={assigned:false,profile:null,fetch:()=>undefined};
    if(ref){
      const value=this.state.profiles.find(p=>p.id===ref.id&&p.version===ref.version);
      if(!value || !value.hostIds.includes(await this.hostId()))throw new EgressUnavailable();
      const profile=Object.freeze(structuredClone(value));
      const key=JSON.stringify(profile);
      let agent=this.agents.get(key);
      if(!agent){
        let uri=profile.endpoint,token:string|undefined;
        if(profile.transport==='http-connect'){
          try{
            if(!this.proxySecrets)throw new EgressUnavailable();
            const u=parseProxyUrl(await this.proxySecrets.read(profile.secretRef));
            if(u.username||u.password)token='Basic '+Buffer.from(decodeURIComponent(u.username)+':'+decodeURIComponent(u.password)).toString('base64');
            u.username='';u.password='';
            if(u.href!==profile.endpoint)throw new EgressUnavailable();
          }catch{throw new EgressUnavailable();}
        }
        try{agent=new ProxyAgent({uri,token,allowH2:false,connect:{family:4},proxyTls:{family:4} as Parameters<typeof buildConnector>[0],requestTls:{family:4} as Parameters<typeof buildConnector>[0]});}
        catch{throw new EgressUnavailable();}
        this.agents.set(key,agent);
      }
      const dispatcher=agent;
      const send:typeof fetch=async(input,init)=>{
        const url=new URL(input instanceof Request?input.url:String(input));
        if(!profile.hostIds.includes(await this.hostId()) || url.protocol!=='https:' || url.hostname.includes(':'))throw new EgressUnavailable();
        try{return await fetch(input,{...init,redirect:'error',dispatcher} as RequestInit);}
        catch{throw new EgressUnavailable();}
      };
      route={assigned:true,profile,fetch:()=>send};
    }
    // Pins survive settings edits. In SQLite mode decisions scale past the
    // 256 KiB KV value cap; in KV-only mode bounded refusal preserves warm sessions.
    if(sessionKey && (ref || await this.accountExists(accountId))){
      await this.update(async()=>{
        const prior=this.state.pins[sessionKey];
        if(prior && (prior.accountId!==accountId || prior.ref?.id!==ref?.id || prior.ref?.version!==ref?.version))throw new EgressUnavailable();
        const unassigned=this.state.unassigned[sessionKey]??[];
        if(!this.db && !ref && this.state.assignmentBlocked)return;
        if(!prior && (ref || !unassigned.includes(accountId))){
          if(this.db){
            if(ref){
              this.db.prepare('INSERT OR IGNORE INTO egress_pins (session_key, account_id, profile_id, profile_version) VALUES (?, ?, ?, ?)').run(sessionKey,accountId,ref.id,ref.version);
              this.state={...this.state,pins:{...this.state.pins,[sessionKey]:{accountId,ref}}};
            }else{
              if(unassigned.length<128){
                this.db.prepare('INSERT OR IGNORE INTO egress_unassigned (session_key, account_id) VALUES (?, ?)').run(sessionKey,accountId);
                this.state={...this.state,unassigned:{...this.state.unassigned,[sessionKey]:[...unassigned,accountId]}};
              }
            }
          }else{
            const next=ref
              ? {...this.state,pins:{...this.state.pins,[sessionKey]:{accountId,ref}}}
              : {...this.state,unassigned:{...this.state.unassigned,[sessionKey]:[...unassigned,accountId]}};
            if(decisionCount(this.state)>=4096 || !ref && unassigned.length>=128 || registryBytes(next)>MAX_REGISTRY_BYTES){
              if(ref)throw new EgressUnavailable();
              // Preserve ordinary service. Stop new bindings before forgetting
              // an unassigned route, rather than evicting a warm decision.
              const blocked={...this.state,assignmentBlocked:true};
              await this.kv.set('account-egress-v1',blocked);this.state=blocked;return;
            }
            await this.kv.set('account-egress-v1',next);this.state=next;
          }
        }
        if(ref)this.sessions.set(sessionKey,{accountId,route});
      });
    }
    return route;
  }
  async close(){await Promise.all([...this.agents.values()].map(a=>a.destroy()));}
}
