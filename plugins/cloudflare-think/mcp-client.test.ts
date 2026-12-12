import assert from 'node:assert/strict';
import { z } from 'zod';
import test from 'node:test';
import { CloudflareApiError, CloudflareClient, type FetchLike } from './cloudflare.js';
import { bearerChallenge, MCP_PROTOCOL_VERSION, McpClient, sseData, type McpAuth } from './mcp-client.js';
import { executeCode, McpExecuteTransport, parseExecuteText } from './mcp-transport.js';

const TOKEN = 'mcp-access-SECRETsecret-1';
const NEXT = 'mcp-access-SECRETsecret-2';

function auth(log: string[] = []): McpAuth {
  let current = TOKEN;
  return {
    accessToken: async () => current,
    afterUnauthorized: async (stale) => {
      log.push(`refresh after ${stale === TOKEN ? 'first' : 'other'}`);
      current = NEXT;
      return current;
    },
    secrets: () => [TOKEN, NEXT],
  };
}

type Handler = (message: { id?: number; method: string; params?: { name?: string; arguments?: Record<string, unknown> } }, headers: Headers) => Response;

function server(handler: Handler) {
  const seen: { method: string; headers: Headers; body: Record<string, unknown> }[] = [];
  const fetch: FetchLike = async (_input, init) => {
    const body = JSON.parse(String(init.body));
    const headers = new Headers(init.headers);
    seen.push({ method: body.method, headers, body });
    return handler(body, headers);
  };
  return { fetch, seen };
}

const json = (body: unknown, init: ResponseInit = {}) => new Response(JSON.stringify(body), { status: 200, ...init, headers: { 'content-type': 'application/json', ...init.headers } });
const sse = (body: unknown) => new Response(`event: message\r\ndata: ${JSON.stringify(body)}\r\n\r\n`, { headers: { 'content-type': 'text/event-stream' } });

const initialize = (message: { id?: number }) => json({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {} } });

test('sseData joins multi-line data and skips comments; bearerChallenge parses parameters', () => {
  assert.deepEqual(sseData(': ping\n\nevent: message\ndata: {"a":\ndata: 1}\n\ndata:2\n\n'), ['{"a":\n1}', '2']);
  assert.deepEqual(bearerChallenge('Bearer error="insufficient_scope", scope="workers-scripts.read", error_description="needs scope"'), {
    error: 'insufficient_scope', scope: 'workers-scripts.read', error_description: 'needs scope',
  });
  assert.deepEqual(bearerChallenge(null), {});
});

test('initialize, notifications/initialized, then tools/call; SSE replies, session id and protocol header kept', async () => {
  const { fetch, seen } = server((message) => {
    if (message.method === 'initialize') {
      return new Response(`data: ${JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: MCP_PROTOCOL_VERSION } })}\n\n`, {
        headers: { 'content-type': 'text/event-stream', 'mcp-session-id': 'sess-1' },
      });
    }
    if (message.method === 'notifications/initialized') return new Response(null, { status: 202 });
    // A notification before the reply, as streaming servers may send.
    return new Response(
      `data: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: {} })}\n\n`
      + `data: ${JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: 'hello' }] } })}\n\n`,
      { headers: { 'content-type': 'text/event-stream' } },
    );
  });
  const client = new McpClient({ url: 'https://mcp.cloudflare.com/mcp', auth: auth(), fetch });
  const first = await client.callTool('whoami', {});
  const second = await client.callTool('whoami', {});
  assert.deepEqual(first, { isError: false, text: 'hello', structured: undefined });
  assert.equal(second.text, 'hello');
  assert.deepEqual(seen.map((s) => s.method), ['initialize', 'notifications/initialized', 'tools/call', 'tools/call'], 'initialized once');
  assert.equal(seen[0]!.headers.get('mcp-session-id'), null);
  assert.equal(seen[2]!.headers.get('mcp-session-id'), 'sess-1');
  assert.equal(seen[2]!.headers.get('mcp-protocol-version'), MCP_PROTOCOL_VERSION);
  assert.match(seen[2]!.headers.get('accept') ?? '', /application\/json.*text\/event-stream/);
  assert.equal(seen[2]!.headers.get('authorization'), `Bearer ${TOKEN}`);
});

test('a 401 refreshes once and retries with the new token; a second 401 says to log in again', async () => {
  const log: string[] = [];
  const { fetch, seen } = server((message, headers) => {
    if (headers.get('authorization') !== `Bearer ${NEXT}`) return json({ error: 'invalid_token' }, { status: 401, headers: { 'www-authenticate': 'Bearer error="invalid_token"' } });
    if (message.method === 'initialize') return initialize(message);
    if (message.method === 'notifications/initialized') return new Response(null, { status: 202 });
    return sse({ jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: 'ok' }] } });
  });
  const client = new McpClient({ url: 'https://mcp.cloudflare.com/mcp', auth: auth(log), fetch });
  assert.equal((await client.callTool('whoami', {})).text, 'ok');
  assert.deepEqual(log, ['refresh after first']);
  assert.equal(seen.filter((s) => s.headers.get('authorization') === `Bearer ${TOKEN}`).length, 1);

  const dead = server(() => json({ error: 'invalid_token' }, { status: 401 }));
  const deadClient = new McpClient({ url: 'https://mcp.cloudflare.com/mcp', auth: auth(), fetch: dead.fetch });
  await assert.rejects(deadClient.callTool('whoami', {}), (e: CloudflareApiError) => {
    assert.equal(e.kind, 'unauthorized');
    assert.match(e.hint ?? '', /bb think login/);
    return true;
  });
  assert.equal(dead.seen.length, 2, 'one retry only');
});

test('403 insufficient_scope names the missing scope; secrets in error bodies are redacted', async () => {
  const { fetch } = server(() => json({ error: 'insufficient_scope' }, {
    status: 403,
    headers: { 'www-authenticate': 'Bearer error="insufficient_scope", scope="agent-memory.write"' },
  }));
  const client = new McpClient({ url: 'https://mcp.cloudflare.com/mcp', auth: auth(), fetch });
  await assert.rejects(client.callTool('execute', {}), (e: CloudflareApiError) => {
    assert.equal(e.kind, 'forbidden');
    assert.match(e.hint ?? '', /lacks the scope agent-memory\.write/);
    assert.match(e.hint ?? '', /--scopes 'workers-observability\.read workers-scripts\.read agent-memory\.write'/);
    return true;
  });
  const leaky = server(() => new Response(`upstream said ${TOKEN}`, { status: 500 }));
  const leakyClient = new McpClient({ url: 'https://mcp.cloudflare.com/mcp', auth: auth(), fetch: leaky.fetch });
  await assert.rejects(leakyClient.callTool('whoami', {}), (e: Error) => !e.message.includes('SECRETsecret'));
});

test('executeCode embeds every input as a JSON literal; parseExecuteText accepts double-encoded text', () => {
  const code = executeCode({ method: 'POST', path: '/accounts/a/agent-memory/namespaces/n/profiles/p/recall', query: {}, body: { query: '"); process.exit(1); (" ' } });
  assert.match(code, /^async \(\) => \{/);
  assert.match(code, /await cloudflare\.request\(request\)/);
  const literal = /const request = (.*);\n/.exec(code)![1]!;
  assert.ok(!literal.includes(' '));
  assert.deepEqual(JSON.parse(literal), { method: 'POST', path: '/accounts/a/agent-memory/namespaces/n/profiles/p/recall', body: { query: '"); process.exit(1); (" ' } });
  const value = { ok: true, status: 200, body: { success: true } };
  assert.deepEqual(parseExecuteText(JSON.stringify(value)), value);
  assert.deepEqual(parseExecuteText(JSON.stringify(JSON.stringify(value))), value);
  assert.equal(parseExecuteText('Error: boom'), null);
});

test('CloudflareClient over the execute transport: call shape, envelope, missing scope and errors', async () => {
  const calls: Record<string, unknown>[] = [];
  let next: unknown = { ok: true, status: 200, body: { success: true, errors: [], messages: [], result: [{ id: '023e105f4ecef8ad9ca31a8372d0c353', name: 'Acme' }] } };
  const { fetch } = server((message) => {
    if (message.method === 'initialize') return initialize(message);
    if (message.method === 'notifications/initialized') return new Response(null, { status: 202 });
    calls.push(message.params!.arguments!);
    return json({ jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: JSON.stringify(next) }] } });
  });
  const mcp = new McpClient({ url: 'https://mcp.cloudflare.com/mcp', auth: auth(), fetch });
  const client = new CloudflareClient({ transport: new McpExecuteTransport({ client: mcp, secrets: () => [TOKEN] }), sleep: async () => undefined });
  assert.equal(client.auth, 'login');
  const page = await client.request('/accounts', { query: { per_page: '50' }, schema: z.array(z.object({ id: z.string() })) });
  assert.equal(page.result[0]!.id, '023e105f4ecef8ad9ca31a8372d0c353');
  assert.equal(calls.length, 1);
  assert.deepEqual(Object.keys(calls[0]!).sort(), ['code', 'truncate']);
  assert.equal(calls[0]!.truncate, false);
  assert.deepEqual(JSON.parse(/const request = (.*);\n/.exec(String(calls[0]!.code))![1]!), { method: 'GET', path: '/accounts', query: { per_page: '50' } });

  next = { ok: false, status: 403, message: 'Cloudflare API error: 403 Authentication error', missingScope: 'workers-observability.read' };
  await assert.rejects(client.request('/accounts/x/workers/observability/agents/traces', { schema: z.unknown() }), (e: CloudflareApiError) => {
    assert.equal(e.kind, 'forbidden');
    assert.match(e.message + (e.hint ?? '') + JSON.stringify(e.errors), /workers-observability\.read/);
    assert.match(e.hint ?? '', /bb think login/);
    return true;
  });
  next = { ok: false, status: 401, message: `token ${TOKEN} rejected`, missingScope: null };
  await assert.rejects(client.request('/accounts', { schema: z.unknown() }), (e: CloudflareApiError) => {
    assert.equal(e.kind, 'unauthorized');
    assert.match(e.hint ?? '', /bb think login/);
    assert.ok(!JSON.stringify(e).includes('SECRETsecret') && !e.message.includes('SECRETsecret'));
    return true;
  });
});
