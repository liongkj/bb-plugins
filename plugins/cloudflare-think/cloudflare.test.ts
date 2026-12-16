import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { PluginCliError } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { CloudflareApiError, CloudflareClient, collectCursor, collectPages, parseRetryAfter, redact, toPluginCliError, type FetchLike } from './cloudflare.js';

const here = fileURLToPath(new URL('.', import.meta.url));
const TOKEN = 'cfut_SECRETsecretSECRETsecret0123456789abcdef';

function fixture(name: string): unknown {
  return JSON.parse(readFileSync(join(here, 'fixtures', 'cloudflare-api', name), 'utf8'));
}

type Reply = { status?: number; body?: unknown; headers?: Record<string, string>; raw?: string } | Error | ((init: RequestInit) => Promise<Response>);
type Call = { method: string; url: URL; headers: Headers; body: unknown };

/** Routes `METHOD /path` (no query) to a queue of replies; the last reply repeats. */
function mockFetch(routes: Record<string, Reply[]>): { fetch: FetchLike; calls: Call[] } {
  const calls: Call[] = [];
  const fetch: FetchLike = async (input, init) => {
    const url = new URL(input);
    const method = init.method ?? 'GET';
    calls.push({ method, url, headers: new Headers(init.headers), body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined });
    const key = `${method} ${url.pathname.replace('/client/v4', '')}`;
    const queue = routes[key];
    if (!queue || queue.length === 0) throw new Error(`unexpected request ${key}`);
    const reply = queue.length > 1 ? queue.shift()! : queue[0]!;
    if (reply instanceof Error) throw reply;
    if (typeof reply === 'function') return reply(init);
    return new Response(reply.raw ?? JSON.stringify(reply.body), { status: reply.status ?? 200, headers: { 'content-type': 'application/json', ...reply.headers } });
  };
  return { fetch, calls };
}

function client(fetch: FetchLike, extra: Partial<ConstructorParameters<typeof CloudflareClient>[0]> = {}) {
  const sleeps: number[] = [];
  const c = new CloudflareClient({
    token: TOKEN,
    fetch,
    sleep: async (ms, signal) => {
      if (signal?.aborted) throw signal.reason;
      sleeps.push(ms);
    },
    ...extra,
  });
  return Object.assign(c, { sleeps });
}

async function rejection(promise: Promise<unknown>): Promise<CloudflareApiError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof CloudflareApiError, `expected CloudflareApiError, got ${String(error)}`);
    return error;
  }
  assert.fail('expected a rejection');
}

function assertNoToken(error: CloudflareApiError) {
  const surface = [error.message, error.hint ?? '', JSON.stringify(error), JSON.stringify(error.errors), String(error.stack)].join('\n');
  assert.ok(!surface.includes(TOKEN), `token leaked: ${surface}`);
  assert.ok(!surface.includes('SECRETsecret'), `token fragment leaked: ${surface}`);
}

const verifySchema = z.object({ id: z.string(), status: z.string() });

test('sends the bearer token, parses the envelope and validates result with zod', async () => {
  const { fetch, calls } = mockFetch({ 'GET /user/tokens/verify': [{ body: fixture('token-verify-user.json') }] });
  const response = await client(fetch).request('/user/tokens/verify', { schema: verifySchema });
  assert.equal(response.result.status, 'active');
  assert.equal(calls[0]!.headers.get('authorization'), `Bearer ${TOKEN}`);
  assert.equal(calls[0]!.url.origin + calls[0]!.url.pathname, 'https://api.cloudflare.com/client/v4/user/tokens/verify');
});

test('success:false in a 200 envelope is an error carrying the Cloudflare codes', async () => {
  const body = { success: false, errors: [{ code: 7003, message: 'Could not route to /x' }], messages: [], result: null };
  const { fetch } = mockFetch({ 'GET /x': [{ status: 200, body }] });
  const error = await rejection(client(fetch).request('/x', { schema: z.unknown() }));
  assert.equal(error.kind, 'api');
  assert.deepEqual(error.codes, [7003]);
  assert.match(error.message, /Could not route to \/x \(code 7003\)/);
});

test('observability error bodies (no code, no result) still parse', async () => {
  const { fetch } = mockFetch({ 'GET /accounts/a/workers/observability/agents/traces': [{ status: 403, body: fixture('observability-403.json') }] });
  const error = await rejection(client(fetch).request('/accounts/a/workers/observability/agents/traces', { schema: z.unknown(), permission: 'Workers Observability Read' }));
  assert.equal(error.kind, 'forbidden');
  assert.equal(error.status, 403);
  assert.deepEqual(error.codes, []);
  assert.match(error.message, /HTTP 403: Forbidden/);
  assert.match(error.hint ?? '', /grant one of: Workers Observability Read/);
});

test('401 hints at an invalid or wrong-type token; code 1000 is called out', async () => {
  const { fetch } = mockFetch({ 'GET /user/tokens/verify': [{ status: 401, body: fixture('token-verify-401-code1000.json') }] });
  const error = await rejection(client(fetch).request('/user/tokens/verify', { schema: verifySchema }));
  assert.equal(error.kind, 'unauthorized');
  assert.deepEqual(error.codes, [1000]);
  assert.match(error.hint ?? '', /wrong token type/);
  assert.match(error.hint ?? '', /dash\.cloudflare\.com\/profile\/api-tokens/);
});

test('403 names the missing permission and maps to a PluginCliError', async () => {
  const { fetch } = mockFetch({ 'GET /accounts/x/workers/durable_objects/namespaces': [{ status: 403, body: fixture('error-403-core.json') }] });
  const error = await rejection(client(fetch).request('/accounts/x/workers/durable_objects/namespaces', { schema: z.unknown(), permission: 'Workers Scripts Read' }));
  assert.deepEqual(error.codes, [10000]);
  assert.match(error.hint ?? '', /Workers Scripts Read/);
  const cli = toPluginCliError(error);
  assert.ok(cli instanceof PluginCliError);
  assert.equal(cli.code, 'cloudflare_forbidden');
  assert.equal(cli.hint, error.hint);
  const other = new Error('x');
  assert.equal(toPluginCliError(other), other);
});

test('429 is retried honoring Retry-After, then succeeds', async () => {
  const { fetch, calls } = mockFetch({
    'GET /accounts': [
      { status: 429, body: fixture('observability-429.json'), headers: { 'retry-after': '2' } },
      { status: 200, body: fixture('accounts-page2.json') },
    ],
  });
  const c = client(fetch);
  const response = await c.request('/accounts', { schema: z.array(z.unknown()) });
  assert.equal(response.result.length, 1);
  assert.equal(calls.length, 2);
  assert.deepEqual(c.sleeps, [2000]);
});

test('429 with a long Retry-After is not waited out and reports the wait', async () => {
  const { fetch, calls } = mockFetch({ 'GET /accounts': [{ status: 429, body: fixture('observability-429.json'), headers: { 'retry-after': '300' } }] });
  const c = client(fetch);
  const error = await rejection(c.request('/accounts', { schema: z.unknown() }));
  assert.equal(calls.length, 1);
  assert.equal(error.kind, 'rate_limited');
  assert.equal(error.retryAfterMs, 300_000);
  assert.match(error.message, /retry after 300s/);
  assert.match(error.hint ?? '', /rate limit/);
});

test('5xx retries are bounded; non-idempotent POSTs are not retried on 5xx', async () => {
  const fail = { status: 503, body: { success: false, errors: [{ code: 10013, message: 'service unavailable' }], messages: [], result: null } };
  const get = mockFetch({ 'GET /a': [fail] });
  const c = client(get.fetch, { maxRetries: 2 });
  const error = await rejection(c.request('/a', { schema: z.unknown() }));
  assert.equal(error.kind, 'server');
  assert.equal(get.calls.length, 3);
  assert.deepEqual(c.sleeps, [500, 1000]);

  const post = mockFetch({ 'POST /b': [fail] });
  await rejection(client(post.fetch).request('/b', { method: 'POST', body: {}, schema: z.unknown(), idempotent: false }));
  assert.equal(post.calls.length, 1);
});

test('an aborted signal cancels before and during the request', async () => {
  const before = mockFetch({ 'GET /a': [{ body: { success: true, errors: [], messages: [], result: 1 } }] });
  const controller = new AbortController();
  controller.abort();
  const early = await rejection(client(before.fetch).request('/a', { schema: z.number(), signal: controller.signal }));
  assert.equal(early.kind, 'aborted');
  assert.equal(before.calls.length, 0);

  const during = new AbortController();
  const hanging = mockFetch({
    'GET /a': [(init) => new Promise<Response>((_, reject) => {
      init.signal!.addEventListener('abort', () => reject(init.signal!.reason));
      setTimeout(() => during.abort(), 5);
    })],
  });
  const late = await rejection(client(hanging.fetch).request('/a', { schema: z.number(), signal: during.signal }));
  assert.equal(late.kind, 'aborted');
  assert.equal(hanging.calls.length, 1, 'an abort is not retried');
});

test('abort during a retry wait stops retrying', async () => {
  const controller = new AbortController();
  const { fetch, calls } = mockFetch({ 'GET /a': [{ status: 429, body: fixture('observability-429.json'), headers: { 'retry-after': '1' } }] });
  const c = new CloudflareClient({
    token: TOKEN,
    fetch,
    sleep: async () => {
      controller.abort();
      throw new Error('aborted');
    },
  });
  const error = await rejection(c.request('/a', { schema: z.unknown(), signal: controller.signal }));
  assert.equal(error.kind, 'aborted');
  assert.equal(calls.length, 1);
});

test('per-attempt timeout becomes a timeout error after bounded retries', async () => {
  const { fetch, calls } = mockFetch({
    'GET /slow': [(init) => new Promise<Response>((_, reject) => init.signal!.addEventListener('abort', () => reject(init.signal!.reason)))],
  });
  const error = await rejection(client(fetch, { timeoutMs: 10, maxRetries: 1 }).request('/slow', { schema: z.unknown() }));
  assert.equal(error.kind, 'timeout');
  assert.equal(calls.length, 2);
});

test('the token never appears in thrown messages, even when Cloudflare or the network echoes it', async () => {
  const echo = { success: false, errors: [{ code: 6003, message: `Invalid request headers: Authorization: Bearer ${TOKEN}` }], messages: [], result: null };
  const cases: Record<string, Reply[]> = {
    'GET /echo': [{ status: 400, body: echo }],
    'GET /html': [{ status: 502, raw: `<html>bad gateway for ${TOKEN}</html>` }],
    'GET /net': [new TypeError(`fetch failed: header value "Bearer ${TOKEN}" invalid`)],
    'GET /shape': [{ body: { success: true, errors: [], messages: [], result: { [TOKEN]: 1 } } }],
  };
  const { fetch } = mockFetch(cases);
  const c = client(fetch, { maxRetries: 0 });
  for (const path of ['/echo', '/html', '/net']) assertNoToken(await rejection(c.request(path, { schema: z.unknown() })));
  assertNoToken(await rejection(c.request('/shape', { schema: z.object({ id: z.string() }) })));
  assert.ok(!JSON.stringify(c).includes(TOKEN));
});

test('a malformed token is rejected before any request without echoing it', async () => {
  const bad = `cfut_${'x'.repeat(30)}\nInjected: 1`;
  let error: unknown;
  try {
    new CloudflareClient({ token: bad, fetch: async () => assert.fail('no request expected') });
  } catch (caught) {
    error = caught;
  }
  assert.ok(error instanceof CloudflareApiError);
  assert.equal(error.kind, 'invalid_token');
  assert.ok(!error.message.includes('xxxxxxxx'));
});

test('a non-envelope body and a result that fails the schema are invalid_response', async () => {
  const { fetch } = mockFetch({ 'GET /a': [{ raw: 'not json' }], 'GET /b': [{ body: { success: true, errors: [], messages: [], result: { id: 5 } } }] });
  const c = client(fetch);
  assert.equal((await rejection(c.request('/a', { schema: z.unknown() }))).kind, 'invalid_response');
  const shape = await rejection(c.request('/b', { schema: z.object({ id: z.string() }) }));
  assert.equal(shape.kind, 'invalid_response');
  assert.match(shape.message, /id:/);
});

test('page pagination follows total_count and stops at maxItems', async () => {
  const { fetch, calls } = mockFetch({ 'GET /accounts': [{ body: fixture('accounts-page1.json') }, { body: fixture('accounts-page2.json') }] });
  const all = await collectPages(client(fetch), '/accounts', { schema: z.array(z.object({ id: z.string() })), perPage: 2, maxItems: 10 });
  assert.equal(all.items.length, 3);
  assert.equal(all.truncated, false);
  assert.equal(all.total, 3);
  assert.deepEqual(calls.map((c) => c.url.searchParams.get('page')), ['1', '2']);

  const capped = mockFetch({ 'GET /accounts': [{ body: fixture('accounts-page1.json') }] });
  const some = await collectPages(client(capped.fetch), '/accounts', { schema: z.array(z.object({ id: z.string() })), perPage: 2, maxItems: 2 });
  assert.equal(some.items.length, 2);
  assert.equal(some.truncated, true);
  assert.equal(capped.calls.length, 1);
});

test('cursor pagination passes the cursor back and stops on null', async () => {
  const page = (ids: string[], after: string | null) => ({ body: { success: true, errors: [], messages: [], result: ids.map((id) => ({ id })), result_info: { cursors: { after } } } });
  const { fetch, calls } = mockFetch({ 'GET /t': [page(['a', 'b'], 'c1'), page(['c'], null)] });
  const next = (info: unknown) => (info as { cursors?: { after: string | null } }).cursors?.after ?? null;
  const result = await collectCursor(client(fetch), '/t', { schema: z.array(z.object({ id: z.string() })), maxItems: 10, nextCursor: next });
  assert.deepEqual(result.items.map((i) => i.id), ['a', 'b', 'c']);
  assert.equal(result.truncated, false);
  assert.deepEqual(calls.map((c) => c.url.searchParams.get('cursor')), [null, 'c1']);
});

test('parseRetryAfter handles seconds, HTTP dates and junk', () => {
  assert.equal(parseRetryAfter('3'), 3000);
  assert.equal(parseRetryAfter(new Date(10_000).toUTCString(), 4_000), 6000);
  assert.equal(parseRetryAfter('soon'), null);
  assert.equal(parseRetryAfter(null), null);
});

test('redact scrubs exact tokens, prefixed tokens and bearer values', () => {
  assert.equal(redact(`a ${TOKEN} b`, TOKEN), 'a [redacted] b');
  assert.equal(redact('x cfat_abcdefghijklmnop y', undefined), 'x [redacted] y');
  assert.equal(redact('Authorization: Bearer abc.def', undefined), 'Authorization: Bearer [redacted]');
});
