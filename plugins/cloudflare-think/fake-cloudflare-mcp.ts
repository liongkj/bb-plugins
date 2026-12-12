import { createHash } from 'node:crypto';
import type { FetchLike } from './cloudflare.js';

/**
 * Test double for mcp.cloudflare.com: DCR, the token endpoint (code exchange with PKCE, refresh with rotation,
 * RFC 7009 revocation) and the MCP endpoint (initialize, notifications/initialized, tools/call for `whoami` and
 * `execute`). Modelled on github.com/cloudflare/mcp and workers-oauth-provider; used by the tests only.
 */

export type ExecuteRequest = { method: string; path: string; query?: Record<string, string>; body?: unknown };
/** What the fake `cloudflare.request()` does for one request: return an envelope or throw like the real one. */
export type ExecuteOutcome = { envelope: unknown } | { error: { message: string; apiStatus?: number; missingScope?: string } };

export const SECRET_MARK = 'SECRETsecret';

type Issued = { access: string; refresh: string; clientId: string; scope: string; revoked: boolean; expired: boolean };

export type FakeOptions = {
  execute?: (request: ExecuteRequest) => ExecuteOutcome | undefined;
  sse?: boolean;
  sessionId?: string;
  whoami?: string;
  /** The scope string the token endpoint reports (the consent page may narrow it). */
  grantedScope?: (requested: string) => string;
};

export function fakeCloudflareMcp(options: FakeOptions = {}) {
  const log: { endpoint: string; form?: Record<string, string>; json?: unknown; auth?: string | null; rpc?: string; tool?: string; code?: string; args?: unknown; headers?: Record<string, string> }[] = [];
  const clients: { clientId: string; redirectUris: string[]; authMethod: string }[] = [];
  const codes = new Map<string, { clientId: string; redirectUri: string; challenge: string; method: string; scope: string; used: boolean }>();
  const issued: Issued[] = [];
  let counter = 0;
  const reply = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

  function issue(clientId: string, scope: string): Issued {
    counter++;
    const grant = { access: `at${counter}-${SECRET_MARK}-access`, refresh: `rt${counter}-${SECRET_MARK}-refresh`, clientId, scope, revoked: false, expired: false };
    issued.push(grant);
    return grant;
  }

  function tokenReply(grant: Issued) {
    return reply(200, { access_token: grant.access, token_type: 'bearer', expires_in: 3600, refresh_token: grant.refresh, scope: grant.scope });
  }

  function token(form: Record<string, string>): Response {
    if (form.token !== undefined && form.grant_type === undefined) {
      const grant = issued.find((g) => g.access === form.token || g.refresh === form.token);
      if (grant) grant.revoked = true;
      return reply(200, undefined);
    }
    if (form.grant_type === 'authorization_code') {
      const entry = codes.get(form.code ?? '');
      if (!entry || entry.used) return reply(400, { error: 'invalid_grant', error_description: 'Invalid authorization code' });
      entry.used = true;
      if (entry.clientId !== form.client_id) return reply(400, { error: 'invalid_grant', error_description: 'Client ID mismatch' });
      if (entry.redirectUri !== form.redirect_uri) return reply(400, { error: 'invalid_grant', error_description: 'Invalid redirect URI' });
      const challenge = createHash('sha256').update(form.code_verifier ?? '').digest('base64url');
      if (entry.method !== 'S256' || challenge !== entry.challenge) return reply(400, { error: 'invalid_grant', error_description: 'Invalid PKCE code_verifier' });
      return tokenReply(issue(entry.clientId, options.grantedScope ? options.grantedScope(entry.scope) : entry.scope));
    }
    if (form.grant_type === 'refresh_token') {
      const grant = issued.find((g) => g.refresh === form.refresh_token && !g.revoked);
      if (!grant || grant.clientId !== form.client_id) return reply(400, { error: 'invalid_grant', error_description: 'Invalid refresh token' });
      grant.revoked = true; // rotation: the old pair is gone
      return tokenReply(issue(grant.clientId, grant.scope));
    }
    return reply(400, { error: 'unsupported_grant_type' });
  }

  function rpcReply(body: unknown, headers: Record<string, string> = {}) {
    if (options.sse) {
      const text = `event: message\nid: 1\ndata: ${JSON.stringify(body)}\n\n`;
      return new Response(text, { status: 200, headers: { 'content-type': 'text/event-stream', ...headers } });
    }
    return reply(200, body, headers);
  }

  function execute(code: string): string {
    const match = /const request = (.*);\n/.exec(code);
    if (!match) throw new Error('execute code without a request literal');
    const request = JSON.parse(match[1]!) as ExecuteRequest;
    const outcome = options.execute?.(request);
    if (!outcome) return JSON.stringify({ ok: false, status: 404, message: `Cloudflare API error: 404 no fake route for ${request.method} ${request.path}`, missingScope: null });
    if ('envelope' in outcome) return JSON.stringify({ ok: true, status: 200, body: outcome.envelope });
    return JSON.stringify({ ok: false, status: outcome.error.apiStatus ?? null, message: outcome.error.message, missingScope: outcome.error.missingScope ?? null });
  }

  function mcp(headers: Headers, message: { id?: number; method: string; params?: { name?: string; arguments?: { code?: string } } }): Response {
    const auth = headers.get('authorization');
    const grant = issued.find((g) => `Bearer ${g.access}` === auth);
    const entry = log.at(-1)!;
    entry.rpc = message.method;
    entry.tool = message.params?.name;
    if (!grant || grant.revoked || grant.expired) {
      return reply(401, { error: 'invalid_token', error_description: 'Invalid access token' }, { 'www-authenticate': 'Bearer realm="OAuth", error="invalid_token", error_description="Invalid access token"' });
    }
    if (message.method === 'initialize') {
      return rpcReply({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'cloudflare-api', version: '1' } } },
        options.sessionId ? { 'mcp-session-id': options.sessionId } : {});
    }
    if (message.method === 'notifications/initialized') return new Response(null, { status: 202 });
    if (message.method === 'tools/call') {
      const name = message.params?.name;
      if (name === 'whoami') return rpcReply({ jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: JSON.stringify({ id: 'u1', email: options.whoami ?? 'dev@example.com' }) }] } });
      if (name === 'execute') {
        const code = message.params?.arguments?.code ?? '';
        entry.code = code;
        entry.args = message.params?.arguments;
        return rpcReply({ jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: execute(code) }] } });
      }
      return rpcReply({ jsonrpc: '2.0', id: message.id, error: { code: -32602, message: `unknown tool ${name}` } });
    }
    return rpcReply({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'method not found' } });
  }

  const fetch: FetchLike = async (input, init) => {
    await Promise.resolve();
    if (init.signal?.aborted) throw init.signal.reason ?? new DOMException('aborted', 'AbortError');
    const url = new URL(input);
    if (url.origin !== 'https://mcp.cloudflare.com') throw new Error(`unexpected request to ${url.origin}`);
    const headers = new Headers(init.headers);
    const raw = typeof init.body === 'string' ? init.body : '';
    if (url.pathname === '/register') {
      const json = JSON.parse(raw) as { redirect_uris: string[]; token_endpoint_auth_method: string };
      log.push({ endpoint: '/register', json });
      counter++;
      const clientId = `client${counter}ABCDEFGH`;
      clients.push({ clientId, redirectUris: json.redirect_uris, authMethod: json.token_endpoint_auth_method });
      return reply(201, { client_id: clientId, redirect_uris: json.redirect_uris, token_endpoint_auth_method: json.token_endpoint_auth_method });
    }
    if (url.pathname === '/token') {
      const form = Object.fromEntries(new URLSearchParams(raw));
      log.push({ endpoint: '/token', form });
      return token(form);
    }
    if (url.pathname === '/mcp') {
      log.push({ endpoint: '/mcp', auth: headers.get('authorization'), headers: Object.fromEntries(headers) });
      return mcp(headers, JSON.parse(raw));
    }
    throw new Error(`unexpected request ${url.pathname}`);
  };

  /** Plays the user approving the authorize URL: checks it like the server would and returns the redirect. */
  function approve(authorizeUrl: string, approval: { iss?: boolean } = {}): { redirect: string; code: string; state: string } {
    const url = new URL(authorizeUrl);
    if (url.origin + url.pathname !== 'https://mcp.cloudflare.com/authorize') throw new Error('not the authorize endpoint');
    const q = url.searchParams;
    const client = clients.find((c) => c.clientId === q.get('client_id'));
    if (!client) throw new Error('unknown client');
    const redirectUri = q.get('redirect_uri')!;
    if (!client.redirectUris.includes(redirectUri)) throw new Error('redirect_uri not registered');
    if (q.get('response_type') !== 'code') throw new Error('response_type must be code');
    counter++;
    const code = `user1:grant${counter}:${SECRET_MARK}code`;
    codes.set(code, { clientId: client.clientId, redirectUri, challenge: q.get('code_challenge')!, method: q.get('code_challenge_method')!, scope: q.get('scope')!, used: false });
    const state = q.get('state')!;
    const redirect = new URL(redirectUri);
    redirect.searchParams.set('code', code);
    redirect.searchParams.set('state', state);
    if (approval.iss !== false) redirect.searchParams.set('iss', 'https://mcp.cloudflare.com');
    return { redirect: redirect.toString(), code, state };
  }

  return {
    fetch,
    log,
    clients,
    issued,
    approve,
    /** Makes the server reject the current access token (as after its 1-hour lifetime). */
    expireAccess: () => { for (const g of issued) g.expired = true; },
    revokeAll: () => { for (const g of issued) g.revoked = true; },
  };
}
