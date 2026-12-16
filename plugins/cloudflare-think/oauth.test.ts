import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { CloudflareApiError } from './cloudflare.js';
import { fakeCloudflareMcp, SECRET_MARK } from './fake-cloudflare-mcp.js';
import { LoginSession, type KvLike } from './login.js';
import {
  authorizeUrl,
  challengeOf,
  checkCallback,
  DEFAULT_SCOPES,
  MCP_RESOURCE,
  needsRefresh,
  parsePastedCallback,
  parseScopes,
  PASTE_REDIRECT_URI,
  PENDING_TTL_MS,
  pkcePair,
  readGrant,
  type PendingLogin,
} from './oauth.js';

function memoryKv(): KvLike & { map: Map<string, unknown> } {
  const map = new Map<string, unknown>();
  return {
    map,
    get: async <T>(key: string) => structuredClone(map.get(key)) as T | undefined,
    set: async (key, value) => { map.set(key, JSON.parse(JSON.stringify(value))); },
    delete: async (key) => { map.delete(key); },
  };
}

function session(fake: ReturnType<typeof fakeCloudflareMcp>, clock = { now: 1_765_530_000_000 }) {
  let stored: string | undefined;
  const kv = memoryKv();
  const login = new LoginSession({
    grants: { read: async () => stored, write: async (value) => { stored = value ?? undefined; } },
    kv,
    deps: { fetch: fake.fetch, now: () => clock.now },
    redirectUri: PASTE_REDIRECT_URI,
  });
  return { login, kv, clock, stored: () => stored };
}

test('PKCE: the challenge is the base64url SHA-256 of the verifier, and the verifier is 43+ unreserved chars', () => {
  const { verifier, challenge } = pkcePair();
  assert.match(verifier, /^[A-Za-z0-9\-._~]{43,128}$/);
  assert.equal(challenge, createHash('sha256').update(verifier).digest('base64url'));
  assert.equal(challengeOf(verifier), challenge);
  assert.notEqual(pkcePair().verifier, verifier);
});

test('authorizeUrl carries S256, state, the resource and the scopes', () => {
  const url = new URL(authorizeUrl({ clientId: 'c1', redirectUri: PASTE_REDIRECT_URI, challenge: 'ch', state: 'st', scopes: DEFAULT_SCOPES }));
  assert.equal(url.origin + url.pathname, 'https://mcp.cloudflare.com/authorize');
  const q = url.searchParams;
  assert.equal(q.get('response_type'), 'code');
  assert.equal(q.get('code_challenge_method'), 'S256');
  assert.equal(q.get('code_challenge'), 'ch');
  assert.equal(q.get('state'), 'st');
  assert.equal(q.get('resource'), MCP_RESOURCE);
  assert.equal(q.get('redirect_uri'), PASTE_REDIRECT_URI);
  assert.deepEqual(q.get('scope')?.split(' '), [...DEFAULT_SCOPES]);
});

test('parseScopes always adds offline_access, user:read and account:read and rejects junk', () => {
  assert.deepEqual(parseScopes('workers-scripts.read, agent-memory.write'), ['offline_access', 'user:read', 'account:read', 'workers-scripts.read', 'agent-memory.write']);
  assert.throws(() => parseScopes('bad scope"'));
});

test('a pasted URL, query string or bare code all parse; errors are reported, not exchanged', () => {
  const url = parsePastedCallback(`  '${PASTE_REDIRECT_URI}?code=u%3Ag%3Asecret123&state=abc&iss=https%3A%2F%2Fmcp.cloudflare.com'  `);
  assert.deepEqual(url, { kind: 'code', code: 'u:g:secret123', state: 'abc', iss: 'https://mcp.cloudflare.com', fromUrl: true });
  assert.deepEqual(parsePastedCallback('code=u:g:secret123&state=abc'), { kind: 'code', code: 'u:g:secret123', state: 'abc', iss: null, fromUrl: true });
  assert.deepEqual(parsePastedCallback('u:g:secret123'), { kind: 'code', code: 'u:g:secret123', state: null, iss: null, fromUrl: false });
  const escaped = parsePastedCallback(`${PASTE_REDIRECT_URI}?error=bad%1B%5B31m&error_description=x%07y&state=abc`);
  assert.deepEqual(escaped, { kind: 'error', error: 'bad [31m', description: 'x y', state: 'abc' }, 'control characters from the paste are not echoed');
  const denied = parsePastedCallback(`${PASTE_REDIRECT_URI}?error=access_denied&state=abc`);
  assert.equal(denied.kind, 'error');
  assert.throws(() => parsePastedCallback(`${PASTE_REDIRECT_URI}?state=abc`), /no code parameter/);
  assert.throws(() => parsePastedCallback('short'), /neither the redirect URL nor an authorization code/);
  assert.throws(() => parsePastedCallback('   '), /nothing was pasted/);
});

test('checkCallback: state must match, the attempt must be live, iss must be Cloudflare', () => {
  const now = 1_000_000;
  const pending: PendingLogin = { state: 's'.repeat(43), verifier: 'v'.repeat(43), clientId: 'c', redirectUri: PASTE_REDIRECT_URI, scopes: [...DEFAULT_SCOPES], account: null, createdAt: now, expiresAt: now + PENDING_TTL_MS };
  const code = { kind: 'code' as const, code: 'abcdefgh', iss: null, fromUrl: false };
  assert.equal(checkCallback({ ...code, state: pending.state }, pending, now), pending);
  assert.equal(checkCallback({ ...code, state: null }, pending, now), pending, 'a bare code uses the single pending attempt');
  assert.throws(() => checkCallback({ ...code, state: null, fromUrl: true }, pending, now), (e: Error & { kind?: string }) => e.kind === 'state_mismatch', 'a pasted URL without state is refused');
  assert.throws(() => checkCallback({ ...code, state: 'x'.repeat(43) }, pending, now), (e: Error & { kind?: string }) => e.kind === 'state_mismatch');
  assert.throws(() => checkCallback({ ...code, state: pending.state }, pending, now + PENDING_TTL_MS), (e: Error & { kind?: string }) => e.kind === 'login_expired');
  assert.throws(() => checkCallback({ ...code, state: pending.state }, null, now), (e: Error & { kind?: string }) => e.kind === 'no_pending_login');
  assert.throws(() => checkCallback({ ...code, state: pending.state, iss: 'https://evil.example' }, pending, now), (e: Error & { kind?: string }) => e.kind === 'state_mismatch');
});

test('DCR runs once and the public client is cached; the pending attempt is single use', async () => {
  const fake = fakeCloudflareMcp();
  const { login, kv } = session(fake);
  const first = await login.start({ scopes: DEFAULT_SCOPES, account: null });
  const second = await login.start({ scopes: DEFAULT_SCOPES, account: null });
  assert.equal(first.clientRegistered, true);
  assert.equal(second.clientRegistered, false);
  assert.equal(fake.log.filter((e) => e.endpoint === '/register').length, 1);
  const registration = fake.log.find((e) => e.endpoint === '/register')!.json as Record<string, unknown>;
  assert.equal(registration.token_endpoint_auth_method, 'none');
  assert.deepEqual(registration.redirect_uris, [PASTE_REDIRECT_URI]);
  assert.equal(new URL(first.url).searchParams.get('client_id'), new URL(second.url).searchParams.get('client_id'));

  // The second start replaced the first attempt: the first URL's state no longer matches.
  const stale = fake.approve(first.url);
  await assert.rejects(login.finish(stale.redirect), (e: CloudflareApiError) => /different login attempt/.test(e.message) && !e.message.includes(SECRET_MARK));
  const ok = fake.approve(second.url);
  const { grant } = await login.finish(ok.redirect);
  assert.equal(grant.scopes.join(' '), DEFAULT_SCOPES.join(' '));
  assert.equal(kv.map.has('oauth:pending'), false, 'consumed');
  const exchange = fake.log.find((e) => e.endpoint === '/token' && e.form?.grant_type === 'authorization_code')!.form!;
  assert.equal(exchange.resource, MCP_RESOURCE);
  assert.equal(exchange.redirect_uri, PASTE_REDIRECT_URI);
  assert.equal(exchange.code_challenge, undefined);
  await assert.rejects(login.finish(ok.redirect), (e: CloudflareApiError) => e.message.includes('no login is waiting'));
});

test('a bare code is matched to the pending attempt; the fake rejects a wrong verifier', async () => {
  const fake = fakeCloudflareMcp();
  const { login, stored } = session(fake);
  const start = await login.start({ scopes: DEFAULT_SCOPES, account: null });
  const { code } = fake.approve(start.url);
  await login.finish(code);
  const grant = readGrant(stored());
  assert.ok(grant?.accessToken.startsWith('at'));
  assert.ok(grant?.refreshToken?.startsWith('rt'));
  assert.equal(stored()?.includes('\n'), false, 'secret settings are single line');
});

test('an expired attempt is refused and cleared', async () => {
  const fake = fakeCloudflareMcp();
  const { login, kv, clock } = session(fake);
  const start = await login.start({ scopes: DEFAULT_SCOPES, account: null });
  const { redirect } = fake.approve(start.url);
  clock.now += PENDING_TTL_MS + 1;
  await assert.rejects(login.finish(redirect), (e: CloudflareApiError) => /expired/.test(e.message) && /bb think login/.test(e.hint ?? ''));
  assert.equal(kv.map.has('oauth:pending'), false);
  assert.equal(fake.log.filter((e) => e.endpoint === '/token').length, 0, 'no exchange for an expired attempt');
});

test('needsRefresh: shortly before expiry; a refresh rotates the refresh token', async () => {
  const fake = fakeCloudflareMcp();
  const { login, stored, clock } = session(fake);
  const start = await login.start({ scopes: DEFAULT_SCOPES, account: null });
  await login.finish(fake.approve(start.url).redirect);
  const before = readGrant(stored())!;
  assert.equal(needsRefresh(before, clock.now), false);
  clock.now += 3600_000 - 30_000;
  assert.equal(needsRefresh(before, clock.now), true);
  const token = await login.accessToken(undefined);
  const after = readGrant(stored())!;
  assert.equal(token, after.accessToken);
  assert.notEqual(after.accessToken, before.accessToken);
  assert.notEqual(after.refreshToken, before.refreshToken, 'rotated');
  assert.equal(fake.issued[0]!.revoked, true, 'the old pair is gone at the server');
  assert.equal(after.obtainedAt, before.obtainedAt);
  assert.equal(after.loginExpiresAt, before.loginExpiresAt);
});

test('concurrent refreshes share one request (Cloudflare 429s concurrent refreshes)', async () => {
  const fake = fakeCloudflareMcp();
  const { login, clock } = session(fake);
  await login.finish(fake.approve((await login.start({ scopes: DEFAULT_SCOPES, account: null })).url).redirect);
  clock.now += 3600_000;
  const tokens = await Promise.all([login.accessToken(undefined), login.accessToken(undefined), login.accessToken(undefined)]);
  assert.equal(new Set(tokens).size, 1);
  assert.equal(fake.log.filter((e) => e.form?.grant_type === 'refresh_token').length, 1);
});

test('a dead grant (invalid_grant on refresh) is cleared and says to log in again', async () => {
  const fake = fakeCloudflareMcp();
  const { login, stored, clock } = session(fake);
  await login.finish(fake.approve((await login.start({ scopes: DEFAULT_SCOPES, account: null })).url).redirect);
  fake.revokeAll();
  clock.now += 3600_000;
  await assert.rejects(login.accessToken(undefined), (e: CloudflareApiError) => {
    assert.equal(e.kind, 'unauthorized');
    assert.match(e.hint ?? '', /bb think login/);
    assert.ok(!e.message.includes(SECRET_MARK));
    return true;
  });
  assert.equal(stored(), undefined);
});

test('logout revokes the refresh and access tokens and clears the grant', async () => {
  const fake = fakeCloudflareMcp();
  const { login, stored } = session(fake);
  await login.finish(fake.approve((await login.start({ scopes: DEFAULT_SCOPES, account: null })).url).redirect);
  const grant = readGrant(stored())!;
  const result = await login.logout();
  assert.deepEqual(result, { hadLogin: true, revoked: true, detail: null });
  const revocations = fake.log.filter((e) => e.endpoint === '/token' && e.form?.token);
  assert.deepEqual(revocations.map((e) => e.form?.token_type_hint), ['refresh_token', 'access_token']);
  assert.equal(revocations[0]!.form!.token, grant.refreshToken);
  assert.equal(revocations[0]!.form!.client_id, grant.clientId);
  assert.equal(stored(), undefined);
  assert.ok(fake.issued.every((g) => g.revoked));
  assert.deepEqual(await login.logout(), { hadLogin: false, revoked: false, detail: null });
});

test('the consent page can narrow scopes: the granted scope string wins', async () => {
  const fake = fakeCloudflareMcp({ grantedScope: () => 'offline_access user:read account:read' });
  const { login } = session(fake);
  const { grant } = await login.finish(fake.approve((await login.start({ scopes: DEFAULT_SCOPES, account: null })).url).redirect);
  assert.deepEqual(grant.scopes, ['offline_access', 'user:read', 'account:read']);
});

test('a caller that read the grant just before another refresh saved its rotation does not refresh again', async () => {
  const fake = fakeCloudflareMcp();
  const clock = { now: 1_765_530_000_000 };
  let stored: string | undefined;
  let staleRead: string | undefined;
  const login = new LoginSession({
    grants: {
      read: async () => {
        if (staleRead !== undefined) {
          const value = staleRead;
          staleRead = undefined;
          return value;
        }
        return stored;
      },
      write: async (value) => { stored = value ?? undefined; },
    },
    kv: memoryKv(),
    deps: { fetch: fake.fetch, now: () => clock.now },
    redirectUri: PASTE_REDIRECT_URI,
  });
  await login.finish(fake.approve((await login.start({ scopes: DEFAULT_SCOPES, account: null })).url).redirect);
  const original = stored;
  clock.now += 3600_000;
  const first = await login.accessToken(undefined);
  staleRead = original; // the next caller's read races the save above
  const second = await login.accessToken(undefined);
  assert.equal(second, first);
  assert.equal(fake.log.filter((e) => e.form?.grant_type === 'refresh_token').length, 1, 'the rotated-away refresh token is not spent again');
});

test('one caller cancelling does not fail a refresh other callers share', async () => {
  const fake = fakeCloudflareMcp();
  const { login, clock } = session(fake);
  await login.finish(fake.approve((await login.start({ scopes: DEFAULT_SCOPES, account: null })).url).redirect);
  clock.now += 3600_000;
  const controller = new AbortController();
  const cancelled = login.accessToken(controller.signal);
  const other = login.accessToken(undefined);
  controller.abort();
  const [a, b] = await Promise.all([cancelled, other]);
  assert.equal(a, b);
});
