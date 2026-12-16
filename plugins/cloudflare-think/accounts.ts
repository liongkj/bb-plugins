import { PluginCliError } from '@get-bb/plugin-sdk';
import { CloudflareApiError, CloudflareClient, type AuthMethod } from './cloudflare.js';
import {
  accountChoiceHint,
  describeConnection,
  LOGIN_COMMAND,
  openConnection,
  resolveConnect,
  resolveLoginAccount,
  type ConnectionSettings,
  type ConnectionView,
  type RemoteDeps,
} from './connection.js';
import { CAPABILITY_SCOPE } from './format.js';
import type { KvLike, LoginSession, LoginStart } from './login.js';
import { MEMORY_SCOPE, readGrant } from './oauth.js';

/**
 * The connection operations behind `bb think login | login --code | logout | connect --token-stdin |
 * disconnect` and the settings page's RPC methods. Both surfaces call these, so the OAuth flow, the token
 * verification and what gets stored exist once. Each result is secret-free: tokens stay in the secret settings,
 * the PKCE verifier and state in plugin kv, the pasted code nowhere.
 */

/** What the settings page shows for one stored method after a live check. No credential, no code. */
export type ConnectionCheck = {
  state: 'active' | 'needs_sign_in' | 'rejected' | 'expired' | 'disabled' | 'unchecked';
  checkedAt: number;
  /** Who the login acts as (Cloudflare MCP whoami); null for a token. */
  identity: string | null;
  detail: string | null;
  /** Short names of the permissions a remote command needs and the credential lacks. */
  missing: string[];
  readable: ('trace' | 'deployed' | 'memory')[];
  /** API token expiry (ISO) when Cloudflare reports one. */
  expiresOn: string | null;
};

const CHECK_KEY: Record<AuthMethod, string> = { login: 'ui:check:login', token: 'ui:check:token' };

type StoredCheck = { obtainedAt: number | null; check: ConnectionCheck };

/** A ConnectionView (from describeConnection) reduced to what a settings row shows. */
export function checkFromView(view: ConnectionView, checkedAt: number): ConnectionCheck {
  const memoryRequested = view.method === 'login' && (view.login?.scopes.includes(MEMORY_SCOPE) ?? false);
  const missing: string[] = [];
  const readable: ConnectionCheck['readable'] = [];
  for (const probe of view.capabilities ?? []) {
    if (probe.state === 'granted') readable.push(probe.capability);
    // Agent Memory is opt-in (`--memory`) and a private beta: its absence is not a fault unless it was asked for.
    if (probe.state !== 'denied' || (probe.capability === 'memory' && !memoryRequested)) continue;
    missing.push(view.method === 'login' ? CAPABILITY_SCOPE[probe.capability] : probe.permission.replace(/\s*\(.*\)$/, ''));
  }
  if (view.method === 'login') {
    const login = view.login;
    const state = login === null ? 'unchecked' : login.state === 'active' ? 'active' : login.state === 'rejected' ? 'needs_sign_in' : 'unchecked';
    return { state, checkedAt, identity: login?.identity ?? null, detail: login?.detail ?? null, missing, readable, expiresOn: null };
  }
  const token = view.token;
  const state = token === null ? 'unchecked' : token.state === 'active' ? 'active' : token.state;
  return { state, checkedAt, identity: null, detail: token?.detail ?? null, missing, readable, expiresOn: token?.expiresOn ?? null };
}

export type ConnectionOps = ReturnType<typeof createConnectionOps>;

export function createConnectionOps(options: {
  settings: ConnectionSettings;
  session: LoginSession;
  kv: KvLike;
  deps: RemoteDeps;
  now: () => number;
  /** Tells open settings pages to refetch; called after every change. */
  changed?: () => void;
}) {
  const { settings, session, kv, deps, now } = options;
  const changed = () => options.changed?.();

  async function saveCheck(method: AuthMethod, check: ConnectionCheck): Promise<void> {
    const obtainedAt = method === 'login' ? readGrant((await settings.get()).oauthGrant)?.obtainedAt ?? null : null;
    await kv.set(CHECK_KEY[method], { obtainedAt, check } satisfies StoredCheck);
  }

  /** The last check of a method; a login check is dropped once a newer login replaced the grant it checked. */
  async function lastCheck(method: AuthMethod, obtainedAt: number | null): Promise<ConnectionCheck | null> {
    const stored = await kv.get<StoredCheck>(CHECK_KEY[method]);
    if (!stored || typeof stored !== 'object' || !stored.check) return null;
    if (method === 'login' && stored.obtainedAt !== obtainedAt) return null;
    return stored.check;
  }

  async function record(view: ConnectionView): Promise<ConnectionView> {
    if (view.method) await saveCheck(view.method, checkFromView(view, now()));
    return view;
  }

  /** After a code exchange (or `login --account`): pick the account through the login, store it, describe. */
  async function afterLogin(requested: string | null, signal: AbortSignal | undefined): Promise<ConnectionView> {
    const conn = await openConnection(settings, deps, session);
    const grant = readGrant((await settings.get()).oauthGrant);
    if (!conn || !grant) throw new PluginCliError('not logged in to Cloudflare', { code: 'not_logged_in', hint: `Run \`${LOGIN_COMMAND}\` first.` });
    const client = new CloudflareClient({ transport: session.transport(), sleep: deps.sleep, timeoutMs: 60_000 });
    const notes: string[] = [];
    let accountId = conn.accountId;
    let accountName = conn.accountName;
    try {
      const resolved = await resolveLoginAccount(client, { requested, current: conn.accountId, signal });
      if (resolved.warning) notes.push(resolved.warning);
      if (resolved.account) {
        accountId = resolved.account.id;
        accountName = resolved.account.name;
        await settings.experimental_set({ accountId, accountName: accountName ?? '' });
      } else {
        accountId = null;
        accountName = null;
        await settings.experimental_set({ accountId: null, accountName: null });
        notes.push(accountChoiceHint(resolved.accounts, resolved.truncated));
      }
    } catch (error) {
      if (error instanceof PluginCliError) throw error;
      if (!(error instanceof CloudflareApiError) || error.kind === 'aborted') throw error;
      if (requested) {
        accountId = requested;
        accountName = null;
        await settings.experimental_set({ accountId, accountName: '' });
      }
      notes.push(`could not list accounts through the login (${error.message})${requested ? '; using the given account' : ''}`);
    }
    if (conn.method !== 'login') notes.push('An API token is also stored and preferredAuth is token, so remote commands keep using the token: `bb plugin config cloudflare-think set preferredAuth login` switches.');
    const view = await describeConnection(
      { ...conn, client: conn.method === 'login' ? conn.client : client, method: 'login', accountId, accountName },
      { signal, notes, whoami: (s) => session.whoami(s) },
    );
    return record(view);
  }

  return {
    afterLogin,
    lastCheck,

    /** `bb think login [--memory|--scopes] [--account]`: a new pending attempt (replacing any earlier one). */
    async startLogin(input: { scopes: string[]; account: string | null; reregister?: boolean; signal?: AbortSignal }): Promise<LoginStart & { replacesLogin: boolean }> {
      const replacesLogin = readGrant((await settings.get()).oauthGrant) !== null;
      const start = await session.start(input);
      changed();
      return { ...start, replacesLogin };
    },

    /** `bb think login --code`: exchange the pasted redirect (or bare code), then pick the account. */
    async finishLogin(pasted: string, requested: string | null, signal?: AbortSignal): Promise<ConnectionView> {
      try {
        const { account } = await session.finish(pasted, signal);
        return await afterLogin(requested ?? account, signal);
      } finally {
        changed();
      }
    },

    /** `bb think connect --token-stdin [--account]`: verify, pick the account, store both. */
    async connectToken(token: string, account: string | undefined, signal?: AbortSignal): Promise<ConnectionView> {
      const client = new CloudflareClient({ token, fetch: deps.fetch, sleep: deps.sleep });
      const resolved = await resolveConnect(client, { account, signal });
      await settings.experimental_set({ apiToken: token, accountId: resolved.account.id, accountName: resolved.account.name ?? '' });
      await kv.delete(CHECK_KEY.token);
      changed();
      const values = await settings.get();
      const hasLogin = readGrant(values.oauthGrant) !== null;
      const preferred = values.preferredAuth === 'token' ? 'token' : 'login';
      const notes = [...resolved.warnings];
      if (hasLogin && preferred === 'login') {
        notes.push('A login is also stored and stays in use for remote commands. To use this token instead: `bb plugin config cloudflare-think set preferredAuth token` (or `bb think logout`).');
      }
      const view = await describeConnection(
        { client, method: 'token', accountId: resolved.account.id, accountName: resolved.account.name, stored: { login: hasLogin, token: true }, preferred: 'token', login: null },
        { signal, verified: resolved.token, notes },
      );
      return record(view);
    },

    /** `bb think disconnect`: delete the token (the account stays while a login remains). */
    async disconnectToken(): Promise<{ had: boolean; loginRemains: boolean }> {
      const values = await settings.get();
      const had = Boolean(values.apiToken);
      const loginRemains = readGrant(values.oauthGrant) !== null;
      await settings.experimental_set({ apiToken: null, ...(loginRemains ? {} : { accountId: null, accountName: null }) });
      await kv.delete(CHECK_KEY.token);
      changed();
      return { had, loginRemains };
    },

    /** `bb think logout`: revoke at Cloudflare (best effort) and delete the grant. */
    async logout(signal?: AbortSignal): Promise<{ hadLogin: boolean; revoked: boolean; detail: string | null; tokenRemains: boolean }> {
      const result = await session.logout(signal);
      const tokenRemains = Boolean((await settings.get()).apiToken);
      if (result.hadLogin && !tokenRemains) await settings.experimental_set({ accountId: null, accountName: null });
      await kv.delete(CHECK_KEY.login);
      changed();
      return { ...result, tokenRemains };
    },

    /** The settings page's "Check now": the same live check as `connect status`, for one stored method. */
    async check(method: AuthMethod, signal?: AbortSignal): Promise<ConnectionCheck | null> {
      const conn = await openConnection(settings, deps, session, method);
      if (!conn) return null;
      const view = await describeConnection(conn, { signal, whoami: (s) => session.whoami(s) });
      const check = checkFromView(view, now());
      await saveCheck(method, check);
      changed();
      return check;
    },

    async setPreferred(method: AuthMethod): Promise<void> {
      await settings.experimental_set({ preferredAuth: method });
      changed();
    },
  };
}
