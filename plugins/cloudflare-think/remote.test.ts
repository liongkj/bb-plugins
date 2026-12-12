import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CloudflareApiError, type FetchLike } from './cloudflare.js';
import { formatTurns } from './format.js';
import {
  asTurnsResultOutput,
  getMemory,
  classifyNamespace,
  listAccounts,
  listDeployedAgents,
  listMemories,
  listMemoryNamespaces,
  listMemoryProfiles,
  parseAgentFilter,
  probeCapabilities,
  queryThinkTurns,
  recallMemory,
  summarizeMemory,
  verifyToken,
} from './remote.js';
import { CloudflareClient } from './cloudflare.js';

const here = fileURLToPath(new URL('.', import.meta.url));
const TOKEN = 'cfut_SECRETsecretSECRETsecret0123456789abcdef';

function fixture(name: string): unknown {
  return JSON.parse(readFileSync(join(here, 'fixtures', 'cloudflare-api', name), 'utf8'));
}

type Reply = { status?: number; body?: unknown };
type Call = { method: string; url: URL; body: unknown };

/** Routes `METHOD /path` to a queue of replies; the last reply repeats. */
function mockFetch(routes: Record<string, Reply[]>): { fetch: FetchLike; calls: Call[] } {
  const calls: Call[] = [];
  const fetch: FetchLike = async (input, init) => {
    const url = new URL(input);
    const method = init.method ?? 'GET';
    calls.push({ method, url, body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined });
    const key = `${method} ${url.pathname.replace('/client/v4', '')}`;
    const queue = routes[key];
    if (!queue || queue.length === 0) throw new Error(`unexpected request ${key}`);
    const reply = queue.length > 1 ? queue.shift()! : queue[0]!;
    return new Response(JSON.stringify(reply.body), { status: reply.status ?? 200, headers: { 'content-type': 'application/json' } });
  };
  return { fetch, calls };
}

function client(fetch: FetchLike) {
  return new CloudflareClient({ token: TOKEN, fetch, sleep: async () => undefined });
}

const ACCOUNT = '023e105f4ecef8ad9ca31a8372d0c353';
const TRACE = '4bf92f3577b34da6a3ce929d0e0e4736';
const NOW = 1765530005000;
const tracesPath = `GET /accounts/${ACCOUNT}/workers/observability/agents/traces`;
const eventsPath = `${tracesPath}/${TRACE}/events`;

test('verifyToken uses the user endpoint and falls back to the account endpoint on 401', async () => {
  const user = mockFetch({ 'GET /user/tokens/verify': [{ body: fixture('token-verify-user.json') }] });
  const check = await verifyToken(client(user.fetch));
  assert.deepEqual([check.kind, check.status, check.active, check.expiresOn], ['user', 'active', true, '2027-01-01T00:00:00Z']);

  const legacyToken = 'a'.repeat(40);
  const fallback = mockFetch({
    'GET /user/tokens/verify': [{ status: 401, body: fixture('token-verify-401-code1000.json') }],
    [`GET /accounts/${ACCOUNT}/tokens/verify`]: [{ body: fixture('token-verify-account.json') }],
  });
  const viaAccount = await verifyToken(new CloudflareClient({ token: legacyToken, fetch: fallback.fetch }), { accountId: ACCOUNT });
  assert.equal(viaAccount.kind, 'account');
  assert.equal(fallback.calls.length, 2);
});

test('verifyToken requires an account id for cfat_ tokens and goes straight to the account endpoint', async () => {
  const { fetch, calls } = mockFetch({ [`GET /accounts/${ACCOUNT}/tokens/verify`]: [{ body: fixture('token-verify-account.json') }] });
  const accountClient = new CloudflareClient({ token: `cfat_${'b'.repeat(40)}`, fetch });
  await assert.rejects(verifyToken(accountClient), (error: unknown) => error instanceof CloudflareApiError && /--account/.test(error.hint ?? ''));
  assert.equal((await verifyToken(accountClient, { accountId: ACCOUNT })).kind, 'account');
  assert.equal(calls.length, 1);
});

test('listAccounts pages through every account', async () => {
  const { fetch } = mockFetch({ 'GET /accounts': [{ body: fixture('accounts-page1.json') }, { body: fixture('accounts-page2.json') }] });
  const { accounts, truncated } = await listAccounts(client(fetch));
  assert.deepEqual(accounts.map((a) => a.name), ['Acme Prod', 'Acme Staging', 'Acme Personal']);
  assert.equal(truncated, false);
});

test('probeCapabilities maps each probe to granted/denied/unavailable without throwing', async () => {
  const { fetch } = mockFetch({
    [tracesPath]: [{ body: fixture('agent-traces-list.json') }],
    [`GET /accounts/${ACCOUNT}/workers/durable_objects/namespaces`]: [{ status: 403, body: fixture('error-403-core.json') }],
    [`GET /accounts/${ACCOUNT}/agent-memory/namespaces`]: [{ status: 404, body: fixture('memory-404.json') }],
  });
  const probes = await probeCapabilities(client(fetch), { accountId: ACCOUNT });
  assert.deepEqual(probes.map((p) => [p.capability, p.state]), [['trace', 'granted'], ['deployed', 'denied'], ['memory', 'unavailable']]);
  assert.ok(!JSON.stringify(probes).includes(TOKEN));
});

test('queryThinkTurns maps agent trace spans into the local Turn shape', async () => {
  const { fetch, calls } = mockFetch({ [tracesPath]: [{ body: fixture('agent-traces-list.json') }], [eventsPath]: [{ body: fixture('agent-trace-events.json') }] });
  const result = await queryThinkTurns(client(fetch), { accountId: ACCOUNT, worker: 'think-app', agent: 'ChatAgent', sinceMs: 3_600_000, limit: 10, now: NOW });

  const list = calls[0]!.url.searchParams;
  assert.equal(list.get('service'), 'think-app');
  assert.equal(list.get('agent'), 'ChatAgent');
  assert.equal(list.get('from'), String(NOW - 3_600_000));
  assert.equal(list.get('to'), String(NOW));

  assert.equal(result.turns.length, 1);
  const turn = result.turns[0]!;
  assert.equal(turn.traceId, TRACE);
  assert.equal(turn.spanId, 'inv1');
  assert.equal(turn.startedAt, new Date(1765530000000).toISOString());
  assert.equal(turn.durationMs, 4200);
  assert.equal(turn.status, 'ok');
  assert.equal(turn.agentName, 'ChatAgent');
  assert.equal(turn.instanceName, 'alice');
  assert.equal(turn.sessionId, 'fe7803fc55b964e09d94666545aab688d360c6bda69ba349ced1e5f28d2fc2c8');
  assert.equal(turn.model, '@cf/moonshotai/kimi-k2.6');
  assert.equal(turn.provider, 'workers-ai');
  assert.equal(turn.finishReason, 'stop');
  assert.deepEqual(turn.usage, { inputTokens: 1800, outputTokens: 240, totalTokens: null, cacheReadInputTokens: null, reasoningOutputTokens: null });
  assert.deepEqual(turn.modelCalls.map((c) => [c.offsetMs, c.finishReason, c.inputTokens]), [[100, 'tool-calls', 800], [2000, 'stop', 1000]]);
  assert.deepEqual(turn.toolCalls.map((c) => [c.name, c.callId, c.offsetMs, c.durationMs]), [['set_context', 'call_1', 1500, 300]]);
  assert.deepEqual(turn.timeline.map((e) => [e.name, e.depth]), [
    ['chat @cf/moonshotai/kimi-k2.6', 1],
    ['execute_tool set_context', 1],
    ['tool_approval set_context', 2],
    ['chat @cf/moonshotai/kimi-k2.6', 1],
  ]);
  assert.equal(turn.spanCount, 4);
  assert.deepEqual(turn.persistSteps, []);
  assert.equal(turn.storageOps, 0);

  assert.ok(result.absent.some((a) => a.startsWith('chat_turn')));
  assert.ok(result.absent.some((a) => a.startsWith('persist_*')));
  assert.ok(result.absent.some((a) => a.startsWith('durable_object_storage_*')));
  assert.ok(!result.absent.some((a) => a.startsWith('instance names')));

  const text = formatTurns(asTurnsResultOutput(result));
  assert.match(text, /ChatAgent\/alice · ok · 4\.2s · @cf\/moonshotai\/kimi-k2\.6 · tokens 1800 in \/ 240 out/);
  assert.match(text, /tool set_context · 300ms · ok/);
});

test('queryThinkTurns filters by instance client-side and clamps the window to 7 days', async () => {
  const { fetch, calls } = mockFetch({ [tracesPath]: [{ body: fixture('agent-traces-list.json') }], [eventsPath]: [{ body: fixture('agent-trace-events.json') }] });
  const none = await queryThinkTurns(client(fetch), { accountId: ACCOUNT, agent: 'ChatAgent/bob', sinceMs: 30 * 86_400_000, limit: 5, now: NOW });
  assert.equal(none.turns.length, 0);
  assert.equal(calls[0]!.url.searchParams.get('from'), String(NOW - 7 * 86_400_000));
  const alice = await queryThinkTurns(client(fetch), { accountId: ACCOUNT, agent: 'ChatAgent/alice', sinceMs: 3_600_000, limit: 5, now: NOW });
  assert.equal(alice.turns.length, 1);
  assert.equal(alice.turns[0]!.instanceName, 'alice');
  assert.ok(!alice.notes.some((n) => /could only be matched/.test(n)));
  assert.deepEqual(parseAgentFilter('/alice'), { className: undefined, instance: 'alice' });
});

test('queryThinkTurns never builds an events path from a dot-segment trace id', async () => {
  const list = fixture('agent-traces-list.json') as { result: { traceId: string }[] };
  list.result[0]!.traceId = '..';
  const { fetch, calls } = mockFetch({ [tracesPath]: [{ body: list }] });
  const result = await queryThinkTurns(client(fetch), { accountId: ACCOUNT, sinceMs: 3_600_000, limit: 5, now: NOW });
  assert.equal(calls.length, 1);
  assert.equal(result.turns.length, 1);
  assert.ok(result.notes.some((n) => /not a valid trace id/.test(n)));
});

test('verifyToken tells a legacy unprefixed token rejected with code 1000 to pass --account', async () => {
  const { fetch } = mockFetch({ 'GET /user/tokens/verify': [{ status: 401, body: fixture('token-verify-401-code1000.json') }] });
  await assert.rejects(verifyToken(new CloudflareClient({ token: 'a'.repeat(40), fetch })), (error: unknown) =>
    error instanceof CloudflareApiError && error.kind === 'unauthorized' && /--account <account id>/.test(error.hint ?? ''));
});

test('queryThinkTurns falls back to the trace summary when spans are unavailable, and rethrows 403', async () => {
  const missing = mockFetch({ [tracesPath]: [{ body: fixture('agent-traces-list.json') }], [eventsPath]: [{ status: 404, body: fixture('memory-404.json') }] });
  const result = await queryThinkTurns(client(missing.fetch), { accountId: ACCOUNT, sinceMs: 3_600_000, limit: 5, now: NOW });
  const turn = result.turns[0]!;
  assert.equal(turn.spanId, '');
  assert.equal(turn.agentName, 'ChatAgent');
  assert.deepEqual(turn.usage, { inputTokens: 1800, outputTokens: 240, totalTokens: 2040, cacheReadInputTokens: null, reasoningOutputTokens: null });
  assert.equal(turn.truncated.spans, true);
  assert.match(result.notes[0] ?? '', /spans unavailable/);

  const denied = mockFetch({ [tracesPath]: [{ status: 403, body: fixture('observability-403.json') }] });
  await assert.rejects(
    queryThinkTurns(client(denied.fetch), { accountId: ACCOUNT, sinceMs: 3_600_000, limit: 5, now: NOW }),
    (error: unknown) => error instanceof CloudflareApiError && error.kind === 'forbidden' && /Workers Observability › Read/.test(error.hint ?? '')
      && /cloudflare\.config\.ts: `worker\.observability: \{ traces: \{ enabled: true \} \}`/.test(error.hint ?? ''),
  );
});

test('queryThinkTurns explains an empty window', async () => {
  const empty = { success: true, errors: [], messages: [], result: [], result_info: { count: 0, per_page: 20, from: 0, to: NOW, cursors: { after: null } } };
  const { fetch } = mockFetch({ [tracesPath]: [{ body: empty }] });
  const result = await queryThinkTurns(client(fetch), { accountId: ACCOUNT, sinceMs: 3_600_000, limit: 5, now: NOW });
  assert.equal(result.turns.length, 0);
  const notes = result.notes.join('\n');
  assert.match(notes, /cloudflare\.config\.ts: `worker\.observability: \{ traces: \{ enabled: true \} \}`, then `cf deploy`/);
  assert.match(notes, /observability\.agents\.enabled = true`.*UNVERIFIED under cf/);
});

test('Agent Memory requests use the cf 1.1.0 query and body keys', async () => {
  const profile = `/accounts/${ACCOUNT}/agent-memory/namespaces/support/profiles/user%2042`;
  const { fetch, calls } = mockFetch({
    [`GET ${profile}/memories`]: [{ body: fixture('memory-list.json') }],
    [`POST ${profile}/summary`]: [{ body: fixture('memory-summary.json') }],
    [`POST ${profile}/recall`]: [{ body: fixture('memory-recall.json') }],
  });
  const c = client(fetch);
  const list = await listMemories(c, { accountId: ACCOUNT, namespace: 'support', profile: 'user 42', sessionId: 's-1', type: 'fact' });
  assert.deepEqual(list.memories.map((m) => [m.id, m.type, m.sessionId]), [['01JZ7Q0X5V8M9K2R3T4W5Y6Z7B', 'fact', 's-1']]);
  const query = calls.at(-1)!.url.searchParams;
  assert.deepEqual([query.get('per_page'), query.get('session_id'), query.get('type')], ['100', 's-1', 'fact']);

  assert.match((await summarizeMemory(c, { accountId: ACCOUNT, namespace: 'support', profile: 'user 42' })).summary, /prefer tea/);
  assert.deepEqual(calls.at(-1)!.body, {});
  await summarizeMemory(c, { accountId: ACCOUNT, namespace: 'support', profile: 'user 42', sessionId: 's-1' });
  assert.deepEqual(calls.at(-1)!.body, { sessionId: 's-1' });

  await recallMemory(c, { accountId: ACCOUNT, namespace: 'support', profile: 'user 42', query: 'tea?', thinkingLevel: 'high', responseLength: 'short' });
  assert.deepEqual(calls.at(-1)!.body, { query: 'tea?', thinkingLevel: 'high', responseLength: 'short' });
});

test('listDeployedAgents keeps SQLite namespaces whose class looks like an agent, with object samples', async () => {
  const { fetch, calls } = mockFetch({
    [`GET /accounts/${ACCOUNT}/workers/durable_objects/namespaces`]: [{ body: fixture('do-namespaces.json') }],
    [`GET /accounts/${ACCOUNT}/workers/durable_objects/namespaces/5fd1cafff895419c8bcc647fc64ab8f0/objects`]: [{ body: fixture('do-objects.json') }],
    [`GET /accounts/${ACCOUNT}/workers/durable_objects/namespaces/7cc3ecfff895419c8bcc647fc64ab8f2/objects`]: [{ status: 403, body: fixture('error-403-core.json') }],
  });
  const result = await listDeployedAgents(client(fetch), { accountId: ACCOUNT, objects: true, maxObjects: 5 });
  assert.equal(result.totalNamespaces, 3);
  assert.deepEqual(result.namespaces.map((ns) => [ns.script, ns.className]), [['think-app', 'ChatAgent'], ['support', 'SupportThink']]);
  const chat = result.namespaces[0]!;
  assert.deepEqual(chat.objects && [chat.objects.listed, chat.objects.withStoredData, chat.objects.truncated], [2, 1, true]);
  assert.match(result.namespaces[1]!.objectsError ?? '', /HTTP 403/);
  assert.equal(calls.find((c) => c.url.pathname.endsWith('/objects'))!.url.searchParams.get('limit'), '10');
  assert.equal(classifyNamespace({ class: 'ChatAgent', use_sqlite: false }).looksLikeAgent, false);

  const all = await listDeployedAgents(client(mockFetch({ [`GET /accounts/${ACCOUNT}/workers/durable_objects/namespaces`]: [{ body: fixture('do-namespaces.json') }] }).fetch), { accountId: ACCOUNT, all: true, worker: 'think-app' });
  assert.deepEqual(all.namespaces.map((ns) => [ns.className, ns.looksLikeAgent]), [['ChatAgent', true], ['RateLimiter', false]]);
});

test('Agent Memory reads parse fixtures; 403/404 carry the private-beta hint', async () => {
  const base = `/accounts/${ACCOUNT}/agent-memory/namespaces`;
  const { fetch, calls } = mockFetch({
    [`GET ${base}`]: [{ body: fixture('memory-namespaces.json') }],
    [`POST ${base}/support/profiles/user%2042/recall`]: [{ body: fixture('memory-recall.json') }],
    [`GET ${base}/missing/profiles`]: [{ status: 404, body: fixture('memory-404.json') }],
  });
  const c = client(fetch);
  const namespaces = await listMemoryNamespaces(c, { accountId: ACCOUNT });
  assert.deepEqual(namespaces.namespaces.map((ns) => [ns.name, ns.createdAt]), [['support', '2026-06-01T10:00:00Z']]);

  const recall = await recallMemory(c, { accountId: ACCOUNT, namespace: 'support', profile: 'user 42', query: 'drink preference?' });
  assert.equal(recall.answer, 'The user prefers tea over coffee.');
  assert.equal(recall.candidates[0]!.score, 0.92);
  assert.deepEqual(calls.at(-1)!.body, { query: 'drink preference?' });

  await assert.rejects(listMemoryProfiles(c, { accountId: ACCOUNT, namespace: 'missing' }), (error: unknown) =>
    error instanceof CloudflareApiError && error.kind === 'not_found' && /private beta/.test(error.hint ?? '') && error.codes[0] === 10004);
  await assert.rejects(recallMemory(c, { accountId: ACCOUNT, namespace: 'support', profile: 'p', query: 'x'.repeat(1025) }), /1-1024 bytes/);
  await assert.rejects(listMemoryProfiles(c, { accountId: ACCOUNT, namespace: '../x' }), /without "\/"/);
  const requestsBefore = calls.length;
  for (const [namespace, profile] of [['..', '..'], ['.', '..'], ['support', '.']] as const) {
    await assert.rejects(recallMemory(c, { accountId: ACCOUNT, namespace, profile, query: 'q' }), /"\." or "\.\."/);
  }
  await assert.rejects(getMemory(c, { accountId: ACCOUNT, namespace: 'ns', profile: 'p', memoryId: '..' }), /"\." or "\.\."/);
  assert.equal(calls.length, requestsBefore);
  await assert.rejects(listMemoryNamespaces(c, { accountId: 'not-an-account' }), /32 hex/);
});
