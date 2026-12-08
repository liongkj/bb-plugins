import {agyModelIds} from "./agy-wire.js";
import {randomBytes,createHash} from 'node:crypto';
import {execFile,spawn} from 'node:child_process';
import {promisify} from 'node:util';
import {homedir,tmpdir} from 'node:os';
import {constants} from 'node:fs';
import {mkdtemp,open,readdir,rm,stat} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';

export interface AgyAppConfig {clientId:string;clientSecret:string;scopes:string[]}
export interface AgyAuthorization {
  label:string;email:string;subscriptionType:string|null;
  secret:{kind:'oauth';accessToken:string;refreshToken:string;expiresAt:number;agy:{clientId:string;clientSecret:string;projectId:string;endpoint:"https://daily-cloudcode-pa.googleapis.com"}};
}
interface Pending {config:AgyAppConfig;verifier:string;state:string;redirectUri:string;expiresAt:number;controller:AbortController;used:boolean;timer:ReturnType<typeof setTimeout>}
const TOKEN_URL='https://oauth2.googleapis.com/token';
const AUTHORIZE_URL='https://accounts.google.com/o/oauth2/v2/auth';
export const AGY_MANUAL_REDIRECT='https://antigravity.google/oauth-callback';
// Verified against the official CLI remote Google OAuth request.
const LOGIN_SCOPES=['cloud-platform','userinfo.email','userinfo.profile','cclog','experimentsandconfigs','aicode'].map(scope=>'https://www.googleapis.com/auth/'+scope).concat('openid');
const BOOTSTRAP_URL='https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist';
export const AGY_CONSUMER_ENDPOINT='https://daily-cloudcode-pa.googleapis.com';

const NATIVE_UNAVAILABLE='Native Antigravity application configuration is unavailable on the pool server. Install the Antigravity CLI (agy) on the pool server.';
const CLIENT_ID_PATTERN=/\d{6,20}-[a-z0-9]{32}\.apps\.googleusercontent\.com/g;
// Go packs strings back to back, so a secret can run straight into the next constant: take exactly 28 characters.
const CLIENT_SECRET_PATTERN=/GOCSPX-[A-Za-z0-9_-]{28}/g;
const MAX_NATIVE_BINARY=2*1024**3;
const MAX_CANDIDATES=8;
const binaryConfigCache=new Map<string,AgyAppConfig>();

export interface NativeAgyConfigOptions {
  /** Legacy ACP archives live in <root>/<version>/agy_acp_server.par. */
  archiveRoot?:string;
  /** Installed agy CLI binaries, checked in order. */
  binaries?:string[];
  /** Used only to ask Google which embedded client ID and secret belong together. */
  fetch?:typeof fetch;
}

function compareVersions(a:string,b:string):number {
  const left=a.split('.').map(Number),right=b.split('.').map(Number);
  for(let i=0;i<Math.max(left.length,right.length);i++){const diff=(right[i]??0)-(left[i]??0);if(diff)return diff;}
  return 0;
}
async function legacyArchives(root:string):Promise<string[]> {
  let names:string[];
  try{names=await readdir(root);}catch{return [];}
  return names.filter(name=>/^\d+(\.\d+)*$/.test(name)).sort(compareVersions).map(name=>path.join(root,name,'agy_acp_server.par'));
}
async function readArchiveConfig(archive:string):Promise<AgyAppConfig> {
  const {stdout}=await promisify(execFile)('python3',[fileURLToPath(new URL('../scripts/agy-native-oauth-config.py',import.meta.url)),archive],{timeout:5000,maxBuffer:16384});
  const data=JSON.parse(stdout) as AgyAppConfig;
  if(typeof data.clientId!=='string'||!data.clientId.endsWith('.apps.googleusercontent.com')||typeof data.clientSecret!=='string'||!Array.isArray(data.scopes)||data.scopes.some(scope=>typeof scope!=='string'))throw Error('Invalid application defaults');
  return data;
}
/** Collects the OAuth client IDs and secrets compiled into the native agy CLI. */
export async function scanNativeAgyBinary(binary:string):Promise<{clientIds:string[];clientSecrets:string[]}> {
  const handle=await open(binary,constants.O_RDONLY|(constants.O_NOFOLLOW??0));
  try {
    const info=await handle.stat();
    const uid=process.getuid?.();
    if(!info.isFile()||info.mode&0o022||(uid!==undefined&&info.uid!==0&&info.uid!==uid)||info.size>MAX_NATIVE_BINARY)throw Error('Untrusted native binary');
    const clientIds=new Set<string>(),clientSecrets=new Set<string>();
    const chunk=Buffer.alloc(4*1024*1024);let carry='';let position=0;
    while(position<info.size){
      const {bytesRead}=await handle.read(chunk,0,chunk.length,position);
      if(!bytesRead)break;position+=bytesRead;
      const text=carry+chunk.toString('latin1',0,bytesRead);
      for(const match of text.matchAll(CLIENT_ID_PATTERN))clientIds.add(match[0]);
      for(const match of text.matchAll(CLIENT_SECRET_PATTERN))clientSecrets.add(match[0]);
      carry=text.slice(-128);
    }
    return {clientIds:[...clientIds],clientSecrets:[...clientSecrets]};
  } finally {await handle.close();}
}
/** Google answers invalid_grant (not invalid_client) for a dummy code only when the ID and secret match. */
async function clientPairMatches(fetcher:typeof fetch,clientId:string,clientSecret:string):Promise<boolean> {
  const response=await fetcher(TOKEN_URL,{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},signal:AbortSignal.timeout(10000),body:new URLSearchParams({grant_type:'authorization_code',client_id:clientId,client_secret:clientSecret,code:'pool-native-config-probe',code_verifier:'a'.repeat(43),redirect_uri:AGY_MANUAL_REDIRECT})});
  const body=await response.json().catch(()=>null) as {error?:unknown}|null;
  return body?.error==='invalid_grant';
}
async function readBinaryConfig(binary:string,fetcher:typeof fetch):Promise<AgyAppConfig> {
  const info=await stat(binary);
  const key=`${binary}:${info.size}:${info.mtimeMs}`;
  const cached=binaryConfigCache.get(key);if(cached)return cached;
  const {clientIds,clientSecrets}=await scanNativeAgyBinary(binary);
  // The binary embeds several Google clients that each have a valid secret; only the login URL agy prints names the Antigravity one.
  const clientId=await nativeLoginClientId(binary);
  if(!clientIds.includes(clientId)||!clientSecrets.length||clientSecrets.length>MAX_CANDIDATES)throw Error('Unexpected native binary contents');
  for(const clientSecret of clientSecrets){
    if(await clientPairMatches(fetcher,clientId,clientSecret)){
      const config={clientId,clientSecret,scopes:LOGIN_SCOPES};
      binaryConfigCache.set(key,config);return config;
    }
  }
  throw Error('No matching native client');
}
/** Starts `agy acp --login` in a throwaway HOME, reads client_id from the Google URL it prints, then stops it. */
export async function nativeLoginClientId(binary:string,timeoutMs=20000):Promise<string> {
  const home=await mkdtemp(path.join(tmpdir(),'agy-login-probe-'));
  try {
    return await new Promise<string>((resolve,reject)=>{
      const child=spawn(binary,['acp','--login'],{env:{PATH:process.env.PATH??'/usr/bin:/bin',HOME:home,BROWSER:'true'},stdio:['ignore','pipe','pipe']});
      let output='';
      const finish=(error:Error|null,id?:string)=>{clearTimeout(timer);child.kill('SIGKILL');if(error)reject(error);else resolve(id!);};
      const timer=setTimeout(()=>finish(Error('Native login URL not printed')),timeoutMs);
      const read=(data:Buffer)=>{
        output=(output+data.toString('utf8')).slice(-65536);
        const id=/[?&]client_id=([^&\s"']+)/.exec(output)?.[1];
        if(id){const decoded=decodeURIComponent(id);if(new RegExp(`^${CLIENT_ID_PATTERN.source}$`).test(decoded))finish(null,decoded);else finish(Error('Invalid native client ID'));}
      };
      child.stdout.on('data',read);child.stderr.on('data',read);
      child.once('error',error=>finish(error));
      child.once('exit',()=>setImmediate(()=>finish(Error('Native login exited without a URL'))));
    });
  } finally {await rm(home,{recursive:true,force:true});}
}
async function pathBinary():Promise<string[]> {
  try{const {stdout}=await promisify(execFile)('sh',['-c','command -v agy'],{timeout:5000,maxBuffer:4096});const found=stdout.trim();return found?[found]:[];}catch{return [];}
}

export async function readNativeAgyConfig(options:NativeAgyConfigOptions={}):Promise<AgyAppConfig> {
  for(const archive of await legacyArchives(options.archiveRoot??path.join(homedir(),'.local','lib','antigravity-acp'))){
    try{return await readArchiveConfig(archive);}catch{}
  }
  const binaries=options.binaries??[path.join(homedir(),'.local','bin','agy'),...await pathBinary()];
  for(const binary of new Set(binaries)){
    try{return await readBinaryConfig(binary,options.fetch??fetch);}catch{}
  }
  throw Error(NATIVE_UNAVAILABLE);
}

export async function raceAbort<T>(promise:Promise<T>,signal:AbortSignal):Promise<T> {
  signal.throwIfAborted();
  let reject!:()=>void;
  const stopped=new Promise<never>((_,fail)=>{reject=()=>fail(Error('Authorization request canceled'));signal.addEventListener('abort',reject,{once:true});});
  try{return await Promise.race([promise,stopped]);}finally{signal.removeEventListener('abort',reject);}
}
function object(value:unknown):value is Record<string,unknown>{return value!==null&&typeof value==='object'&&!Array.isArray(value);}
function managedProject(value:Record<string,unknown>):string|null {
  const raw=value.cloudaicompanionProject;
  const id=typeof raw==='string'?raw:object(raw)?raw.id:null;
  return typeof id==='string'&&id.trim()&&id.trim().length<=512?id.trim():null;
}
function hasPaidPersonalTier(subscription: Record<string, unknown>): boolean {
  const tier = subscription.paidTier;
  return object(tier) && typeof tier.id === 'string' && tier.id.trim().length > 0 &&
    tier.id !== 'free-tier' && tier.userDefinedCloudaicompanionProject !== true &&
    !(object(subscription.currentTier) && subscription.currentTier.userDefinedCloudaicompanionProject === true);
}

function eligibilitySignals(value: Record<string, unknown>) {
  return {
    projectFieldPresent: Object.hasOwn(value, 'cloudaicompanionProject'),
    paidTierReported: object(value.paidTier),
    paidPersonalTier: hasPaidPersonalTier(value),
    currentTierReported: object(value.currentTier),
    allowedTiersReported: Array.isArray(value.allowedTiers),
    ineligibleTiersReported: Array.isArray(value.ineligibleTiers),
  };
}

type EligibilityDiagnostic = {
  bootstrap: ReturnType<typeof eligibilitySignals>;
  consumer: ReturnType<typeof eligibilitySignals>;
};

function eligibilityFailure(value:Record<string,unknown>):string {
  const tier=Array.isArray(value.ineligibleTiers)?value.ineligibleTiers.find(t=>object(t)&&t.tierId==='free-tier'):null;
  const code=object(tier)?tier.reasonCode:null;
  // Never expose arbitrary provider messages, URLs or identifiers.
  const reasons:Record<string,string>={
    UNSUPPORTED_LOCATION:'Google reports that personal Antigravity onboarding is unavailable in the current location',
    AGE_RESTRICTION:'Google reports an age restriction for personal Antigravity onboarding',
    VALIDATION_REQUIRED:'Google requires account verification before personal Antigravity onboarding',
  };
  return typeof code==='string'&&Object.hasOwn(reasons,code)?reasons[code]!:'Google returned no managed Antigravity project or eligible personal tier; the account was not added';
}
export async function readAgyJson(response:Response,signal:AbortSignal):Promise<Record<string,unknown>> {
  const reader=response.body?.getReader();if(!reader)throw Error('Invalid authorization response');
  try {
    const chunks:Uint8Array[]=[];let size=0;
    while(true){const next=await raceAbort(reader.read(),signal);if(next.done)break;size+=next.value.byteLength;if(size>1024*1024)throw Error('Authorization response exceeds limit');chunks.push(next.value);}
    const bytes=new Uint8Array(size);let at=0;for(const chunk of chunks){bytes.set(chunk,at);at+=chunk.byteLength;}
    const result:unknown=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
    if(!object(result))throw Error('Invalid authorization response');
    return result;
  } finally {void reader.cancel().catch(()=>undefined);}
}

/** Only explicit operator login calls this. Every upstream fetch is caller-supplied
 * so the hub's per-request network authorization remains mandatory. */
export class AgyOAuthLogin {
  private readonly sessions=new Map<string,Pending>();
  private starting=0;
  private disposed=false;
  constructor(private readonly options:{fetch:typeof fetch;appConfig:()=>Promise<AgyAppConfig>;onModels?:(ids:string[])=>Promise<void>;onEligibilityFailure?:(diagnostic:EligibilityDiagnostic)=>void;now?:()=>number}){}
  private now(){return this.options.now?.()??Date.now();}
  async start(){
    if(this.disposed)throw Error('Authorization service stopped');
    if(this.sessions.size+this.starting>=8)throw Error('Too many pending authorization sessions');
    this.starting++;
    let config:AgyAppConfig;
    try{config=await this.options.appConfig();}finally{this.starting--;}
    if(this.disposed)throw Error('Authorization service stopped');
    const sessionId=randomBytes(24).toString('base64url');const verifier=randomBytes(48).toString('base64url');
    const state=randomBytes(24).toString('base64url');const redirectUri=AGY_MANUAL_REDIRECT;
    const expiresAt=this.now()+600000;const controller=new AbortController();
    const timer=setTimeout(()=>this.cancel(sessionId),600000);timer.unref();
    this.sessions.set(sessionId,{config,verifier,state,redirectUri,expiresAt,controller,used:false,timer});
    const url=new URL(AUTHORIZE_URL);url.search=new URLSearchParams({client_id:config.clientId,redirect_uri:redirectUri,response_type:'code',scope:LOGIN_SCOPES.join(' '),access_type:'offline',prompt:'consent',state,code_challenge:createHash('sha256').update(verifier).digest('base64url'),code_challenge_method:'S256'}).toString();
    return {sessionId,authorizeUrl:url.toString(),expiresAt};
  }
  cancel(id:string){const session=this.sessions.get(id);if(!session)return;this.sessions.delete(id);clearTimeout(session.timer);session.controller.abort();}
  dispose(){this.disposed=true;for(const id of this.sessions.keys())this.cancel(id);}
  async complete(id:string,input:string):Promise<AgyAuthorization>{
    const session=this.sessions.get(id);
    if(!session||session.used||this.now()>=session.expiresAt)throw Error('Authorization session expired or already used');
    let code=input.trim();
    if(code.length>16384)throw Error('Invalid authorization code');
    if(/^https?:/i.test(code)){
      let url:URL;try{url=new URL(code);}catch{throw Error('Invalid authorization callback');}
      const expected=new URL(session.redirectUri);
      if(url.origin!==expected.origin||url.pathname!==expected.pathname||url.username||url.password||url.hash||url.searchParams.getAll('state').length!==1||url.searchParams.get('state')!==session.state||url.searchParams.getAll('code').length!==1)throw Error('Authorization callback does not match this session');
      code=url.searchParams.get('code')??'';
    }
    if(!code||/[\x00-\x20]/.test(code))throw Error('Invalid authorization code');
    session.used=true;
    const request=async(url:string,init:RequestInit={})=>{
      const signal=AbortSignal.any([session.controller.signal,AbortSignal.timeout(15000)]);
      signal.throwIfAborted();
      const pending=this.options.fetch(url,{...init,signal,redirect:'error'});
      let response:Response;
      try{response=await raceAbort(pending,signal);}catch{void pending.then(late=>late.body?.cancel()).catch(()=>undefined);throw Error('Google authorization request could not complete');}
      if(!response.ok){void response.body?.cancel().catch(()=>undefined);throw Error(`Google authorization refused (HTTP ${response.status})`);}
      try{return await readAgyJson(response,signal);}catch{throw Error('Invalid Google authorization response');}
    };
    try {
      const token=await request(TOKEN_URL,{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams({grant_type:'authorization_code',client_id:session.config.clientId,client_secret:session.config.clientSecret,code_verifier:session.verifier,code,redirect_uri:session.redirectUri})});
      if(typeof token.access_token!=='string'||!token.access_token||typeof token.refresh_token!=='string'||!token.refresh_token||typeof token.expires_in!=='number'||!Number.isSafeInteger(token.expires_in)||token.expires_in<1||token.expires_in>86400)throw Error('Google did not return renewable authorization');
      const headers={authorization:`Bearer ${token.access_token}`,'content-type':'application/json'};
      const identity=await request('https://www.googleapis.com/oauth2/v2/userinfo',{headers});
      if(typeof identity.email!=='string'||identity.email.length>320||!identity.email.includes('@'))throw Error('Google account identity unavailable');
      const load={method:'POST',headers,body:JSON.stringify({metadata:{ideType:'ANTIGRAVITY'}})};
      let subscription=await request(BOOTSTRAP_URL,load);
      const personal=(value:Record<string,unknown>)=>{
        if(value.gcpManaged===true||[value.paidTier,value.currentTier].some(t=>object(t)&&t.usesGcpTos===true))throw Error('This login supports personal Antigravity subscriptions; enterprise authorization is not configured');
      };
      personal(subscription);
      const initialSubscription=subscription;
      if(!managedProject(subscription)){
        // An existing personal registration may already be visible on Daily.
        subscription=await request(AGY_CONSUMER_ENDPOINT+'/v1internal:loadCodeAssist',load);
        personal(subscription);
      }
      let project = managedProject(subscription);
      const usesDefaultProject = !project && hasPaidPersonalTier(subscription);
      if (usesDefaultProject) project = 'default-cli-project';
      if(!project){
        // Match native ACP onboarding; never infer eligibility from a missing project.
        const eligible=(value:Record<string,unknown>)=>Array.isArray(value.allowedTiers)&&value.allowedTiers.some(t=>object(t)&&t.id==='free-tier'&&t.usesGcpTos!==true&&t.userDefinedCloudaicompanionProject!==true);
        if (!eligible(initialSubscription) && !eligible(subscription)) {
          this.options.onEligibilityFailure?.({
            bootstrap: eligibilitySignals(initialSubscription),
            consumer: eligibilitySignals(subscription),
          });
          throw Error(eligibilityFailure(subscription));
        }
        let operation=await request(AGY_CONSUMER_ENDPOINT+'/v1internal:onboardUser',{method:'POST',headers,body:JSON.stringify({tierId:'free-tier',metadata:{ideType:'ANTIGRAVITY'}})});
        for(let poll=0;operation.done!==true&&poll<30;poll++){
          if(operation.error)throw Error('Antigravity onboarding failed');
          const name=operation.name;
          if(typeof name!=='string'||name.length>512||!/^operations\/[A-Za-z0-9_-]+$/.test(name))throw Error('Invalid Antigravity onboarding operation');
          await delay(1000,undefined,{signal:session.controller.signal});
          operation=await request(AGY_CONSUMER_ENDPOINT+'/v1internal/'+name,{headers});
        }
        if(operation.error)throw Error('Antigravity onboarding failed');
        if(operation.done!==true)throw Error('Antigravity onboarding did not finish within the allowed wait');
        subscription=await request(AGY_CONSUMER_ENDPOINT+'/v1internal:loadCodeAssist',load);
        personal(subscription);
        project = managedProject(subscription);
      }
      if(!project)throw Error('Google did not return a valid Antigravity project after onboarding');
      const tier=object(subscription.paidTier)?subscription.paidTier:object(subscription.currentTier)?subscription.currentTier:null;
      if(tier?.usesGcpTos===true||subscription.gcpManaged===true)throw Error('This login supports personal Antigravity subscriptions; enterprise authorization is not configured');
      if (usesDefaultProject || this.options.onModels) {
        const catalog=await request(AGY_CONSUMER_ENDPOINT+'/v1internal:fetchAvailableModels',{method:'POST',headers,body:JSON.stringify({project})});
        const models = agyModelIds(catalog);
        if (usesDefaultProject && models.length === 0) {
          throw Error('Google returned no available models for the default Antigravity project');
        }
        await this.options.onModels?.(models);
      }
      session.controller.signal.throwIfAborted();
      return {label:identity.email,email:identity.email,subscriptionType:typeof tier?.id==='string'?tier.id:null,secret:{kind:'oauth',accessToken:token.access_token,refreshToken:token.refresh_token,expiresAt:this.now()+token.expires_in*1000,agy:{clientId:session.config.clientId,clientSecret:session.config.clientSecret,projectId:project,endpoint:AGY_CONSUMER_ENDPOINT}}};
    } finally {this.cancel(id);}
  }
}
