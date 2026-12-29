import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile, readFile, watch } from 'node:fs/promises';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';
import { NativeSessions, nativeHttp } from './native-sessions.js';
import { inspectInvocation } from '../scripts/agy-invocation.mjs';

const script = fileURLToPath(new URL('../scripts/agy-pool-acp.mjs', import.meta.url));
const agent = `#!${process.execPath}
const readline = require('node:readline');
const fs = require('node:fs');
readline.createInterface({input: process.stdin}).on('line', line => {
  const {id, method} = JSON.parse(line);
  if (method === 'session/prompt') {
    const watcher = fs.watch(process.env.HOME, (_, name) => {
      if (name === 'finish') { watcher.close(); process.exit(0); }
    });
    console.log(JSON.stringify({jsonrpc:'2.0', method:'holding', params:{pid:process.pid}}));
  } else console.log(JSON.stringify({jsonrpc:'2.0',id,result:{ok:true}}));
});
`;

it('recovers a crashed ACP wrapper only after its actual group exits, across restart and catalog admission',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'agy-crash-'));
  vi.stubEnv('HOME',dir);
  const socket=join(dir,'s'), profile=join(dir,'profile'), agy=join(dir,'fake'), catalogTokenFile=join(dir,'catalog');
  const journal=join(dir,'.local','state','oxi-agy');
  const executor={id:'family',hostId:'mac',accountId:'sub',enabled:true,projectIds:['p'],callerIds:['mac'],catalogCallerIds:['catalog']};
  let stored:unknown;
  const storage={get:async<T>()=>structuredClone(stored) as T,set:async(_:string,value:unknown)=>{stored=structuredClone(value);}};
  let sessions=new NativeSessions(storage);
  sessions.probe=async q=>inspectInvocation(q);
  let invocationId='';
  const grants:string[]=[];
  const server=createServer(async(req,res)=>{
    const parts=[];
    for await(const piece of req)parts.push(piece);
    const body=Buffer.concat(parts).toString();
    const input=JSON.parse(body);
    if(input.action==='acquire'&&input.kind==='task')invocationId=input.invocationId;
    const reply=await nativeHttp(new Request('http://localhost/native/agy',{
      method:'POST',headers:{authorization:req.headers.authorization!},body,
    }),sessions,async token=>token==='task'?{hostId:'mac',threadId:'one',projectId:'p'}:
      token==='catalog'?{hostId:'catalog',projectId:'p'}:null);
    const data=await reply.text();
    if(input.action==='acquire'&&reply.ok){
      grants.push(JSON.parse(data).leaseId);
      if(grants.length===1){res.destroy();return;} // Drop the first committed reply.
    }
    res.writeHead(reply.status).end(data);
  });
  const cleanups:Array<()=>Promise<void>>=[];
  function launch(catalog:boolean) {
    const wrapper=spawn(process.execPath,[script,profile],{env:{...process.env,HOME:dir,
      OXI_AGY_NATIVE_REQUIRED:'1',OXI_AGY_NATIVE_CATALOG_ONLY:catalog?'1':'0',
      OXI_AGY_NATIVE_EXECUTOR:'family',OXI_AGY_NATIVE_TOKEN:'task'}});
    const lines=createInterface({input:wrapper.stdout})[Symbol.asyncIterator]();
    const exit=once(wrapper,'exit');
    cleanups.push(async()=>{wrapper.stdin.end();await exit;});
    return {wrapper,exit,async call(id:number,method:string){
      wrapper.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method})+'\n');
      const next=await lines.next();
      if(next.done)throw Error('Launcher failed');
      return JSON.parse(next.value);
    }};
  }
  try{
    await sessions.initialize();await sessions.configure(executor);await sessions.setManaged(true);
    await writeFile(agy,agent,{mode:0o700});
    await writeFile(catalogTokenFile,'catalog',{mode:0o600});
    await writeFile(profile,JSON.stringify({executorId:'family',socket,agy,catalogTokenFile}),{mode:0o600});
    server.listen(socket);
    await once(server,'listening');
    const task=launch(false);
    expect((await task.call(1,'initialize')).result.ok).toBe(true);
    expect(grants).toEqual([expect.any(String),grants[0]]);
    const holding=await task.call(2,'session/prompt');
    expect(holding.method).toBe('holding');
    const path=join(journal,invocationId);
    const entry=JSON.parse(await readFile(path,'utf8'));
    expect(entry.owner.pid).toBe(holding.params.pid);
    expect(entry.owner.pgid).toBe(holding.params.pid);
    task.wrapper.kill('SIGKILL');
    await task.exit;
    sessions=new NativeSessions(storage);
    sessions.probe=async q=>inspectInvocation(q);
    await sessions.initialize();
    const waiting=launch(true);
    const blocked=await waiting.call(1,'initialize');
    expect(blocked.error.message).toContain('bb pool native status');
    expect((await sessions.snapshot()).leases).toMatchObject([{state:'uncertain',kind:'task'}]);
    const changes=watch(journal,{signal:AbortSignal.timeout(4000)});
    const receipt=(async()=>{
      for await(const change of changes)if(change.filename===invocationId)return JSON.parse(await readFile(path,'utf8'));
    })();
    await writeFile(join(dir,'finish'),'');
    expect(await receipt).toMatchObject({phase:'reaped',owner:entry.owner});
    // A reused PID (or surviving group) vetoes even a real waitpid receipt.
    for(const live of [entry.owner.pid,-entry.owner.pgid]){
      const kill=process.kill;
      const probe=vi.spyOn(process,'kill').mockImplementation((pid,signal)=>pid===live && signal===0?true:kill(pid,signal));
      try {
        expect(()=>inspectInvocation(entry)).toThrow('Stop unconfirmed');
      } finally {probe.mockRestore();}
    }
    const retry=launch(true);
    expect((await retry.call(1,'initialize')).result.ok).toBe(true);
    expect((await retry.call(2,'session/prompt')).error.code).toBe(-32601);
    const state=await sessions.snapshot();
    expect(state.leases).toHaveLength(0);
    expect(state.events.filter(e=>e.event==='reconciled')).toHaveLength(1);
  }finally{
    await writeFile(join(dir,'finish'),'');
    await Promise.all(cleanups.map(fn=>fn()));
    server.close();vi.unstubAllEnvs();
    await rm(dir,{recursive:true,force:true});
  }
},12000);
