import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { NativeSessions, NATIVE_LEASE_MS } from './native-sessions.js';
import type { Probe } from './native-invocation.js';

const caller = {hostId:'mac',projectId:'project',threadId:'original'};
const catalog = {hostId:'catalog',projectId:'project'};
const executor = {id:'family',accountId:'subscription',hostId:'mac',enabled:true,
  callerIds:['mac'],catalogCallerIds:['catalog'],projectIds:['project']};
const acquire = () => ({action:'acquire',executorId:'family',sessionId:randomUUID()});
const owner = {pid:1234,pgid:1234,boot:randomUUID(),start:'12345'};

async function fixture() {
  let now = 1000;
  let data:unknown;
  const kv = {get:async <T>()=>structuredClone(data) as T,set:async (_:string,next:unknown)=>{data=structuredClone(next);}};
  const restart = async () => {
    const next = new NativeSessions(kv,()=>now);
    await next.initialize();
    return next;
  };
  const sessions = await restart();
  await sessions.configure(executor);
  await sessions.setManaged(true);
  const input = {...acquire(),invocationId:randomUUID()};
  const running: Probe = async query => ({...query,owner,phase:'running'});
  sessions.probe = running;
  const first = await sessions.request(caller,input);
  return {sessions,first,input,restart,expire:()=>{now+=NATIVE_LEASE_MS+1;}};
}

describe('native invocation reconciliation',()=>{
  it('binds duplicate acquisitions, rejects an unverified stop, and never accepts HTTP process evidence',async()=>{
    const {sessions,first,input} = await fixture();
    expect(await sessions.request(caller,input)).toEqual(first);
    await expect(sessions.request(caller,{...input,invocationId:randomUUID()})).rejects.toThrow('native-session-bound');
    await expect(sessions.request(caller,{action:'release',leaseId:first.leaseId,stopped:true})).rejects.toThrow('native-stop-unconfirmed');
    await expect(sessions.request(caller,{...input,owner})).rejects.toThrow();
    const spy = vi.fn();
    sessions.probe=spy;
    await expect(sessions.request(catalog,input)).rejects.toThrow('native-executor-denied');
    expect(spy).not.toHaveBeenCalled();
    expect((await sessions.snapshot()).leases).toHaveLength(1);
  });

  it.each(['offline','missing','boot','start','pid','group','hostId','accountId','executorId','sessionId','leaseId','kind','invocationId','challenge','running'])(
    'keeps the subscription quarantined for %s evidence',async fault=>{
      const {restart,first}=await fixture();
      const sessions=await restart();
      sessions.probe=async q=>{
        if(fault==='offline')throw Error('offline');
        if(fault==='missing')return null;
        const proof={...q,owner:{...owner},phase:'reaped'};
        if(fault==='running')proof.phase='running';
        else if(fault==='pid')proof.owner.pid=proof.owner.pgid=1235;
        else if(fault==='group')proof.owner.pgid=1235;
        else if(fault==='boot'||fault==='start')proof.owner[fault]=randomUUID();
        else Object.assign(proof,{[fault]:fault==='kind'?'catalog':randomUUID()});
        return proof;
      };
      await expect(sessions.request(catalog,{...acquire(),kind:'catalog'})).rejects.toThrow('native-lane-quarantined');
      expect((await sessions.snapshot()).leases).toMatchObject([{id:first.leaseId,state:'uncertain'}]);
    });

  it('recovers a queued catalog request after host rejoin without replaying a stale reply',async()=>{
    const {sessions,first,expire}=await fixture();
    const queued=await sessions.request(catalog,{...acquire(),kind:'catalog'});
    expect(queued.state).toBe('queued');
    // Restart preserves a still-live queued request. Its first poll must fail quickly.
    const poll={action:'poll',leaseId:queued.leaseId};
    await sessions.initialize();
    let stale:unknown;
    sessions.probe=async q=>{stale={...q,owner,phase:'reaped'};throw Error('lost response');};
    await expect(sessions.request(catalog,poll)).rejects.toThrow('native-lane-quarantined');
    sessions.probe=async()=>stale;
    await expect(sessions.request(catalog,poll)).rejects.toThrow('native-lane-quarantined');
    sessions.probe=async q=>({...q,owner,phase:'reaped'});
    expect(await sessions.request(catalog,poll)).toMatchObject({state:'active',leaseId:queued.leaseId});
    await expect(sessions.request(caller,{action:'release',leaseId:first.leaseId,stopped:true})).rejects.toThrow('native-lease-denied');
    expire();
    await expect(sessions.request(caller,acquire())).rejects.toThrow('native-lane-quarantined');
  });

  it('discards an in-flight reply when the plugin shuts down',async()=>{
    const {sessions,expire,restart,first}=await fixture();
    expire();
    sessions.probe=async q=>{
      await sessions.close();
      return {...q,owner,phase:'reaped'};
    };
    await expect(sessions.request(caller,acquire())).rejects.toThrow('native-shutting-down');
    expect((await (await restart()).snapshot()).leases).toMatchObject([{id:first.leaseId,state:'uncertain'}]);
  });

  it('serializes parallel recovery and admits exactly one contender',async()=>{
    const {sessions,expire,restart}=await fixture();
    expire();
    let resolve!: () => void;
    const both = new Promise<void>(done => {resolve=done;});
    let count=0;
    sessions.probe=async q=>{
      if(++count===2)resolve();
      await both;
      return {...q,owner,phase:'reaped'};
    };
    const results=await Promise.all([sessions.request(caller,acquire()),sessions.request(catalog,{...acquire(),kind:'catalog'})]);
    expect(results.map(r=>r.state).sort()).toEqual(['active','queued']);
    const snapshot=await (await restart()).snapshot();
    expect(snapshot.events.filter(e=>e.event==='reconciled')).toHaveLength(1);
    expect(snapshot.leases.map(l=>l.state).sort()).toEqual(['queued','uncertain']);
  });
});
