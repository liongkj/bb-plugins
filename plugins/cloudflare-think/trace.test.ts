import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { decodeAttributes, listTraceStores, readTurns } from './trace.js';

const here = fileURLToPath(new URL('.', import.meta.url));
const fixtureState = join(here, 'fixtures', 'wrangler-state', 'v3');

function traceStore(): string {
  const stores = listTraceStores(fixtureState);
  assert.equal(stores.length, 1);
  return stores[0]!;
}

test('decodeAttributes matches SQLite json() for every fixture span', () => {
  const db = new DatabaseSync(traceStore(), { readOnly: true });
  try {
    const rows = db.prepare('SELECT name, attributes, json(attributes) AS text FROM spans WHERE attributes IS NOT NULL').all() as {
      name: string;
      attributes: Uint8Array;
      text: string;
    }[];
    assert.ok(rows.length > 200);
    for (const row of rows) assert.deepEqual(decodeAttributes(row.attributes), JSON.parse(row.text), row.name);
    const tool = rows.find((row) => row.name === 'execute_tool set_context')!;
    assert.equal(decodeAttributes(tool.attributes)['gen_ai.tool.name'], 'set_context');
  } finally {
    db.close();
  }
});

test('decodeAttributes handles escapes, nesting, large ints and rejects garbage', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const source = { 'a"b': 'line\nbreak é', nested: { list: [1, -2.5, true, false, null] }, s: 'x'.repeat(300) };
    const text = JSON.stringify(source).replace(/}$/, ',"big":9007199254740993}');
    const { blob } = db.prepare('SELECT jsonb(?) AS blob').get(text) as { blob: Uint8Array };
    const decoded = decodeAttributes(blob);
    assert.equal(decoded['a"b'], 'line\nbreak é');
    assert.deepEqual(decoded.nested, { list: [1, -2.5, true, false, null] });
    assert.equal(decoded.big, '9007199254740993');
    assert.equal(decoded.s, 'x'.repeat(300));
    const { blob: json5 } = db.prepare("SELECT jsonb('{k: 0x1F, t: ''it\\''s''}') AS blob").get() as { blob: Uint8Array };
    assert.deepEqual(decodeAttributes(json5), { k: 31, t: "it's" });
  } finally {
    db.close();
  }
  assert.deepEqual(decodeAttributes(null), {});
  assert.deepEqual(decodeAttributes('{"x":1}'), { x: 1 });
  assert.throws(() => decodeAttributes(new Uint8Array([0xcc, 0x40, 0x17])), /overruns/);
  assert.throws(() => decodeAttributes(new Uint8Array([0x0d])), /reserved/);
});

test('readTurns groups the chat turn with its model calls, tool execution and persist step', () => {
  const result = readTurns(traceStore());
  assert.deepEqual(result.missingTables, []);
  assert.equal(result.totalTurns, 1);
  assert.equal(result.truncated, false);
  const turn = result.turns[0]!;
  assert.equal(turn.status, 'ok');
  assert.equal(turn.durationMs, 42);
  assert.equal(turn.agentName, 'ProtoAgent');
  assert.equal(turn.instanceName, 'p2');
  assert.equal(turn.requestId, 'req1');
  assert.equal(turn.trigger, 'ws-chat');
  assert.equal(turn.model, 'mock-model-id');
  assert.equal(turn.finishReason, 'stop');
  assert.deepEqual(turn.usage, { inputTokens: 20, outputTokens: 10, totalTokens: 30, cacheReadInputTokens: 0, reasoningOutputTokens: 0 });

  assert.deepEqual(
    turn.modelCalls.map((call) => [call.model, call.finishReason, call.totalTokens]),
    [
      ['mock-model-id', 'tool-calls', 15],
      ['mock-model-id', 'stop', 15],
    ],
  );
  assert.equal(turn.toolCalls.length, 1);
  assert.deepEqual(
    { ...turn.toolCalls[0]!, spanId: undefined, offsetMs: undefined },
    { spanId: undefined, offsetMs: undefined, name: 'set_context', callId: 'call-1797037576084', durationMs: 0, outcome: 'ok', error: null },
  );
  assert.deepEqual(
    turn.persistSteps.map((step) => step.name),
    ['persist_chat_result'],
  );
  assert.deepEqual(
    turn.timeline.map((entry) => entry.name),
    ['invoke_agent ProtoAgent', 'chat mock-model-id', 'execute_tool set_context', 'chat mock-model-id', 'persist_chat_result'],
  );
  assert.ok(turn.storageOps > 0);
  assert.equal(turn.decodeErrors, 0);
  assert.ok(turn.timeline.every((entry, i, all) => i === 0 || entry.offsetMs >= all[i - 1]!.offsetMs));
});

test('readTurns filters by instance and conversation id and caps turn count', () => {
  const file = traceStore();
  assert.equal(readTurns(file, { instanceName: 'p2' }).totalTurns, 1);
  assert.equal(readTurns(file, { instanceName: 'nope' }).totalTurns, 0);
  const doId = '77a6cd6757276f9d6d220a604ca37b50d91fad680eaa9ac2f527f1e11b4910f5';
  assert.equal(readTurns(file, { conversationId: doId }).totalTurns, 1);
  assert.equal(readTurns(file, { conversationId: 'other' }).totalTurns, 0);
  const capped = readTurns(file, { limit: 0 });
  assert.deepEqual([capped.turns.length, capped.totalTurns, capped.truncated], [0, 1, true]);
  const tight = readTurns(file, { maxSpansPerTurn: 3, maxTimeline: 2 });
  assert.equal(tight.turns[0]!.spanCount, 3);
  assert.equal(tight.turns[0]!.truncated.spans, true);
});

test('listTraceStores skips the miniflare metadata database', () => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'think-stores-'));
  try {
    const storeDir = join(dir, 'observability', 'miniflare-wobs-trace-store');
    mkdirSync(storeDir, { recursive: true });
    for (const name of ['metadata.sqlite', 'abc.sqlite', 'abc.sqlite-wal']) writeFileSync(join(storeDir, name), '');
    assert.deepEqual(listTraceStores(dir), [join(storeDir, 'abc.sqlite')]);
    assert.deepEqual(listTraceStores(join(dir, 'missing')), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('readTurns reports a store without spans instead of throwing', () => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'think-trace-'));
  const file = join(dir, 'store.sqlite');
  try {
    const db = new DatabaseSync(file);
    db.exec('CREATE TABLE other (x INTEGER)');
    db.close();
    assert.deepEqual(readTurns(file), { file, missingTables: ['spans', 'logs'], turns: [], totalTurns: 0, truncated: false, rootDecodeErrors: 0 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('readTurns caps model calls and persist steps per turn, and the cross-store read stays within budget', async () => {
  const { readTurnsAcrossStores } = await import('./host.js');
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'think-big-trace-'));
  try {
    const storeDir = join(dir, 'observability', 'miniflare-wobs-trace-store');
    mkdirSync(storeDir, { recursive: true });
    const file = join(storeDir, 'big.sqlite');
    const db = new DatabaseSync(file);
    db.exec(`CREATE TABLE spans (trace_id TEXT, span_id TEXT, parent_id TEXT, service TEXT, name TEXT, kind TEXT, start_ms INTEGER,
      duration_ms INTEGER, outcome TEXT, error TEXT, attributes BLOB)`);
    const insert = db.prepare('INSERT INTO spans VALUES (?, ?, ?, NULL, ?, NULL, ?, 5, ?, ?, ?)');
    const error = 'e'.repeat(200);
    db.exec('BEGIN');
    for (let t = 0; t < 200; t++) {
      insert.run(`t${t}`, `r${t}`, null, 'chat_turn', t * 1000, 'ok', null, '{}');
      for (let i = 0; i < 300; i++) {
        const name = i % 3 === 2 ? 'persist_chat_result' : 'chat @cf/some/model-name';
        insert.run(`t${t}`, `s${t}-${i}`, `r${t}`, name, t * 1000 + i, 'error', error, '{}');
      }
    }
    db.exec('COMMIT');
    db.close();
    const single = readTurns(file, { limit: 1 }).turns[0]!;
    assert.equal(single.modelCalls.length, 50);
    assert.equal(single.persistSteps.length, 30);
    assert.equal(single.truncated.modelCalls, true);
    assert.equal(single.truncated.persistSteps, true);
    const result = readTurnsAcrossStores(dir, undefined, 200, 1024 * 1024);
    const bytes = Buffer.byteLength(JSON.stringify(result));
    assert.ok(bytes <= 1024 * 1024 + 4096, `output ${bytes} bytes`);
    assert.equal(result.budgetExhausted, true);
    assert.equal(result.truncated, true);
    assert.equal(result.turns.at(-1)?.traceId, 't199', 'newest turns are kept');
    const full = readTurnsAcrossStores(dir, undefined, 200);
    assert.ok(Buffer.byteLength(JSON.stringify(full)) <= 8 * 1024 * 1024 - 64 * 1024);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
