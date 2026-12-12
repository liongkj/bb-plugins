import { z } from 'zod';
import { CloudflareApiError, clipText, LOGIN_COMMAND, redact, type FetchLike } from './cloudflare.js';
import { McpClient } from './mcp-client.js';
import { McpExecuteTransport } from './mcp-transport.js';
import {
  authorizeUrl,
  checkCallback,
  CLIENT_REUSE_MS,
  exchangeCode,
  MCP_RESOURCE,
  needsRefresh,
  newState,
  OAuthError,
  parsePastedCallback,
  pendingLogin,
  PENDING_TTL_MS,
  pkcePair,
  readGrant,
  refreshGrant,
  registerClient,
  registeredClient,
  revokeGrant,
  writeGrant,
  type OAuthDeps,
  type PendingLogin,
  type RegisteredClient,
  type StoredGrant,
} from './oauth.js';

/**
 * The plugin's Cloudflare login. Tokens live in one secret setting (`oauthGrant`, a single-line JSON so a
 * rotation is one write). The public DCR client id and the pending attempt (state, PKCE verifier, 10-minute
 * expiry, single use) live in plugin kv: neither is a credential on its own (the verifier is useless without
 * the code, which only the user's browser sees).
 */

export type GrantStore = {
  read(): Promise<string | undefined>;
  write(value: string | null): Promise<void>;
};

export type KvLike = {
  get<T>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
};

const CLIENT_KEY = 'oauth:client';
const PENDING_KEY = 'oauth:pending';

export type LoginStart = { url: string; redirectUri: string; scopes: string[]; expiresAt: number; clientRegistered: boolean };

export type GrantSummary = {
  scopes: string[];
  accessExpiresAt: number | null;
  loginExpiresAt: number;
  obtainedAt: number;
  /** First 4 characters of the public client id; enough to tell clients apart. */
  client: string;
};

export function summarize(grant: StoredGrant): GrantSummary {
  return {
    scopes: grant.scopes,
    accessExpiresAt: grant.expiresAt,
    loginExpiresAt: grant.loginExpiresAt,
    obtainedAt: grant.obtainedAt,
    client: `${grant.clientId.slice(0, 4)}…`,
  };
}

/** OAuth failures as the CloudflareApiError the CLI and tools already render. */
export function loginError(error: OAuthError, secrets: readonly string[] = []): CloudflareApiError {
  return new CloudflareApiError({ ...loginFailure(error, secrets), reason: error.kind });
}

function loginFailure(error: OAuthError, secrets: readonly string[]): Omit<ConstructorParameters<typeof CloudflareApiError>[0], 'reason'> {
  const message = clipText(redact(error.message, secrets), 500);
  switch (error.kind) {
    case 'invalid_grant':
      if (error.message.startsWith('the code exchange')) {
        return { kind: 'bad_request', status: error.status, message: `Cloudflare did not accept the pasted code: ${message}`, hint: `Run \`${LOGIN_COMMAND}\` for a new link; a code works once, within 10 minutes, and only with the attempt that requested it.` };
      }
      return { kind: 'unauthorized', status: error.status, message: `the Cloudflare login is no longer valid: ${message}`, hint: `Run \`${LOGIN_COMMAND}\` again (a login lasts 30 days).` };
    case 'invalid_client':
      return { kind: 'unauthorized', status: error.status, message: `Cloudflare no longer knows this plugin's OAuth client: ${message}`, hint: `Run \`${LOGIN_COMMAND}\` again; it registers a new client.` };
    case 'invalid_scope':
      return { kind: 'bad_request', status: error.status, message, hint: `Check the names passed to --scopes, or run \`${LOGIN_COMMAND}\` without --scopes.` };
    case 'rate_limited':
      return { kind: 'rate_limited', status: error.status, message, hint: 'Cloudflare refused this right now (it allows one refresh at a time). Wait a few seconds and retry.' };
    case 'network':
      return { kind: 'network', message, hint: 'Check network access to mcp.cloudflare.com from the bb server.' };
    case 'timeout':
      return { kind: 'timeout', message, hint: 'Check network access to mcp.cloudflare.com from the bb server, then retry.' };
    case 'server':
      return { kind: 'server', status: error.status, message };
    case 'invalid_response':
      return { kind: 'invalid_response', message };
    case 'state_mismatch':
    case 'login_expired':
    case 'no_pending_login':
    case 'access_denied':
    case 'invalid_request':
      return { kind: 'bad_request', message, hint: `Run \`${LOGIN_COMMAND}\` to start a new login, then paste the address Cloudflare sends you to.` };
  }
}

export class LoginSession {
  readonly #grants: GrantStore;
  readonly #kv: KvLike;
  readonly #deps: OAuthDeps & { fetch?: FetchLike };
  readonly #redirectUri: string;
  readonly #mcpUrl: string;
  #known: string[] = [];
  #refreshing: Promise<StoredGrant> | null = null;
  #mcpClient: McpClient | null = null;

  constructor(options: { grants: GrantStore; kv: KvLike; deps: OAuthDeps; redirectUri: string; mcpUrl?: string }) {
    this.#grants = options.grants;
    this.#kv = options.kv;
    this.#deps = options.deps;
    this.#redirectUri = options.redirectUri;
    this.#mcpUrl = options.mcpUrl ?? MCP_RESOURCE;
  }

  #now(): number {
    return (this.#deps.now ?? Date.now)();
  }

  toJSON(): { login: true } {
    return { login: true };
  }

  /** Every token value this session has seen, for redaction. */
  secrets(): string[] {
    return [...this.#known];
  }

  #remember(grant: StoredGrant | null): StoredGrant | null {
    if (grant) {
      for (const value of [grant.accessToken, grant.refreshToken]) if (value && !this.#known.includes(value)) this.#known.push(value);
      if (this.#known.length > 16) this.#known.splice(0, this.#known.length - 16);
    }
    return grant;
  }

  async grant(): Promise<StoredGrant | null> {
    return this.#remember(readGrant(await this.#grants.read()));
  }

  async #save(grant: StoredGrant | null): Promise<void> {
    this.#remember(grant);
    await this.#grants.write(grant ? writeGrant(grant) : null);
  }

  // ---- tokens

  async accessToken(signal: AbortSignal | undefined): Promise<string> {
    const grant = await this.grant();
    if (!grant) throw notLoggedIn();
    if (!needsRefresh(grant, this.#now())) return grant.accessToken;
    return (await this.#refresh(grant, signal)).accessToken;
  }

  async afterUnauthorized(stale: string, signal: AbortSignal | undefined): Promise<string> {
    const grant = await this.grant();
    if (!grant) throw notLoggedIn();
    if (grant.accessToken !== stale) return grant.accessToken;
    return (await this.#refresh(grant, signal)).accessToken;
  }

  /**
   * One refresh at a time: Cloudflare refuses concurrent refreshes of a grant with 429 (refresh-admission-gate.ts).
   * The shared refresh ignores the caller's signal (one caller cancelling must not fail the others; the OAuth
   * timeout still bounds it), and re-reads the stored grant first: a caller that read the grant just before an
   * earlier refresh saved its rotation must not spend the already-rotated refresh token again.
   */
  #refresh(stale: StoredGrant, _signal: AbortSignal | undefined): Promise<StoredGrant> {
    this.#refreshing ??= (async () => {
      const latest = (await this.grant()) ?? stale;
      if (latest.accessToken !== stale.accessToken && !needsRefresh(latest, this.#now())) return latest;
      const grant = latest;
      try {
        const next = await refreshGrant(this.#deps, grant, undefined);
        await this.#save(next);
        return next;
      } catch (error) {
        if (!(error instanceof OAuthError)) throw error;
        if (error.kind === 'invalid_grant' || error.kind === 'invalid_client') {
          // The grant is gone at Cloudflare (expired after 30 days, revoked, or replaced by a newer login).
          const current = await this.grant();
          if (current && current.accessToken === grant.accessToken) await this.#save(null);
          if (error.kind === 'invalid_client') await this.#kv.delete(CLIENT_KEY);
        }
        throw loginError(error, this.secrets());
      }
    })().finally(() => {
      this.#refreshing = null;
    });
    return this.#refreshing;
  }

  mcp(): McpClient {
    this.#mcpClient ??= new McpClient({
      url: this.#mcpUrl,
      fetch: this.#deps.fetch,
      auth: {
        accessToken: (signal) => this.accessToken(signal),
        afterUnauthorized: (stale, signal) => this.afterUnauthorized(stale, signal),
        secrets: () => this.secrets(),
      },
    });
    return this.#mcpClient;
  }

  transport(): McpExecuteTransport {
    return new McpExecuteTransport({ client: this.mcp(), secrets: () => this.secrets() });
  }

  /** `whoami` (no arguments): who the login acts as. Text is clipped; its shape is UNVERIFIED-LIVE. */
  async whoami(signal?: AbortSignal): Promise<string | null> {
    const result = await this.mcp().callTool('whoami', {}, signal);
    // A tool error is not proof the login works: report it so `connect status` says "unchecked", not "active".
    if (result.isError) throw new CloudflareApiError({ kind: 'api', endpoint: 'MCP tools/call whoami', message: `Cloudflare MCP whoami failed: ${clipText(redact(result.text || 'no detail', this.secrets()), 300)}` });
    try {
      const value = z.object({ id: z.string().optional(), email: z.string().optional(), name: z.string().optional() }).passthrough().parse(JSON.parse(result.text));
      const who = value.email ?? value.name ?? value.id;
      return who ? clipText(who, 120) : null;
    } catch {
      return result.text ? clipText(redact(result.text, this.secrets()), 120) : null;
    }
  }

  // ---- login

  async #oauthClient(reregister: boolean, signal: AbortSignal | undefined): Promise<{ client: RegisteredClient; registered: boolean }> {
    const now = this.#now();
    const cached = registeredClient.safeParse(await this.#kv.get(CLIENT_KEY));
    if (!reregister && cached.success && cached.data.redirectUri === this.#redirectUri && now - cached.data.lastUsedAt < CLIENT_REUSE_MS) {
      const client = { ...cached.data, lastUsedAt: now };
      await this.#kv.set(CLIENT_KEY, client);
      return { client, registered: false };
    }
    try {
      const client = await registerClient(this.#deps, this.#redirectUri, signal);
      await this.#kv.set(CLIENT_KEY, client);
      return { client, registered: true };
    } catch (error) {
      throw error instanceof OAuthError ? loginError(error) : error;
    }
  }

  /** Registers (or reuses) the client and stores a new pending attempt, replacing any earlier one. */
  async start(options: { scopes: readonly string[]; account: string | null; reregister?: boolean; signal?: AbortSignal }): Promise<LoginStart> {
    const { client, registered } = await this.#oauthClient(options.reregister ?? false, options.signal);
    const { verifier, challenge } = pkcePair();
    const now = this.#now();
    const pending: PendingLogin = {
      state: newState(),
      verifier,
      clientId: client.clientId,
      redirectUri: client.redirectUri,
      scopes: [...options.scopes],
      account: options.account,
      createdAt: now,
      expiresAt: now + PENDING_TTL_MS,
    };
    await this.#kv.set(PENDING_KEY, pending);
    return {
      url: authorizeUrl({ clientId: client.clientId, redirectUri: client.redirectUri, challenge, state: pending.state, scopes: pending.scopes }),
      redirectUri: client.redirectUri,
      scopes: pending.scopes,
      expiresAt: pending.expiresAt,
      clientRegistered: registered,
    };
  }

  /**
   * Checks the pasted redirect against the pending attempt, consumes the attempt (single use, also on
   * failure), exchanges the code and stores the grant. Returns the grant and the account the login asked for.
   */
  async finish(pasted: string, signal?: AbortSignal): Promise<{ grant: StoredGrant; account: string | null }> {
    let callback;
    try {
      callback = parsePastedCallback(pasted);
    } catch (error) {
      throw error instanceof OAuthError ? loginError(error) : error;
    }
    const stored = pendingLogin.safeParse(await this.#kv.get(PENDING_KEY));
    const pending = stored.success ? stored.data : null;
    if (callback.kind === 'error') {
      if (pending && callback.state !== null && callback.state === pending.state) await this.#kv.delete(PENDING_KEY);
      const denied = callback.error === 'access_denied';
      throw new CloudflareApiError({
        kind: 'bad_request',
        reason: denied ? 'access_denied' : 'refused',
        message: denied ? 'the login was cancelled on Cloudflare\'s consent page (access_denied)' : `Cloudflare refused the login: ${callback.error}${callback.description ? `: ${callback.description}` : ''}`,
        hint: `Run \`${LOGIN_COMMAND}\` to try again.`,
      });
    }
    let checked: PendingLogin;
    try {
      checked = checkCallback(callback, pending, this.#now());
    } catch (error) {
      if (error instanceof OAuthError && error.kind === 'login_expired') await this.#kv.delete(PENDING_KEY);
      throw error instanceof OAuthError ? loginError(error, [callback.code]) : error;
    }
    await this.#kv.delete(PENDING_KEY);
    let grant: StoredGrant;
    try {
      grant = await exchangeCode(this.#deps, checked, callback.code, signal);
    } catch (error) {
      if (error instanceof OAuthError && error.kind === 'invalid_client') await this.#kv.delete(CLIENT_KEY);
      throw error instanceof OAuthError ? loginError(error, [callback.code, checked.verifier]) : error;
    }
    await this.#save(grant);
    return { grant, account: checked.account };
  }

  async pending(): Promise<PendingLogin | null> {
    const stored = pendingLogin.safeParse(await this.#kv.get(PENDING_KEY));
    return stored.success && stored.data.expiresAt > this.#now() ? stored.data : null;
  }

  /** Revokes at Cloudflare (best effort) and always deletes the stored grant and any pending attempt. */
  async logout(signal?: AbortSignal): Promise<{ hadLogin: boolean; revoked: boolean; detail: string | null }> {
    const grant = await this.grant();
    await this.#kv.delete(PENDING_KEY);
    if (!grant) return { hadLogin: false, revoked: false, detail: null };
    let revoked = false;
    let detail: string | null = null;
    try {
      await revokeGrant(this.#deps, grant, signal);
      revoked = true;
    } catch (error) {
      detail = error instanceof Error ? clipText(redact(error.message, this.secrets()), 300) : 'unknown error';
    }
    await this.#save(null);
    return { hadLogin: true, revoked, detail };
  }
}

function notLoggedIn(): CloudflareApiError {
  return new CloudflareApiError({ kind: 'unauthorized', message: 'not logged in to Cloudflare', hint: `Run \`${LOGIN_COMMAND}\`.` });
}
