import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, expect, it, vi } from 'vitest';
import {
  AccountEgress,
  EgressUnavailable,
  classifyThreadForEgressPrune,
  egressProfileSchema,
  egressStateSchema,
  extractEgressThreadId,
  reconcileDeletedEgressThreads,
} from './account-egress.js';
import type {PoolKvStorage} from './core-storage.js';
import {QUOTA_MIGRATIONS} from './store.js';
import {createFakePluginHost} from '@get-bb/plugin-sdk/testing';
const a='11111111-1111-4111-8111-111111111111',b='22222222-2222-4222-8222-222222222222';
const profile={id:'node-one',version:1,label:'Test exit',node:'node-one',hostIds:['host-one'],transport:'ssh-connect' as const,endpoint:'http://127.0.0.1:19081',dns:'remote' as const,ipv4:true as const,ipv6:false as const,failure:'closed' as const,expectedExit:['192.0.2.1'],assurance:'proxy-enforced' as const};
function storage():PoolKvStorage{
 const m=new Map<string,unknown>();return {get:async k=>structuredClone(m.get(k)),set:async(k,v)=>{m.set(k,structuredClone(v));},delete:async k=>{m.delete(k);},list:async()=>[...m.keys()]};
}
function createTestDb():Database.Database{
 const db=new Database(':memory:');
 for(const sql of QUOTA_MIGRATIONS)db.exec(sql);
 cleanup.push(async()=>{db.close();});
 return db;
}
const cleanup:Array<()=>Promise<unknown>>=[];
afterEach(async()=>{vi.restoreAllMocks();vi.unstubAllGlobals();vi.unstubAllEnvs();for(const close of cleanup.splice(0).reverse())await close();});
it('requires immutable configured versions and a real account; preserves account flags',async()=>{
 const e=new AccountEgress(storage(),async()=>'host-one',async id=>id===a);cleanup.push(()=>e.close());
 await e.initialize();await e.configure(profile);await e.bind(a,{id:profile.id,version:1});
 await expect(e.bind(b,{id:profile.id,version:1})).rejects.toThrow('Account unavailable');
 await expect(e.configure({...profile,endpoint:'http://127.0.0.1:19082'})).rejects.toThrow('immutable');
 await expect(e.bind(a,{id:profile.id,version:2})).rejects.toThrow('first');
 expect((await e.acquire(b)).assigned).toBe(false);
 for(const endpoint of ['http://proxy.example:80','http://user:pass@127.0.0.1:80','https://127.0.0.1:80','http://127.0.0.1:80/bypass'])expect(egressProfileSchema.safeParse({...profile,endpoint}).success).toBe(false);
});
it('pins account and version across edits and server restart without changing process proxy',async()=>{
 const kv=storage(),e=new AccountEgress(kv,async()=>'host-one',async()=>true);cleanup.push(()=>e.close());
 await e.configure(profile);await e.bind(a,{id:profile.id,version:1});
 const initial=await e.acquire(a,'trusted-session');
 await e.configure({...profile,version:2,endpoint:'http://127.0.0.1:19082'});await e.bind(a,{id:profile.id,version:2});
 expect((await e.acquire(a,'trusted-session')).profile?.version).toBe(1);
 expect((await e.acquire(a,'new-session')).profile?.version).toBe(2);
 await expect(e.acquire(b,'trusted-session')).rejects.toBeInstanceOf(EgressUnavailable);
 const restarted=new AccountEgress(kv,async()=>'host-one',async()=>true);cleanup.push(()=>restarted.close());await restarted.initialize();
 expect((await restarted.acquire(a,'trusted-session')).profile?.version).toBe(1);
 const observed=vi.fn(async(_input:unknown,init?:RequestInit)=>{expect((init as any).dispatcher).toBeDefined();expect(init?.redirect).toBe('error');return Response.json({ok:true});});
 vi.stubGlobal('fetch',observed);
 vi.stubEnv('NO_PROXY','*');vi.stubEnv('HTTPS_PROXY','http://127.0.0.1:1');
 await initial.fetch(false)!('https://model.example/v1');expect(observed).toHaveBeenCalledOnce();
 expect(process.env.HTTPS_PROXY).toBe('http://127.0.0.1:1');
});
it('keeps an already warm unassigned session on its previous route across binding and restart',async()=>{
 const kv=storage(),e=new AccountEgress(kv,async()=>'host-one',async()=>true);cleanup.push(()=>e.close());
 expect((await e.acquire(a,'already-warm')).assigned).toBe(false);
 await e.configure(profile);await e.bind(a,{id:profile.id,version:1});
 expect((await e.acquire(a,'already-warm')).assigned).toBe(false);
 expect((await e.acquire(a,'started-after-binding')).profile?.version).toBe(1);
 const restarted=new AccountEgress(kv,async()=>'host-one',async()=>true);cleanup.push(()=>restarted.close());await restarted.initialize();
 expect((await restarted.acquire(a,'already-warm')).assigned).toBe(false);
 expect((await restarted.acquire(b,'already-warm')).assigned).toBe(false);
 await restarted.bind(b,{id:profile.id,version:1});
 expect((await restarted.acquire(b,'already-warm')).assigned).toBe(false);
 expect((await restarted.acquire(b,'new-after-b-binding')).assigned).toBe(true);
 await expect(restarted.acquire(a,'new-after-b-binding')).rejects.toBeInstanceOf(EgressUnavailable);
});
it('rejects unsupported server hosts and IPv6 destinations',async()=>{
 const e=new AccountEgress(storage(),async()=>'host-two',async()=>true);cleanup.push(()=>e.close());
 await e.configure(profile);await e.bind(a,{id:profile.id,version:1});await expect(e.acquire(a)).rejects.toBeInstanceOf(EgressUnavailable);
});
it('refuses new route decisions at capacity without evicting a warm unassigned route',async()=>{
 const kv=storage(),pins=Object.fromEntries(Array.from({length:4095},(_,i)=>['assigned-'+i,{accountId:a,ref:{id:profile.id,version:1}}]));
 await kv.set('account-egress-v1',{schema:1,profiles:[profile],bindings:{[a]:{id:profile.id,version:1}},pins,unassigned:{warm:[a]}});
 const e=new AccountEgress(kv,async()=>'host-one',async id=>id===a);cleanup.push(()=>e.close());await e.initialize();
 expect((await e.acquire(a,'warm')).assigned).toBe(false);
 expect((await e.acquire(a,'assigned-0')).assigned).toBe(true);
 await expect(e.acquire(a,'new')).rejects.toBeInstanceOf(EgressUnavailable);
 expect((await e.acquire(b,'unrelated-provider')).assigned).toBe(false);
 expect((await e.acquire(a,'warm')).assigned).toBe(false);
});
it('keeps ordinary traffic working at historical capacity in real SDK storage and refuses new assignments',async()=>{
 const host=createFakePluginHost({pluginId:'account-pool-balanced'}),kv=host.bb.storage.kv;
 cleanup.push(()=>host.harness.lifecycle.dispose());
 await kv.set('account-egress-v1',{schema:1,profiles:[],bindings:{},pins:{},unassigned:Object.fromEntries(Array.from({length:4096},(_,i)=>['s'+i.toString(36),[a]]))});
 const e=new AccountEgress(kv,async()=>'host-one',async()=>true);cleanup.push(()=>e.close());await e.initialize();
 expect((await e.acquire(a,'new-ordinary')).assigned).toBe(false);
 await e.configure(profile);
 await expect(e.bind(a,{id:profile.id,version:1})).rejects.toThrow('tracking capacity');
 const restarted=new AccountEgress(kv,async()=>'host-one',async()=>true);cleanup.push(()=>restarted.close());await restarted.initialize();
 expect((await restarted.acquire(a,'new-after-restart')).assigned).toBe(false);
 await expect(restarted.bind(a,{id:profile.id,version:1})).rejects.toThrow('tracking capacity');
});
it('bounds real KV bytes without making unassigned traffic a storage quota or giving assigned traffic direct fallback',async()=>{
 const host=createFakePluginHost({pluginId:'account-pool-balanced'}),kv=host.bb.storage.kv;
 cleanup.push(()=>host.harness.lifecycle.dispose());
 const e=new AccountEgress(kv,async()=>'host-one',async()=>true);cleanup.push(()=>e.close());
 await e.configure(profile);await e.bind(b,{id:profile.id,version:1});await e.acquire(b,'warm-assigned');
 for(let i=0;i<130;i++)expect((await e.acquire(a,i.toString(36)+'x'.repeat(2040))).assigned).toBe(false);
 expect(Buffer.byteLength(JSON.stringify(await kv.get('account-egress-v1')))).toBeLessThan(256*1024);
 expect(e.snapshot().assignmentBlocked).toBe(true);
 expect((await e.acquire(a,'ordinary-after-byte-cap')).assigned).toBe(false);
 expect((await e.acquire(b,'warm-assigned')).assigned).toBe(true);
 await expect(e.acquire(b,'y'.repeat(2040))).rejects.toBeInstanceOf(EgressUnavailable);
 await expect(e.bind(a,{id:profile.id,version:1})).rejects.toThrow('tracking capacity');
});
it('sends CONNECT to the assigned socket despite NO_PROXY; socket failure never reaches the origin',async()=>{
 let connects=0,direct=0;
 const origin=http.createServer((_q,r)=>{direct++;r.end('direct');});
 await new Promise<void>(r=>origin.listen(0,'127.0.0.1',r));cleanup.push(()=>new Promise<void>(r=>origin.close(()=>r())));
 const proxy=http.createServer();proxy.on('connect',(_request,socket)=>{connects++;socket.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n');});
 await new Promise<void>(r=>proxy.listen(0,'127.0.0.1',r));
 const port=(proxy.address() as any).port,originPort=(origin.address() as any).port;
 const e=new AccountEgress(storage(),async()=>'host-one',async()=>true);cleanup.push(()=>e.close());
 await e.configure({...profile,endpoint:`http://127.0.0.1:${port}`});await e.bind(a,{id:profile.id,version:1});
 const route=await e.acquire(a);vi.stubEnv('NO_PROXY','*');
 await expect(route.fetch(false)!(`https://127.0.0.1:${originPort}/`)).rejects.toBeInstanceOf(EgressUnavailable);
 expect(connects).toBe(1);expect(direct).toBe(0);
 await new Promise<void>(r=>proxy.close(()=>r()));
 await expect(route.fetch(false)!(`https://127.0.0.1:${originPort}/`)).rejects.toBeInstanceOf(EgressUnavailable);
 expect(connects).toBe(1);expect(direct).toBe(0);
});
it('revalidates the server host for warm sessions and refuses IPv6 before dispatch',async()=>{
 let host='host-one';
 const e=new AccountEgress(storage(),async()=>host,async()=>true);cleanup.push(()=>e.close());
 await e.configure(profile);await e.bind(a,{id:profile.id,version:1});
 const route=await e.acquire(a,'session');const outgoing=vi.spyOn(globalThis,'fetch');
 await expect(route.fetch(false)!('https://[::1]/')).rejects.toBeInstanceOf(EgressUnavailable);
 host='host-two';await expect(e.acquire(a,'session')).rejects.toBeInstanceOf(EgressUnavailable);
 await expect(route.fetch(false)!('https://model.example/')).rejects.toBeInstanceOf(EgressUnavailable);
 expect(outgoing).not.toHaveBeenCalled();
});
it('migrates legacy blocked KV egress state into SQLite and scales past the 240 KiB KV cap',async()=>{
 const host=createFakePluginHost({pluginId:'account-pool-balanced'}),kv=host.bb.storage.kv;
 cleanup.push(()=>host.harness.lifecycle.dispose());
 const db=createTestDb();
 const legacyUnassigned=Object.fromEntries(Array.from({length:1700},(_,i)=>[JSON.stringify(['host-one','proj_1',`thr_old_${i}`,'codex']),[b]]));
 const legacyPinKey=JSON.stringify(['host-one','proj_1','thr_live_pin','claude']);
 await kv.set('account-egress-v1',{
   schema:1,
   profiles:[profile],
   bindings:{[a]:{id:profile.id,version:1}},
   pins:{[legacyPinKey]:{accountId:a,ref:{id:profile.id,version:1}}},
   unassigned:legacyUnassigned,
   assignmentBlocked:true,
 });
 const e=new AccountEgress(kv,async()=>'host-one',async()=>true,undefined,db);cleanup.push(()=>e.close());
 await e.initialize();
 expect(e.snapshot().assignmentBlocked).toBe(false);
 expect(Buffer.byteLength(JSON.stringify(await kv.get('account-egress-v1')))).toBeLessThan(2048);
 expect((await e.acquire(a,legacyPinKey)).assigned).toBe(true);
 expect((await e.acquire(b,JSON.stringify(['host-one','proj_1','thr_old_0','codex']))).assigned).toBe(false);
 // New proxied threads succeed past 240 KiB without ever blocking.
 for(let i=0;i<200;i++){
   const k=JSON.stringify(['host-one','proj_1',`thr_new_${i}_${'x'.repeat(1200)}`,'claude']);
   expect((await e.acquire(a,k)).assigned).toBe(true);
 }
 expect(Buffer.byteLength(JSON.stringify(await kv.get('account-egress-v1')))).toBeLessThan(2048);
 // Switch pinned account persists in SQLite across restart.
 await e.bind(b,{id:profile.id,version:1});
 await e.switchPinnedAccount(legacyPinKey,a,b);
 const restarted=new AccountEgress(kv,async()=>'host-one',async()=>true,undefined,db);cleanup.push(()=>restarted.close());
 await restarted.initialize();
 expect(restarted.pinnedAccount(legacyPinKey)).toBe(b);
 expect((await restarted.acquire(b,legacyPinKey)).assigned).toBe(true);
});
it('proves paired-store backup/restore rollback to an old KV-only version on disposable disk stores',async()=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'egress-rollback-paired-'));
 cleanup.push(()=>fs.rm(dir,{recursive:true,force:true}));
 const dbPath=path.join(dir,'data.db');
 const dbBackupPath=path.join(dir,'data.db.bak');
 const kv=storage();
 const activeKey=JSON.stringify(['host-one','proj_1','thr_active','claude']);
 const hiddenKey=JSON.stringify(['host-one','proj_1','thr_hidden','claude']);
 const archivedKey=JSON.stringify(['host-one','proj_1','thr_archived','claude']);
 const unassKey=JSON.stringify(['host-one','proj_1','thr_unass','codex']);
 const preUpgradeKv={
   schema:1 as const,
   profiles:[profile],
   bindings:{[a]:{id:profile.id,version:1}},
   pins:{
     [activeKey]:{accountId:a,ref:{id:profile.id,version:1}},
     [hiddenKey]:{accountId:a,ref:{id:profile.id,version:1}},
     [archivedKey]:{accountId:a,ref:{id:profile.id,version:1}},
   },
   unassigned:{[unassKey]:[b]},
   assignmentBlocked:false,
 };
 await kv.set('account-egress-v1',preUpgradeKv);
 const preDb=new Database(dbPath);
 for(const sql of QUOTA_MIGRATIONS.slice(0,-1))preDb.exec(sql);
 preDb.close();

 // Take a paired backup of both KV and SQLite before upgrading.
 const kvBackup=structuredClone(await kv.get('account-egress-v1'));
 await fs.copyFile(dbPath,dbBackupPath);

 // Upgrade: apply new migration and migrate legacy KV pins/unassigned into SQLite.
 const upgradedDb=new Database(dbPath);
 upgradedDb.exec(QUOTA_MIGRATIONS.at(-1)!);
 const upgraded=new AccountEgress(kv,async()=>'host-one',async()=>true,undefined,upgradedDb);
 await upgraded.initialize();
 const postUpgradeKey=JSON.stringify(['host-one','proj_1','thr_post_upgrade','claude']);
 expect((await upgraded.acquire(a,postUpgradeKey)).assigned).toBe(true);
 await upgraded.close();
 upgradedDb.close();

 // Old KV-only reinstall alone (without restoring paired backup) does NOT retain migrated pins.
 const naiveDowngrade=new AccountEgress(kv,async()=>'host-one',async()=>true);
 cleanup.push(()=>naiveDowngrade.close());
 await naiveDowngrade.initialize();
 expect(naiveDowngrade.pinnedAccount(activeKey)).toBeNull();

 // Restoring the paired KV + SQLite backup restores full pre-upgrade state for old KV-only code.
 await kv.set('account-egress-v1',structuredClone(kvBackup));
 await fs.copyFile(dbBackupPath,dbPath);
 const rolledBack=new AccountEgress(kv,async()=>'host-one',async()=>true);
 cleanup.push(()=>rolledBack.close());
 await rolledBack.initialize();
 for(const key of [activeKey,hiddenKey,archivedKey]){
   expect(rolledBack.pinnedAccount(key)).toBe(a);
   expect((await rolledBack.acquire(a,key)).profile?.version).toBe(1);
   await expect(rolledBack.acquire(b,key)).rejects.toBeInstanceOf(EgressUnavailable);
 }
 expect((await rolledBack.acquire(b,unassKey)).assigned).toBe(false);
});

it('proves reverse migration (exportToLegacyKv) for downgrade rollback and fails closed over 240 KiB',async()=>{
 const kv=storage(),db=createTestDb();
 const oldPin=JSON.stringify(['host-one','proj_1','thr_old_pin','claude']);
 const oldUnass=JSON.stringify(['host-one','proj_1','thr_old_unass','codex']);
 await kv.set('account-egress-v1',{
   schema:1,
   profiles:[profile],
   bindings:{[a]:{id:profile.id,version:1},[b]:{id:profile.id,version:1}},
   pins:{[oldPin]:{accountId:a,ref:{id:profile.id,version:1}}},
   unassigned:{[oldUnass]:[b]},
   assignmentBlocked:false,
 });
 const upgraded=new AccountEgress(kv,async()=>'host-one',async()=>true,undefined,db);
 cleanup.push(()=>upgraded.close());
 await upgraded.initialize();
 const newPin=JSON.stringify(['host-one','proj_1','thr_new_pin','claude']);
 expect((await upgraded.acquire(a,newPin)).assigned).toBe(true);
 await upgraded.switchPinnedAccount(oldPin,a,b);

 // Reverse-migrate SQLite back into legacy KV before downgrading to KV-only code.
 const exported=await upgraded.exportToLegacyKv();
 expect(exported.ok).toBe(true);
 if(exported.ok){
   expect(exported.pins).toBe(2);
   expect(exported.unassigned).toBe(1);
   expect(exported.bytes).toBeLessThan(240*1024);
 }
 const kvOnlyAfterDowngrade=new AccountEgress(kv,async()=>'host-one',async()=>true);
 cleanup.push(()=>kvOnlyAfterDowngrade.close());
 await kvOnlyAfterDowngrade.initialize();
 expect(kvOnlyAfterDowngrade.pinnedAccount(oldPin)).toBe(b);
 expect(kvOnlyAfterDowngrade.pinnedAccount(newPin)).toBe(a);
 expect((await kvOnlyAfterDowngrade.acquire(b,oldPin)).profile?.version).toBe(1);
 expect((await kvOnlyAfterDowngrade.acquire(a,newPin)).profile?.version).toBe(1);
 expect((await kvOnlyAfterDowngrade.acquire(b,oldUnass)).assigned).toBe(false);

 // If SQLite grows past the 240 KiB legacy KV limit, exportToLegacyKv fails closed without mutating KV.
 const kvBeforeOverflow=structuredClone(await kv.get('account-egress-v1'));
 for(let i=0;i<220;i++){
   await upgraded.acquire(a,JSON.stringify(['host-one','proj_1',`thr_big_${i}_${'x'.repeat(1100)}`,'claude']));
 }
 const refused=await upgraded.exportToLegacyKv();
 expect(refused.ok).toBe(false);
 if(!refused.ok)expect(refused.bytes).toBeGreaterThan(240*1024);
 expect(await kv.get('account-egress-v1')).toEqual(kvBeforeOverflow);
});

it('recovers idempotently after interruption between SQLite copy and KV shrink',async()=>{
 const baseKv=storage(),db=createTestDb();
 const pinKey=JSON.stringify(['host-one','proj_1','thr_interrupt_pin','claude']);
 const unassKey=JSON.stringify(['host-one','proj_1','thr_interrupt_unass','codex']);
 await baseKv.set('account-egress-v1',{
   schema:1,
   profiles:[profile],
   bindings:{[a]:{id:profile.id,version:1}},
   pins:{[pinKey]:{accountId:a,ref:{id:profile.id,version:1}}},
   unassigned:{[unassKey]:[b]},
   assignmentBlocked:true,
 });
 let failKvSet=true;
 const flakyKv:PoolKvStorage={
   get:k=>baseKv.get(k),
   set:async(k,v)=>{
     if(failKvSet && k==='account-egress-v1')throw new Error('simulated crash before KV shrink');
     await baseKv.set(k,v);
   },
   delete:k=>baseKv.delete(k),
   list:p=>baseKv.list(p),
 };
 const crashed=new AccountEgress(flakyKv,async()=>'host-one',async()=>true,undefined,db);
 cleanup.push(()=>crashed.close());
 await expect(crashed.initialize()).rejects.toThrow('simulated crash before KV shrink');

 // SQLite already received the copied rows while KV still holds the unshrunk legacy blob.
 expect((db.prepare('SELECT count(*) as c FROM egress_pins').get() as {c:number}).c).toBe(1);
 expect((db.prepare('SELECT count(*) as c FROM egress_unassigned').get() as {c:number}).c).toBe(1);
 const unshrunkKv=egressStateSchema.parse(await baseKv.get('account-egress-v1'));
 expect(Object.keys(unshrunkKv.pins)).toEqual([pinKey]);
 expect(Object.keys(unshrunkKv.unassigned)).toEqual([unassKey]);
 expect(unshrunkKv.assignmentBlocked).toBe(true);

 // Restart against the same KV + SQLite: initialize completes idempotently and shrinks KV.
 failKvSet=false;
 const recovered=new AccountEgress(flakyKv,async()=>'host-one',async()=>true,undefined,db);
 cleanup.push(()=>recovered.close());
 await recovered.initialize();
 expect((db.prepare('SELECT count(*) as c FROM egress_pins').get() as {c:number}).c).toBe(1);
 expect((db.prepare('SELECT count(*) as c FROM egress_unassigned').get() as {c:number}).c).toBe(1);
 const shrunkKv=egressStateSchema.parse(await baseKv.get('account-egress-v1'));
 expect(shrunkKv.pins).toEqual({});
 expect(shrunkKv.unassigned).toEqual({});
 expect(shrunkKv.assignmentBlocked).toBe(false);
 expect(recovered.snapshot().assignmentBlocked).toBe(false);
 expect((await recovered.acquire(a,pinKey)).profile?.version).toBe(1);
 expect((await recovered.acquire(b,unassKey)).assigned).toBe(false);
});

it('preserves pin continuity for active, hidden, and archived threads across migration, restart, and confirmed-deletion prune',async()=>{
 expect(extractEgressThreadId(JSON.stringify(['host-one','proj_1','thr_abc','claude']))).toBe('thr_abc');
 expect(extractEgressThreadId(JSON.stringify(['host-one',null,'thr_root','codex']))).toBe('thr_root');
 expect(extractEgressThreadId(JSON.stringify(['claude','host-one','session:123']))).toBeNull();
 expect(extractEgressThreadId('plain-key')).toBeNull();

 const kv=storage(),db=createTestDb();
 const activePin=JSON.stringify(['host-one','proj_1','thr_active','claude']);
 const hiddenPin=JSON.stringify(['host-one','proj_1','thr_hidden','claude']);
 const archivedPin=JSON.stringify(['host-one','proj_1','thr_archived','claude']);
 const dead404Pin=JSON.stringify(['host-one','proj_1','thr_dead_404','claude']);
 const deadSoftUnass=JSON.stringify(['host-one','proj_1','thr_dead_soft','codex']);
 const nonThread=JSON.stringify(['codex','host-one','session:external']);
 await kv.set('account-egress-v1',{
   schema:1,
   profiles:[profile],
   bindings:{[a]:{id:profile.id,version:1}},
   pins:{
     [activePin]:{accountId:a,ref:{id:profile.id,version:1}},
     [hiddenPin]:{accountId:a,ref:{id:profile.id,version:1}},
     [archivedPin]:{accountId:a,ref:{id:profile.id,version:1}},
     [dead404Pin]:{accountId:a,ref:{id:profile.id,version:1}},
   },
   unassigned:{[deadSoftUnass]:[b],[nonThread]:[b]},
   assignmentBlocked:false,
 });

 const e=new AccountEgress(kv,async()=>'host-one',async()=>true,undefined,db);cleanup.push(()=>e.close());
 await e.initialize();
 await e.configure({...profile,version:2,endpoint:'http://127.0.0.1:19082'});
 await e.bind(a,{id:profile.id,version:2});

 const pruned=await reconcileDeletedEgressThreads(e,{
   list:async({archived,includeHidden})=>{
     expect(includeHidden).toBe(true);
     return archived?[{id:'thr_archived'}]:[{id:'thr_active'},{id:'thr_hidden'}];
   },
   get:async({threadId})=>{
     if(threadId==='thr_dead_404')throw Object.assign(new Error('not found'),{status:404,code:'thread_not_found'});
     if(threadId==='thr_dead_soft')return {deletedAt:1700000000000};
     return {deletedAt:null};
   },
 });
 expect(pruned).toEqual({removedPins:1,removedUnassigned:1,preservedUncertain:0});

 const restarted=new AccountEgress(kv,async()=>'host-one',async()=>true,undefined,db);cleanup.push(()=>restarted.close());
 await restarted.initialize();
 // Active, hidden, and archived threads all retain their v1 pin and fail closed on account mismatch.
 for(const key of [activePin,hiddenPin,archivedPin]){
   expect(restarted.pinnedAccount(key)).toBe(a);
   expect((await restarted.acquire(a,key)).profile?.version).toBe(1);
   await expect(restarted.acquire(b,key)).rejects.toBeInstanceOf(EgressUnavailable);
 }
 expect(restarted.snapshot().pins[dead404Pin]).toBeUndefined();
 expect(restarted.snapshot().unassigned[deadSoftUnass]).toBeUndefined();
 expect(restarted.snapshot().unassigned[nonThread]).toEqual([b]);
});

it('multi-page concurrent archive and reorder regression: preserves omitted live threads and all uncertain omissions',async()=>{
 const kv=storage(),db=createTestDb();
 const e=new AccountEgress(kv,async()=>'host-one',async()=>true,undefined,db);cleanup.push(()=>e.close());
 await e.initialize();
 await e.configure(profile);await e.bind(a,{id:profile.id,version:1});

 const keyOf=(tid:string,provider:'claude'|'codex'='claude')=>JSON.stringify(['host-one','proj_1',tid,provider]);
 // Multi-page active list (pageLimit = 5): 12 active threads across 3 offset pages.
 const activeList=['t0','t1','t2','t3','t4','t5','thr_reordered','thr_archived_mid','t8','t9','t10','t11'];
 const archivedList=['arch0'];
 const allRecords=new Map<string,{deletedAt:number|null}>([
   ...activeList.map(id=>[id,{deletedAt:null}] as const),
   ...archivedList.map(id=>[id,{deletedAt:null}] as const),
   ['thr_confirmed_soft',{deletedAt:1700000000000}],
 ]);

 for(const tid of ['thr_reordered','thr_archived_mid','thr_uncertain_503','thr_uncertain_404_generic','thr_uncertain_network','thr_confirmed_404']){
   await e.acquire(a,keyOf(tid,'claude'));
 }
 await e.acquire(b,keyOf('thr_confirmed_soft','codex'));

 // Simulate concurrent mutations while offset-paging:
 // - After page 0 of active is read, thr_reordered jumps to index 0 (already scanned)
 //   and thr_archived_mid moves out of active before page 1 is read; and archived list
 //   also omits thr_archived_mid because it was archived only after archived page scan
 //   or pushed past its offset.
 const observedListed=new Set<string>();
 let mutatedActive=false;
 const mockThreads={
   list:async({archived,limit,offset}:{archived:boolean;includeHidden:boolean;limit:number;offset:number})=>{
     if(!archived){
       const page=activeList.slice(offset,offset+limit).map(id=>({id}));
       for(const row of page)observedListed.add(row.id);
       if(offset===0 && !mutatedActive){
         mutatedActive=true;
         // Move thr_reordered from index 6 -> index 0 (already passed by offset=5).
         activeList.splice(activeList.indexOf('thr_reordered'),1);
         activeList.unshift('thr_reordered');
         // Archive thr_archived_mid out of active list; place at index 0 of archived
         // while simulating archived scan missing it too.
         activeList.splice(activeList.indexOf('thr_archived_mid'),1);
       }
       return page;
     }
     const page=archivedList.slice(offset,offset+limit).map(id=>({id}));
     for(const row of page)observedListed.add(row.id);
     return page;
   },
   get:async({threadId}:{threadId:string})=>{
     if(threadId==='thr_uncertain_503')throw Object.assign(new Error('upstream 503'),{status:503,code:'service_unavailable'});
     if(threadId==='thr_uncertain_404_generic')throw Object.assign(new Error('route missing'),{status:404});
     if(threadId==='thr_uncertain_network')throw new Error('ECONNRESET');
     if(threadId==='thr_confirmed_404')throw Object.assign(new Error('Thread not found'),{status:404,code:'thread_not_found'});
     const found=allRecords.get(threadId);
     if(!found)throw Object.assign(new Error('Thread not found'),{status:404,code:'thread_not_found'});
     return found;
   },
 };

 // Confirm classifyThreadForEgressPrune semantics directly.
 expect(await classifyThreadForEgressPrune(id=>mockThreads.get({threadId:id}),'thr_reordered')).toBe('exists');
 expect(await classifyThreadForEgressPrune(id=>mockThreads.get({threadId:id}),'thr_confirmed_404')).toBe('confirmed-deleted');
 expect(await classifyThreadForEgressPrune(id=>mockThreads.get({threadId:id}),'thr_confirmed_soft')).toBe('confirmed-deleted');
 expect(await classifyThreadForEgressPrune(id=>mockThreads.get({threadId:id}),'thr_uncertain_503')).toBe('uncertain');
 expect(await classifyThreadForEgressPrune(id=>mockThreads.get({threadId:id}),'thr_uncertain_404_generic')).toBe('uncertain');

 const result=await reconcileDeletedEgressThreads(e,mockThreads,5);
 // Prove the multi-page offset scan actually omitted both moving threads.
 expect(observedListed.has('thr_reordered')).toBe(false);
 expect(observedListed.has('thr_archived_mid')).toBe(false);
 // Yet ONLY confirmed-deleted threads were pruned; moving + uncertain threads are all preserved.
 expect(result).toEqual({removedPins:1,removedUnassigned:1,preservedUncertain:3});
 const snap=e.snapshot();
 expect(snap.pins[keyOf('thr_reordered')]).toBeDefined();
 expect(snap.pins[keyOf('thr_archived_mid')]).toBeDefined();
 expect(snap.pins[keyOf('thr_uncertain_503')]).toBeDefined();
 expect(snap.pins[keyOf('thr_uncertain_404_generic')]).toBeDefined();
 expect(snap.pins[keyOf('thr_uncertain_network')]).toBeDefined();
 expect(snap.pins[keyOf('thr_confirmed_404')]).toBeUndefined();
 expect(snap.unassigned[keyOf('thr_confirmed_soft','codex')]).toBeUndefined();

 // If the prefilter list itself throws, pruning falls back safely to per-thread verification without dropping live/uncertain threads.
 const fallbackResult=await e.pruneConfirmedDeletedThreads(
   id=>classifyThreadForEgressPrune(tid=>mockThreads.get({threadId:tid}),id),
   async()=>{throw new Error('list failed');},
 );
 expect(fallbackResult).toEqual({removedPins:0,removedUnassigned:0,preservedUncertain:3});
 expect(e.snapshot().pins[keyOf('thr_reordered')]).toBeDefined();
});
