import {
  defineRpcContract,
  experimental_PluginRpcRefusal,
  PluginCliError,
  type ExperimentalPluginRpcHandlersWithContext,
  type PluginRpcContract,
} from '@get-bb/plugin-sdk';
import { z } from 'zod';
import type { ConnectionOps } from './accounts.js';
import { assertAccountId, clipText, CloudflareApiError, redact, type AuthMethod } from './cloudflare.js';
import type { ConnectionSettings } from './connection.js';
import type { LoginSession } from './login.js';
import { DEFAULT_SCOPES, MEMORY_SCOPE, readGrant } from './oauth.js';

/**
 * The settings page's RPC contract. Inputs are parsed at the boundary; outputs are strict objects, so a field
 * that is not declared here (a token, the PKCE verifier, the pasted code) fails validation instead of reaching
 * the browser. The API token and the pasted code travel client→server once, as input, and are never echoed.
 */

/** Realtime channel published after every connection change; open settings pages refetch on it. */
export const CONNECTION_CHANNEL = 'connection';

const methodSchema = z.enum(['login', 'token']);
const accountIdSchema = z.string().regex(/^[0-9a-fA-F]{32}$/, 'expected 32 hex characters');
const short = (max: number) => z.string().max(max);

const checkSchema = z.object({
  state: z.enum(['active', 'needs_sign_in', 'rejected', 'expired', 'disabled', 'unchecked']),
  checkedAt: z.number(),
  identity: short(200).nullable(),
  detail: short(1200).nullable(),
  missing: z.array(short(200)).max(5),
  readable: z.array(z.enum(['trace', 'deployed', 'memory'])).max(3),
  expiresOn: short(64).nullable(),
}).strict();

const rowSchema = z.object({
  method: methodSchema,
  /** The credential remote commands use. */
  inUse: z.boolean(),
  /** preferredAuth names it and both methods are stored. */
  preferred: z.boolean(),
  accountId: short(32).nullable(),
  accountName: short(200).nullable(),
  /** Granted OAuth scopes (login only). */
  scopes: z.array(short(100)).max(50).nullable(),
  obtainedAt: z.number().nullable(),
  /** When the login (30 days) or the token runs out; null when unknown. */
  expiresAt: z.number().nullable(),
  check: checkSchema.nullable(),
}).strict();

const viewSchema = z.object({
  rows: z.array(rowSchema).max(2),
  preferred: methodSchema,
  /** A sign-in waiting for its code (never its state or verifier). */
  pendingLogin: z.object({ expiresAt: z.number(), memory: z.boolean() }).strict().nullable(),
}).strict();

const failureSchema = z.object({
  /** OAuth error kind (state_mismatch, login_expired, invalid_grant, …) or the CLI error code. */
  reason: short(64),
  message: short(1200),
  hint: short(1200).nullable(),
}).strict();

const changeResult = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), view: viewSchema, notes: z.array(short(1200)).max(10) }).strict(),
  z.object({ ok: z.literal(false), error: failureSchema }).strict(),
]);

/**
 * `login.finish` also says which attempt still waits after a failure: a state mismatch or an unparsable paste
 * leaves it, an exchange failure consumes it, and another tab or the terminal may have replaced it. The dialog
 * compares this with the attempt it shows to decide between "paste again" and "start over".
 */
const finishResult = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), view: viewSchema, notes: z.array(short(1200)).max(10) }).strict(),
  z.object({ ok: z.literal(false), error: failureSchema, pendingExpiresAt: z.number().nullable() }).strict(),
]);

export const cloudflareRpcContract = defineRpcContract({
  'connection.get': { input: z.null(), output: viewSchema },
  'connection.check': { input: z.object({ method: methodSchema }).strict(), output: viewSchema },
  'connection.prefer': { input: z.object({ method: methodSchema }).strict(), output: viewSchema },
  'login.start': {
    input: z.object({ memory: z.boolean() }).strict(),
    output: z.discriminatedUnion('ok', [
      z.object({
        ok: z.literal(true),
        authorizeUrl: z.string().url().max(4096),
        redirectUri: z.string().url().max(512),
        scopes: z.array(short(100)).max(50),
        expiresAt: z.number(),
        replacesLogin: z.boolean(),
      }).strict(),
      z.object({ ok: z.literal(false), error: failureSchema }).strict(),
    ]),
  },
  'login.finish': { input: z.object({ pasted: z.string().trim().min(1).max(8192) }).strict(), output: finishResult },
  'login.remove': {
    input: z.null(),
    output: z.object({ view: viewSchema, revoked: z.boolean(), detail: short(600).nullable() }).strict(),
  },
  'token.connect': {
    input: z.object({ token: z.string().trim().min(1).max(4096), accountId: accountIdSchema.nullable() }).strict(),
    output: changeResult,
  },
  'token.remove': { input: z.null(), output: viewSchema },
});

export type CloudflareRpcContract = typeof cloudflareRpcContract;
export type ConnectionsView = z.infer<typeof viewSchema>;
export type ConnectionRow = z.infer<typeof rowSchema>;
export type ChangeResult = z.infer<typeof changeResult>;
export type FinishResult = z.infer<typeof finishResult>;
export type LoginStartResult = z.infer<(typeof cloudflareRpcContract)['login.start']['output']>;

type Failure = z.infer<typeof failureSchema>;

/** Expected failures become a typed result the dialog can explain; anything else stays an error. */
function failure(error: unknown, secrets: readonly string[]): Failure | null {
  const clean = (text: string | undefined) => (text ? clipText(redact(text, secrets), 1200) : null);
  if (error instanceof CloudflareApiError) {
    if (error.kind === 'aborted') return null;
    return { reason: error.reason ?? error.cliCode, message: clean(error.message) ?? 'Cloudflare request failed', hint: clean(error.hint) };
  }
  if (error instanceof PluginCliError) return { reason: error.code, message: clean(error.message) ?? 'failed', hint: clean(error.hint) };
  return null;
}

export function createRpcHandlers(options: {
  ops: ConnectionOps;
  settings: ConnectionSettings;
  session: LoginSession;
}): ExperimentalPluginRpcHandlersWithContext<CloudflareRpcContract> {
  const { ops, settings, session } = options;

  async function view(): Promise<ConnectionsView> {
    const values = await settings.get();
    const grant = readGrant(values.oauthGrant);
    const hasToken = Boolean(values.apiToken?.trim());
    const preferred: AuthMethod = values.preferredAuth === 'token' ? 'token' : 'login';
    const both = grant !== null && hasToken;
    const accountId = values.accountId ? values.accountId.toLowerCase() : null;
    const accountName = values.accountName || null;
    const rows: ConnectionRow[] = [];
    if (grant) {
      rows.push({
        method: 'login',
        inUse: !both || preferred === 'login',
        preferred: both && preferred === 'login',
        accountId,
        accountName,
        scopes: grant.scopes,
        obtainedAt: grant.obtainedAt,
        expiresAt: grant.loginExpiresAt,
        check: await ops.lastCheck('login', grant.obtainedAt),
      });
    }
    if (hasToken) {
      const check = await ops.lastCheck('token', null);
      const expires = check?.expiresOn ? Date.parse(check.expiresOn) : NaN;
      rows.push({
        method: 'token',
        inUse: !both || preferred === 'token',
        preferred: both && preferred === 'token',
        accountId,
        accountName,
        scopes: null,
        obtainedAt: null,
        expiresAt: Number.isFinite(expires) ? expires : null,
        check,
      });
    }
    const pending = await session.pending();
    return {
      rows,
      preferred,
      pendingLogin: pending ? { expiresAt: pending.expiresAt, memory: pending.scopes.includes(MEMORY_SCOPE) } : null,
    };
  }

  async function change(run: () => Promise<{ notes: string[] }>, secrets: readonly string[]) {
    try {
      const { notes } = await run();
      return { ok: true as const, view: await view(), notes: notes.slice(0, 10).map((note) => clipText(redact(note, secrets), 1200)) };
    } catch (error) {
      const known = failure(error, [...secrets, ...session.secrets()]);
      if (!known) throw error;
      return { ok: false as const, error: known };
    }
  }

  return {
    'connection.get': () => view(),
    'connection.check': async ({ method }, { experimental_signal }) => {
      await ops.check(method, experimental_signal);
      return view();
    },
    'connection.prefer': async ({ method }) => {
      await ops.setPreferred(method);
      return view();
    },
    'login.start': async ({ memory }, { experimental_signal }) => {
      const scopes = [...DEFAULT_SCOPES];
      if (memory) scopes.push(MEMORY_SCOPE);
      try {
        const start = await ops.startLogin({ scopes, account: null, signal: experimental_signal });
        return { ok: true as const, authorizeUrl: start.url, redirectUri: start.redirectUri, scopes: start.scopes, expiresAt: start.expiresAt, replacesLogin: start.replacesLogin };
      } catch (error) {
        const known = failure(error, session.secrets());
        if (!known) throw error;
        return { ok: false as const, error: known };
      }
    },
    'login.finish': async ({ pasted }, { experimental_signal }) => {
      const result = await change(async () => ({ notes: (await ops.finishLogin(pasted, null, experimental_signal)).notes }), [pasted]);
      if (result.ok) return result;
      return { ...result, pendingExpiresAt: (await session.pending())?.expiresAt ?? null };
    },
    'login.remove': async (_input, { experimental_signal }) => {
      const result = await ops.logout(experimental_signal);
      return { view: await view(), revoked: result.revoked, detail: result.detail };
    },
    'token.connect': ({ token, accountId }, { experimental_signal }) =>
      change(async () => ({ notes: (await ops.connectToken(token, accountId ? assertAccountId(accountId) : undefined, experimental_signal)).notes }), [token]),
    'token.remove': async () => {
      await ops.disconnectToken();
      return view();
    },
  };
}

/**
 * The page acts on this bb server's shared Cloudflare credentials, so only the bb client (the signed-in app, or
 * the bb CLI's `plugin rpc call`) may call it; another plugin's `bb.sdk.plugins.callRpc` is refused.
 */
export function clientOnly<C extends PluginRpcContract>(handlers: ExperimentalPluginRpcHandlersWithContext<C>): ExperimentalPluginRpcHandlersWithContext<C> {
  const guarded: Record<string, unknown> = {};
  for (const [name, handler] of Object.entries(handlers) as [string, (input: unknown, context: Parameters<ExperimentalPluginRpcHandlersWithContext<C>[keyof C]>[1]) => unknown][]) {
    guarded[name] = (input: unknown, context: Parameters<ExperimentalPluginRpcHandlersWithContext<C>[keyof C]>[1]) => {
      if (context.experimental_caller.kind !== 'client') {
        throw new experimental_PluginRpcRefusal({ code: 'forbidden', message: 'the Cloudflare connection settings are only available to the bb app' });
      }
      return handler(input, context);
    };
  }
  return guarded as ExperimentalPluginRpcHandlersWithContext<C>;
}
