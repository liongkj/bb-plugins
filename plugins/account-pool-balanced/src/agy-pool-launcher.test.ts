import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const launcher = fileURLToPath(new URL('../scripts/agy-pool-acp.mjs', import.meta.url));
const fakeAgent = `#!${process.execPath}
const readline = require('node:readline');
let turns = 0;
const leaked = Object.keys(process.env).some(key => key.startsWith('OXI_AGY_'));
readline.createInterface({input: process.stdin}).on('line', line => {
  const {id, method} = JSON.parse(line);
  if (method === 'session/prompt') turns++;
  process.stdout.write(JSON.stringify({jsonrpc:'2.0',id,result:{turns,leaked}})+'\\n');
});
`;

async function fixture(catalog = false) {
  const dir = await mkdtemp(join(tmpdir(), 'bb-agy-'));
  const socket = join(dir, 's');
  const agy = join(dir, 'fake-agy');
  const profile = join(dir, 'profile.json');
  const catalogTokenFile = join(dir, 'catalog-token');
  await writeFile(agy, fakeAgent, { mode: 0o700 });
  await writeFile(catalogTokenFile, 'catalog-only', { mode: 0o600 });
  await writeFile(profile, JSON.stringify({ executorId: 'fixture', socket, agy, catalogTokenFile }), { mode: 0o600 });
  const calls: Array<{ action: string; kind?: string; completed?: boolean; stopped?: boolean; auth?: string }> = [];
  let deny = false;
  const server = createServer(async (request, response) => {
    const parts = [];
    for await (const chunk of request) parts.push(chunk);
    const payload = JSON.parse(Buffer.concat(parts).toString('utf8'));
    calls.push({ ...payload, auth: request.headers.authorization });
    if (deny) {
      response.writeHead(403).end('{}');
      return;
    }
    response.setHeader('content-type', 'application/json');
    const reply = payload.action === 'release' ? { released: true } : { leaseId: 'slot', state: 'active', supervised:true };
    response.end(JSON.stringify(reply));
  });
  server.listen(socket);
  await once(server, 'listening');
  const child: ChildProcessWithoutNullStreams = spawn(process.execPath, [launcher, profile], {
    env: { ...process.env, HOME:dir, OXI_AGY_NATIVE_REQUIRED: '1', OXI_AGY_NATIVE_EXECUTOR: 'fixture',
      OXI_AGY_NATIVE_CATALOG_ONLY: catalog ? '1' : '0', OXI_AGY_NATIVE_TOKEN: 'task-only' },
  });
  const responses = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const exit = once(child, 'close');
  return {
    calls, exit,
    deny() { deny = true; },
    async call(id: number, method: string) {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method }) + '\n');
      const line = await responses.next();
      if (line.done) throw Error('Launcher exited without a response');
      return JSON.parse(line.value);
    },
    async dispose() {
      child.stdin.end();
      await exit;
      server.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

it('releases each Pooler slot before publishing its result and keeps the ACP process warm', async () => {
  const launcher = await fixture();
  try {
    for (let turn = 1; turn <= 2; turn++) {
      const reply = await launcher.call(turn, 'session/prompt');
      expect(reply.result).toEqual({ turns: turn, leaked: false });
      expect(launcher.calls.slice(-2)).toMatchObject([
        { action: 'acquire', kind: 'task', auth: 'Bearer task-only' },
        { action: 'release', completed: true, auth: 'Bearer task-only' },
      ]);
    }
  } finally {
    await launcher.dispose();
  }
});

it('uses only the catalog credential and refuses model prompts during discovery', async () => {
  const launcher = await fixture(true);
  try {
    expect((await launcher.call(1, 'initialize')).result).toEqual({ turns: 0, leaked: false });
    expect((await launcher.call(2, 'session/prompt')).error.code).toBe(-32601);
    expect(launcher.calls).toMatchObject([
      { action: 'acquire', kind: 'catalog', auth: 'Bearer catalog-only' },
      { action: 'release', completed: true, auth: 'Bearer catalog-only' },
    ]);
  } finally {
    await launcher.dispose();
  }
});

it('stops without forwarding an ACP request that Pooler denies', async () => {
  const launcher = await fixture();
  try {
    launcher.deny();
    await expect(launcher.call(1, 'session/prompt')).rejects.toThrow('Launcher exited without a response');
    expect(await launcher.exit).toEqual([1, null]);
    expect(launcher.calls).toHaveLength(1);
  } finally {
    await launcher.dispose();
  }
});
