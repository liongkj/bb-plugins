import assert from 'node:assert/strict';
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { findStateDir, KNOWN_TABLES, listAgents, readAgent } from './state.js';

const here = fileURLToPath(new URL('.', import.meta.url));
const fixtureState = join(here, 'fixtures', 'wrangler-state', 'v3');

function fixtureAgentFile(): string {
  const { agents } = listAgents(fixtureState);
  assert.equal(agents.length, 1);
  return agents[0]!.file;
}

test('findStateDir resolves the default location and a --persist-to override', () => {
  const root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'think-state-'));
  try {
    assert.equal(findStateDir(root), null);
    mkdirSync(join(root, '.wrangler', 'state', 'v3', 'do'), { recursive: true });
    assert.equal(findStateDir(root), join(root, '.wrangler', 'state', 'v3'));
    mkdirSync(join(root, 'custom', 'v3', 'observability'), { recursive: true });
    assert.equal(findStateDir(root, 'custom'), join(root, 'custom', 'v3'));
    assert.equal(findStateDir(root, join(root, 'custom', 'v3')), join(root, 'custom', 'v3'));
    assert.equal(findStateDir(here, join('fixtures', 'wrangler-state')), fixtureState);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('listAgents maps the hashed DO file back to script, class and instance name', () => {
  const result = listAgents(fixtureState);
  assert.equal(result.total, 1);
  assert.equal(result.truncated, false);
  const agent = result.agents[0]!;
  assert.equal(agent.script, 'think-proto');
  assert.equal(agent.className, 'ProtoAgent');
  assert.equal(agent.instanceName, 'p2');
  assert.equal(agent.isThink, true);
  assert.equal(agent.error, null);
  assert.ok(agent.sizeBytes > 0);
  assert.ok(agent.tablesPresent.includes('cf_agents_session_messages'));
  assert.ok(agent.file.endsWith('.sqlite'));
});

test('readAgent returns the memory block, transcript, tool call and declared schedule', () => {
  const snapshot = readAgent(fixtureAgentFile());
  assert.equal(snapshot.instanceName, 'p2');
  assert.deepEqual(snapshot.missingTables, []);

  assert.equal(snapshot.contextBlocks.total, 1);
  const memory = snapshot.contextBlocks.items[0]!;
  assert.equal(memory.label, 'memory');
  assert.equal(memory.content.text, 'User likes tea.');
  assert.equal(memory.updatedAt, '2026-12-12T01:06:16Z');

  assert.equal(snapshot.messages.total, 2);
  assert.equal(snapshot.messages.truncated, false);
  const [user, assistant] = snapshot.messages.items;
  assert.equal(user!.role, 'user');
  assert.equal(user!.id, 'u1');
  assert.equal(user!.parentId, null);
  assert.equal(user!.text.text, 'I like tea');
  assert.equal(assistant!.role, 'assistant');
  assert.equal(assistant!.parentId, 'u1');
  assert.equal(assistant!.text.text, 'Noted, you like tea.');
  assert.equal(assistant!.siblingCount, 1);
  assert.equal(assistant!.chunking.kind, 'inline');
  assert.equal(assistant!.toolCalls.length, 1);
  const tool = assistant!.toolCalls[0]!;
  assert.equal(tool.name, 'set_context');
  assert.equal(tool.state, 'output-available');
  assert.equal(tool.callId, 'call-1797037576084');
  assert.deepEqual(JSON.parse(tool.input!.text), { label: 'memory', content: 'User likes tea.' });
  assert.match(tool.output!.text, /^Written to memory/);
  assert.deepEqual(snapshot.tree, { roots: 1, leaves: 1, branchPoints: 0, maxSiblings: 1 });
  assert.deepEqual(snapshot.sessions, { items: [{ sessionId: '', messages: 2 }], total: 1, truncated: false });

  assert.equal(snapshot.scheduledJobs.total, 1);
  const job = snapshot.scheduledJobs.items[0]!;
  assert.equal(job.id, 'declared:think:hourlyDigest');
  assert.equal(job.declaredName, 'hourlyDigest');
  assert.equal(job.group, 'think');
  assert.equal(job.scheduleKind, 'interval');
  assert.equal(job.schedule, 'every 1 hour');
  assert.equal(job.nextRunAt, new Date(1797041175239).toISOString());
  assert.equal(job.attempts, 0);
  assert.equal(job.running, false);

  assert.equal(snapshot.compactions.total, 0);
  assert.deepEqual(snapshot.taskRuns, { total: 0, byStatus: {}, byDefinition: {}, keysTruncated: false });
  assert.deepEqual(snapshot.submissions, { total: 0, legacyTable: null });
  assert.equal(snapshot.thinkConfig.total, 0);
});

test('readAgent caps message text and message count and says so', () => {
  const snapshot = readAgent(fixtureAgentFile(), { maxMessages: 1, maxTextChars: 5 });
  assert.equal(snapshot.messages.items.length, 1);
  assert.equal(snapshot.messages.truncated, true);
  const latest = snapshot.messages.items[0]!;
  assert.equal(latest.role, 'assistant');
  assert.equal(latest.text.text, 'Noted');
  assert.equal(latest.text.truncated, true);
  assert.equal(latest.text.length, 'Noted, you like tea.'.length);
  assert.equal(snapshot.contextBlocks.items[0]!.content.text, 'User ');
});

function scratchDb(setup: string): { dir: string; file: string } {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'think-db-'));
  const file = join(dir, 'agent.sqlite');
  const db = new DatabaseSync(file);
  db.exec(setup);
  db.close();
  return { dir, file };
}

test('readAgent reports absent tables instead of throwing', () => {
  const { dir, file } = scratchDb('CREATE TABLE unrelated (x INTEGER)');
  try {
    const snapshot = readAgent(file);
    assert.deepEqual(snapshot.missingTables, [...KNOWN_TABLES]);
    assert.equal(snapshot.messages.total, 0);
    assert.equal(snapshot.taskRuns, null);
    assert.equal(snapshot.submissions, null);
    assert.equal(snapshot.instanceName, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('readAgent reassembles chunked messages and counts branches', () => {
  const content = JSON.stringify({ id: 'a1', role: 'assistant', parts: [{ type: 'text', text: 'hello chunked world' }] });
  const { dir, file } = scratchDb(`
    CREATE TABLE cf_agents_session_messages (session_id TEXT, id TEXT, seq INTEGER, parent_id TEXT, type TEXT DEFAULT 'message',
      role TEXT, content TEXT, content_chunks INTEGER DEFAULT 0, token_estimate INTEGER DEFAULT 0, created_at INTEGER, content_hash TEXT);
    CREATE TABLE cf_agents_session_message_chunks (session_id TEXT, id TEXT, idx INTEGER, content TEXT);
    INSERT INTO cf_agents_session_messages (session_id, id, seq, parent_id, role, content, created_at)
      VALUES ('s', 'u1', 1, NULL, 'user', '{"parts":[{"type":"text","text":"hi"}]}', 1000);
    INSERT INTO cf_agents_session_messages (session_id, id, seq, parent_id, role, content, content_chunks, created_at)
      VALUES ('s', 'a1', 2, 'u1', 'assistant', '${content.slice(0, 20)}', 2, 2000);
    INSERT INTO cf_agents_session_message_chunks VALUES ('s', 'a1', 2, '${content.slice(40)}');
    INSERT INTO cf_agents_session_message_chunks VALUES ('s', 'a1', 1, '${content.slice(20, 40)}');
    INSERT INTO cf_agents_session_messages (session_id, id, seq, parent_id, role, content, created_at)
      VALUES ('s', 'a2', 3, 'u1', 'assistant', '{"parts":[{"type":"dynamic-tool","toolName":"lookup","state":"output-error","errorText":"boom"}]}', 3000);
  `);
  try {
    const snapshot = readAgent(file);
    const chunked = snapshot.messages.items.find((m) => m.id === 'a1')!;
    assert.deepEqual(chunked.chunking, { kind: 'reassembled', chunks: 2 });
    assert.equal(chunked.text.text, 'hello chunked world');
    assert.equal(chunked.parseError, null);
    assert.equal(chunked.siblingCount, 2);
    const branch = snapshot.messages.items.find((m) => m.id === 'a2')!;
    assert.equal(branch.toolCalls[0]!.name, 'lookup');
    assert.equal(branch.toolCalls[0]!.errorText!.text, 'boom');
    assert.equal(snapshot.messages.items.find((m) => m.id === 'u1')!.childCount, 2);
    assert.deepEqual(snapshot.tree, { roots: 1, leaves: 2, branchPoints: 1, maxSiblings: 2 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('readAgent reads a WAL database that has no -wal file without creating one', () => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'think-wal-'));
  const file = join(dir, 'agent.sqlite');
  try {
    copyFileSync(fixtureAgentFile(), file);
    const db = new DatabaseSync(file);
    db.exec('PRAGMA journal_mode = WAL');
    db.close();
    rmSync(`${file}-wal`, { force: true });
    rmSync(`${file}-shm`, { force: true });
    const snapshot = readAgent(file);
    assert.equal(snapshot.contextBlocks.items[0]!.content.text, 'User likes tea.');
    assert.equal(existsSync(`${file}-wal`), false);
    assert.equal(existsSync(`${file}-shm`), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function walWithLog(file: string): void {
  const script = `const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(${JSON.stringify(file)});
db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE cf_agents_context_blocks(label TEXT, content TEXT, updated_at INTEGER); INSERT INTO cf_agents_context_blocks VALUES ('memory', 'User likes tea.', 0);");
process.exit(0);`;
  const result = spawnSync(process.execPath, ['-e', script]);
  assert.equal(result.status, 0, String(result.stderr));
  assert.ok(existsSync(`${file}-wal`));
}

test('readAgent leaves a WAL database, its -wal and its -shm byte-for-byte untouched', () => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'think-shm-'));
  const file = join(dir, 'a.sqlite');
  const digest = (path: string) => (existsSync(path) ? readFileSync(path).toString('base64') : null);
  try {
    walWithLog(file);
    rmSync(`${file}-shm`, { force: true });
    const before = [digest(file), digest(`${file}-wal`)];
    assert.equal(readAgent(file).contextBlocks.items[0]?.content.text, 'User likes tea.');
    assert.equal(existsSync(`${file}-shm`), false, 'no -shm is created');
    writeFileSync(`${file}-shm`, Buffer.alloc(32768));
    const zeroed = digest(`${file}-shm`);
    assert.equal(readAgent(file).contextBlocks.items[0]?.content.text, 'User likes tea.');
    assert.equal(digest(`${file}-shm`), zeroed, 'a stale -shm is not rewritten');
    assert.deepEqual([digest(file), digest(`${file}-wal`)], before);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('readAgent keeps its output under the byte budget and reports truncation', () => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'think-budget-'));
  const file = join(dir, 'big.sqlite');
  try {
    const db = new DatabaseSync(file);
    db.exec(`CREATE TABLE cf_agents_session_messages (session_id TEXT, id TEXT, seq INTEGER, parent_id TEXT, type TEXT, role TEXT,
      content TEXT, content_chunks INTEGER, token_estimate INTEGER, created_at INTEGER, content_hash TEXT)`);
    const big = 'x'.repeat(3000);
    const parts = [{ type: 'text', text: big }, ...Array.from({ length: 20 }, (_, i) => ({ type: 'tool-t', toolCallId: `c${i}`, state: 'output-available', input: big, output: big }))];
    const insert = db.prepare('INSERT INTO cf_agents_session_messages VALUES (?, ?, ?, NULL, ?, ?, ?, 0, 1, ?, NULL)');
    for (let i = 0; i < 200; i++) insert.run('', `m${i}`, i, 'message', 'assistant', JSON.stringify({ parts }), 1_700_000_000_000 + i);
    db.close();
    const snapshot = readAgent(file, { maxMessages: 200 });
    const bytes = Buffer.byteLength(JSON.stringify(snapshot));
    assert.ok(bytes <= 4 * 1024 * 1024 + 4096, `output ${bytes} bytes`);
    assert.equal(snapshot.outputBudget.exhausted, true);
    assert.equal(snapshot.messages.truncated, true);
    assert.ok(snapshot.messages.items.length > 10 && snapshot.messages.items.length < 200);
    assert.equal(snapshot.messages.items.at(-1)?.id, 'm199', 'the newest messages are kept');
    const small = readAgent(file, { maxMessages: 2, maxOutputBytes: 1024 });
    assert.equal(small.messages.items.length, 0);
    assert.equal(small.outputBudget.exhausted, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('listAgents skips class directories and database files that link outside the state directory', () => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'think-links-'));
  try {
    const outside = join(dir, 'outside');
    cpSync(fixtureState, outside, { recursive: true });
    const state = join(dir, 'state', 'v3');
    mkdirSync(join(state, 'do', 'w-Real'), { recursive: true });
    symlinkSync(join(outside, 'do', 'think-proto-ProtoAgent'), join(state, 'do', 'evil-Agent'));
    const realFile = fixtureAgentFile();
    symlinkSync(realFile, join(state, 'do', 'w-Real', 'linked.sqlite'));
    assert.deepEqual(listAgents(state).agents, []);
    const linkedState = join(dir, 'linked-state');
    symlinkSync(outside, linkedState);
    assert.equal(listAgents(linkedState).total, 1, 'a state dir that is itself a link is resolved, then contained');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
