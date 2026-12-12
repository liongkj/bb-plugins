import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { clipText, redact, type FetchLike } from './cloudflare.js';

/**
 * OAuth 2.1 public client for Cloudflare's API MCP server (mcp.cloudflare.com): Dynamic Client Registration,
 * PKCE S256, code exchange, refresh with rotation, RFC 7009 revocation. The tokens it issues are valid only at
 * MCP_RESOURCE, not at api.cloudflare.com (the server keeps the upstream dash token inside its own grant), so
 * every remote call goes through the MCP server's tools (mcp-transport.ts).
 *
 * Contracts: the server's /.well-known/oauth-authorization-server metadata and github.com/cloudflare/mcp
 * (src/index.ts, src/auth/*), read and probed with bogus values on 2026-12-12. No login was ever approved,
 * so a successful exchange and refresh are UNVERIFIED-LIVE.
 */

export const OAUTH_ISSUER = 'https://mcp.cloudflare.com';
export const MCP_RESOURCE = 'https://mcp.cloudflare.com/mcp';
export const OAUTH_ENDPOINTS = {
  authorize: `${OAUTH_ISSUER}/authorize`,
  token: `${OAUTH_ISSUER}/token`,
  register: `${OAUTH_ISSUER}/register`,
  /** The metadata's revocation_endpoint is the token endpoint itself. */
  revoke: `${OAUTH_ISSUER}/token`,
} as const;

/**
 * Where Cloudflare sends the browser after consent. Nothing listens there: the page fails to load and the user
 * copies the address (code, state, iss) from the address bar. DCR rejects out-of-band URNs and accepts only https
 * or http on a loopback host (verified 2026-12-12).
 */
export const PASTE_REDIRECT_URI = 'http://127.0.0.1:8976/cloudflare-think/callback';

/** Always added by the server (src/auth/scopes.ts REQUIRED_SCOPES); requested explicitly so the consent page matches. */
export const REQUIRED_SCOPES = ['offline_access', 'user:read', 'account:read'] as const;
/** trace --remote and deployed. Read-only, so Cloudflare's consent page preselects them. */
export const READ_SCOPES = ['workers-observability.read', 'workers-scripts.read'] as const;
/**
 * Every Agent Memory operation, reads included, accepts only Agent Memory Write. Requesting it turns off the
 * consent page's preselection ("access that can change your account"), so it is opt-in (`--memory`).
 */
export const MEMORY_SCOPE = 'agent-memory.write';
export const DEFAULT_SCOPES: readonly string[] = [...REQUIRED_SCOPES, ...READ_SCOPES];

export const PENDING_TTL_MS = 10 * 60_000;
/** refreshTokenTTL 2_592_000 s, absolute from the code exchange (src/index.ts:61). */
export const GRANT_LIFETIME_MS = 30 * 24 * 3_600_000;
/** DCR clients expire after 90 days unused; re-register well before. */
export const CLIENT_REUSE_MS = 60 * 24 * 3_600_000;
const REFRESH_SKEW_MS = 60_000;
const OAUTH_TIMEOUT_MS = 20_000;
const MAX_BODY_CHARS = 64 * 1024;

const SCOPE_NAME = /^[a-z0-9_.:-]{1,100}$/i;

export function parseScopes(value: string): string[] {
  const scopes = value.split(/[\s,]+/).filter(Boolean);
  for (const scope of scopes) {
    if (!SCOPE_NAME.test(scope)) throw new OAuthError('invalid_request', `"${clipText(scope, 60)}" is not a scope name`);
  }
  return [...new Set([...REQUIRED_SCOPES, ...scopes])];
}

// ---------------------------------------------------------------------------------------------
// Errors

export type OAuthErrorKind =
  | 'invalid_grant'
  | 'invalid_client'
  | 'invalid_request'
  | 'invalid_scope'
  | 'access_denied'
  | 'rate_limited'
  | 'server'
  | 'network'
  | 'timeout'
  | 'invalid_response'
  | 'state_mismatch'
  | 'login_expired'
  | 'no_pending_login';

export class OAuthError extends Error {
  readonly kind: OAuthErrorKind;
  readonly status: number | null;
  readonly retryAfter: string | null;

  constructor(kind: OAuthErrorKind, message: string, init: { status?: number | null; retryAfter?: string | null } = {}) {
    super(message);
    this.name = 'OAuthError';
    this.kind = kind;
    this.status = init.status ?? null;
    this.retryAfter = init.retryAfter ?? null;
  }
}

// ---------------------------------------------------------------------------------------------
// PKCE and state

export function base64url(bytes: Buffer): string {
  return bytes.toString('base64url');
}

export function pkcePair(random: (n: number) => Buffer = randomBytes): { verifier: string; challenge: string } {
  const verifier = base64url(random(32));
  return { verifier, challenge: challengeOf(verifier) };
}

export function challengeOf(verifier: string): string {
  return base64url(createHash('sha256').update(verifier, 'ascii').digest());
}

export function newState(random: (n: number) => Buffer = randomBytes): string {
  return base64url(random(24));
}

export function sameSecret(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

// ---------------------------------------------------------------------------------------------
// Stored shapes (parsed at every read: kv and settings are outside this module's control)

export const registeredClient = z.object({
  clientId: z.string().min(1).max(256),
  redirectUri: z.string().url(),
  registeredAt: z.number(),
  lastUsedAt: z.number(),
});
export type RegisteredClient = z.infer<typeof registeredClient>;

export const pendingLogin = z.object({
  state: z.string().min(16).max(128),
  verifier: z.string().min(43).max(128),
  clientId: z.string().min(1).max(256),
  redirectUri: z.string().url(),
  scopes: z.array(z.string()).max(100),
  account: z.string().regex(/^[0-9a-f]{32}$/).nullable(),
  createdAt: z.number(),
  expiresAt: z.number(),
});
export type PendingLogin = z.infer<typeof pendingLogin>;

export const storedGrant = z.object({
  v: z.literal(1),
  accessToken: z.string().min(1).max(4096),
  refreshToken: z.string().min(1).max(4096).nullable(),
  /** Epoch ms; null when the server sent no expires_in. */
  expiresAt: z.number().nullable(),
  /** The scopes Cloudflare granted (the consent page can narrow the request). */
  scopes: z.array(z.string()).max(500),
  clientId: z.string().min(1).max(256),
  redirectUri: z.string().url(),
  obtainedAt: z.number(),
  /** obtainedAt + 30 days: refresh tokens do not extend the grant. */
  loginExpiresAt: z.number(),
});
export type StoredGrant = z.infer<typeof storedGrant>;

/** Parses the oauthGrant secret; a malformed value counts as no login. */
export function readGrant(value: string | undefined): StoredGrant | null {
  if (!value) return null;
  try {
    const parsed = storedGrant.safeParse(JSON.parse(value));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** One line: secret settings cannot be multi-line. */
export function writeGrant(grant: StoredGrant): string {
  return JSON.stringify(grant);
}

export function needsRefresh(grant: StoredGrant, now: number): boolean {
  return grant.expiresAt !== null && grant.expiresAt - REFRESH_SKEW_MS <= now;
}

// ---------------------------------------------------------------------------------------------
// Authorize URL and the pasted redirect

export function authorizeUrl(options: { clientId: string; redirectUri: string; challenge: string; state: string; scopes: readonly string[] }): string {
  const url = new URL(OAUTH_ENDPOINTS.authorize);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', options.clientId);
  url.searchParams.set('redirect_uri', options.redirectUri);
  url.searchParams.set('code_challenge', options.challenge);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('state', options.state);
  url.searchParams.set('scope', options.scopes.join(' '));
  url.searchParams.set('resource', MCP_RESOURCE);
  return url.toString();
}

export type PastedCallback =
  /** `fromUrl`: the paste was a redirect URL or query string, which must carry the attempt's state. */
  | { kind: 'code'; code: string; state: string | null; iss: string | null; fromUrl: boolean }
  | { kind: 'error'; error: string; description: string | null; state: string | null };

/** Authorization codes from workers-oauth-provider are `userId:grantId:secret`; allow any printable token. */
const CODE_SHAPE = /^[\x21-\x7e]{8,2048}$/;

/**
 * Accepts the full redirect URL from the address bar, its query string (`code=…&state=…`), or the bare code.
 * Quotes and whitespace around the paste are ignored.
 */
export function parsePastedCallback(input: string): PastedCallback {
  const text = input.trim().replace(/^['"<]+|['">]+$/g, '').trim();
  if (text === '') throw new OAuthError('invalid_request', 'nothing was pasted');
  let params: URLSearchParams | null = null;
  if (/^https?:\/\//i.test(text)) {
    let url: URL;
    try {
      url = new URL(text);
    } catch {
      throw new OAuthError('invalid_request', 'the pasted value starts like a URL but does not parse as one');
    }
    params = new URLSearchParams(url.search);
    // Some servers put the response in the fragment.
    if (!params.has('code') && !params.has('error') && url.hash.length > 1) params = new URLSearchParams(url.hash.slice(1));
  } else if (/(^|[?&])(code|error)=/.test(text)) {
    params = new URLSearchParams(text.replace(/^\?/, ''));
  }
  if (params) {
    const state = params.get('state');
    const error = params.get('error');
    if (error) return { kind: 'error', error: printable(error, 100), description: params.get('error_description') ? printable(params.get('error_description')!, 300) : null, state };
    const code = params.get('code');
    if (!code) throw new OAuthError('invalid_request', 'the pasted URL has no code parameter (copy the address of the page Cloudflare sent you to after you approved)');
    if (!CODE_SHAPE.test(code)) throw new OAuthError('invalid_request', 'the code in the pasted URL is malformed');
    return { kind: 'code', code, state, iss: params.get('iss'), fromUrl: true };
  }
  if (!CODE_SHAPE.test(text)) throw new OAuthError('invalid_request', 'the pasted value is neither the redirect URL nor an authorization code');
  return { kind: 'code', code: text, state: null, iss: null, fromUrl: false };
}

/** Pasted error text is echoed back: drop control characters (terminal escapes) as well as clipping it. */
function printable(text: string, max: number): string {
  return clipText(text.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' '), max);
}

/**
 * Checks a pasted callback against the pending attempt. A pasted URL or query string must carry the attempt's
 * state; a bare code has none and is matched to the single pending attempt (the PKCE verifier still binds it).
 */
export function checkCallback(callback: Extract<PastedCallback, { kind: 'code' }>, pending: PendingLogin | null, now: number): PendingLogin {
  if (!pending) throw new OAuthError('no_pending_login', 'no login is waiting for a code');
  if (pending.expiresAt <= now) throw new OAuthError('login_expired', 'the login attempt expired (attempts last 10 minutes)');
  if (callback.fromUrl && callback.state === null) {
    throw new OAuthError('state_mismatch', 'the pasted URL has no state parameter, so it cannot be matched to this login attempt (paste the whole address, or just the code)');
  }
  if (callback.state !== null && !sameSecret(callback.state, pending.state)) {
    throw new OAuthError('state_mismatch', 'the pasted URL belongs to a different login attempt (state mismatch)');
  }
  if (callback.iss !== null && callback.iss !== OAUTH_ISSUER) {
    throw new OAuthError('state_mismatch', `the pasted URL was issued by ${printable(callback.iss, 100)}, not ${OAUTH_ISSUER}`);
  }
  return pending;
}

// ---------------------------------------------------------------------------------------------
// HTTP

const oauthErrorBody = z.object({ error: z.string(), error_description: z.string().optional() }).passthrough();

const registrationResponse = z.object({
  client_id: z.string().min(1).max(256),
  redirect_uris: z.array(z.string()).optional(),
  token_endpoint_auth_method: z.string().optional(),
}).passthrough();

const tokenResponse = z.object({
  access_token: z.string().min(1).max(4096),
  token_type: z.string().refine((value) => value.toLowerCase() === 'bearer', 'token_type must be Bearer'),
  expires_in: z.number().positive().optional(),
  refresh_token: z.string().min(1).max(4096).optional(),
  scope: z.string().optional(),
}).passthrough();

export type OAuthDeps = { fetch?: FetchLike; now?: () => number; timeoutMs?: number };

async function post(
  deps: OAuthDeps,
  url: string,
  body: { json: unknown } | { form: Record<string, string> },
  secrets: readonly string[],
  signal: AbortSignal | undefined,
): Promise<{ status: number; json: unknown; text: string; retryAfter: string | null }> {
  const doFetch = deps.fetch ?? ((input, init) => fetch(input, init));
  const timeout = AbortSignal.timeout(deps.timeoutMs ?? OAUTH_TIMEOUT_MS);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const endpoint = new URL(url).pathname;
  let response: Response;
  try {
    response = await doFetch(url, {
      method: 'POST',
      headers: 'json' in body
        ? { 'content-type': 'application/json', accept: 'application/json' }
        : { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: 'json' in body ? JSON.stringify(body.json) : new URLSearchParams(body.form).toString(),
      signal: combined,
    });
  } catch (error) {
    if (signal?.aborted) throw new OAuthError('network', `POST ${OAUTH_ISSUER}${endpoint} was cancelled`);
    if (timeout.aborted) throw new OAuthError('timeout', `POST ${OAUTH_ISSUER}${endpoint} timed out`);
    const reason = error instanceof Error ? `${error.message}${error.cause instanceof Error ? ` (${error.cause.message})` : ''}` : String(error);
    throw new OAuthError('network', `POST ${OAUTH_ISSUER}${endpoint} failed: ${clipText(redact(reason, secrets), 300)}`);
  }
  let text = '';
  try {
    text = (await response.text()).slice(0, MAX_BODY_CHARS);
  } catch {
    text = '';
  }
  let json: unknown;
  try {
    json = text === '' ? undefined : JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status: response.status, json, text, retryAfter: response.headers.get('retry-after') };
}

function failure(endpoint: string, response: { status: number; json: unknown; text: string; retryAfter: string | null }, secrets: readonly string[]): OAuthError {
  const parsed = oauthErrorBody.safeParse(response.json);
  const code = parsed.success ? parsed.data.error : null;
  const description = parsed.success ? parsed.data.error_description ?? '' : response.text;
  const detail = clipText(redact(`${code ?? `HTTP ${response.status}`}${description ? `: ${description}` : ''}`, secrets), 300);
  const message = `${endpoint} refused: ${detail}`;
  if (response.status === 429 || code === 'temporarily_unavailable') return new OAuthError('rate_limited', message, { status: response.status, retryAfter: response.retryAfter });
  if (code === 'invalid_grant') return new OAuthError('invalid_grant', message, { status: response.status });
  if (code === 'invalid_client' || code === 'unauthorized_client') return new OAuthError('invalid_client', message, { status: response.status });
  if (code === 'invalid_scope') return new OAuthError('invalid_scope', message, { status: response.status });
  if (response.status >= 500) return new OAuthError('server', message, { status: response.status });
  return new OAuthError('invalid_request', message, { status: response.status });
}

/** RFC 7591 registration of a public client (no secret; token_endpoint_auth_method "none"). */
export async function registerClient(deps: OAuthDeps, redirectUri: string, signal?: AbortSignal): Promise<RegisteredClient> {
  const response = await post(deps, OAUTH_ENDPOINTS.register, {
    json: {
      client_name: 'bb Cloudflare Think plugin',
      redirect_uris: [redirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    },
  }, [], signal);
  if (response.status !== 200 && response.status !== 201) throw failure('client registration', response, []);
  const parsed = registrationResponse.safeParse(response.json);
  if (!parsed.success) throw new OAuthError('invalid_response', 'client registration returned an unexpected body');
  if (parsed.data.redirect_uris && !parsed.data.redirect_uris.includes(redirectUri)) {
    throw new OAuthError('invalid_response', 'client registration did not keep the requested redirect URI');
  }
  const now = (deps.now ?? Date.now)();
  return { clientId: parsed.data.client_id, redirectUri, registeredAt: now, lastUsedAt: now };
}

function grantFrom(raw: z.infer<typeof tokenResponse>, base: { clientId: string; redirectUri: string; scopes: readonly string[]; obtainedAt: number; loginExpiresAt: number; refreshToken: string | null }, now: number): StoredGrant {
  return {
    v: 1,
    accessToken: raw.access_token,
    // Refresh tokens rotate on every use: keep the new one, or the previous one when none is returned.
    refreshToken: raw.refresh_token ?? base.refreshToken,
    expiresAt: raw.expires_in !== undefined ? now + raw.expires_in * 1000 : null,
    // RFC 6749 §5.1: no scope in the response means the requested scope was granted.
    scopes: raw.scope !== undefined ? raw.scope.split(' ').filter(Boolean) : [...base.scopes],
    clientId: base.clientId,
    redirectUri: base.redirectUri,
    obtainedAt: base.obtainedAt,
    loginExpiresAt: base.loginExpiresAt,
  };
}

function parseToken(endpoint: string, response: { status: number; json: unknown; text: string; retryAfter: string | null }, secrets: readonly string[]) {
  if (response.status !== 200) throw failure(endpoint, response, secrets);
  const parsed = tokenResponse.safeParse(response.json);
  if (!parsed.success) throw new OAuthError('invalid_response', `${endpoint} returned an unexpected body`);
  return parsed.data;
}

export async function exchangeCode(deps: OAuthDeps, pending: PendingLogin, code: string, signal?: AbortSignal): Promise<StoredGrant> {
  const secrets = [code, pending.verifier];
  const response = await post(deps, OAUTH_ENDPOINTS.token, {
    form: {
      grant_type: 'authorization_code',
      code,
      redirect_uri: pending.redirectUri,
      client_id: pending.clientId,
      code_verifier: pending.verifier,
      resource: MCP_RESOURCE,
    },
  }, secrets, signal);
  const raw = parseToken('the code exchange', response, secrets);
  const now = (deps.now ?? Date.now)();
  return grantFrom(raw, { clientId: pending.clientId, redirectUri: pending.redirectUri, scopes: pending.scopes, obtainedAt: now, loginExpiresAt: now + GRANT_LIFETIME_MS, refreshToken: null }, now);
}

export async function refreshGrant(deps: OAuthDeps, grant: StoredGrant, signal?: AbortSignal): Promise<StoredGrant> {
  if (!grant.refreshToken) throw new OAuthError('invalid_grant', 'the login has no refresh token');
  const secrets = [grant.accessToken, grant.refreshToken];
  const response = await post(deps, OAUTH_ENDPOINTS.token, {
    form: { grant_type: 'refresh_token', refresh_token: grant.refreshToken, client_id: grant.clientId, resource: MCP_RESOURCE },
  }, secrets, signal);
  const raw = parseToken('the token refresh', response, secrets);
  const now = (deps.now ?? Date.now)();
  return grantFrom(raw, { ...grant, refreshToken: grant.refreshToken }, now);
}

/** RFC 7009: 200 for unknown tokens too. Revoking the refresh token ends the grant. */
export async function revokeGrant(deps: OAuthDeps, grant: StoredGrant, signal?: AbortSignal): Promise<void> {
  const secrets = [grant.accessToken, ...(grant.refreshToken ? [grant.refreshToken] : [])];
  const tokens: [string, string][] = grant.refreshToken ? [[grant.refreshToken, 'refresh_token'], [grant.accessToken, 'access_token']] : [[grant.accessToken, 'access_token']];
  for (const [token, hint] of tokens) {
    const response = await post(deps, OAUTH_ENDPOINTS.revoke, { form: { token, token_type_hint: hint, client_id: grant.clientId } }, secrets, signal);
    if (response.status !== 200) throw failure('revocation', response, secrets);
  }
}
