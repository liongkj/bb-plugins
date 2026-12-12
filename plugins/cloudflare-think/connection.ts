import { PluginCliError, type PluginSettingsHandle } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import {
  assertAccountId,
  CloudflareApiError,
  CloudflareClient,
  TOKEN_DASHBOARD_URL,
  type ClientOptions,
  type FetchLike,
  type TokenKind,
} from './cloudflare.js';
import { listAccounts, PERMISSIONS, probeCapabilities, verifyToken, type Account, type Probe, type TokenCheck } from './remote.js';

/**
 * The plugin-owned Cloudflare connection: one API token per bb server, stored as a secret
 * setting (a 0600 file on the server, never in bb.db, never sent to the frontend or to hosts).
 * The token is read here, handed to a CloudflareClient and nowhere else.
 */

export const CONNECTION_SETTINGS = {
  apiToken: {
    type: 'string',
    label: 'Cloudflare API token',
    description: 'Read-only, account-scoped API token. Set it with `bb think connect --token-stdin`. Shared by everyone using this bb server.',
    secret: true,
  },
  accountId: {
    type: 'string',
    label: 'Cloudflare account id',
    description: '32 hex characters; set by `bb think connect`.',
    default: '',
    experimental_schema: z.string().regex(/^([0-9a-fA-F]{32})?$/, 'expected 32 hex characters'),
  },
  accountName: {
    type: 'string',
    label: 'Cloudflare account name',
    description: 'Display only; set by `bb think connect`.',
    default: '',
  },
} as const;

export type ConnectionSettings = PluginSettingsHandle<typeof CONNECTION_SETTINGS>;

/** Injected in tests; production uses the global fetch. */
export type RemoteDeps = { fetch?: FetchLike; sleep?: ClientOptions['sleep']; now?: () => number };

export const CONNECT_COMMAND = `printf '%s' "$CF_API_TOKEN" | bb think connect --token-stdin`;

export const PERMISSION_ROWS: readonly { command: string; permission: string }[] = [
  { command: 'connect, connect status', permission: PERMISSIONS.connect },
  { command: 'trace --remote', permission: PERMISSIONS.trace },
  { command: 'deployed', permission: PERMISSIONS.deployed },
  { command: 'memory …', permission: PERMISSIONS.memory },
];

export type McpServer = { name: string; slug: string; url: string; recommended: boolean; covers: string; auth: string };

/** From developers.cloudflare.com/agents/model-context-protocol/cloudflare/servers-for-cloudflare (2026-12-12). */
export const CLOUDFLARE_MCP_SERVERS: readonly McpServer[] = [
  {
    name: 'Cloudflare API',
    slug: 'cloudflare',
    url: 'https://mcp.cloudflare.com/mcp',
    recommended: true,
    covers: 'the whole Cloudflare API through the search/execute Code Mode tools (agent traces, telemetry, Durable Objects, Agent Memory), plus docs and whoami',
    auth: 'OAuth: sign in and pick the permissions on Cloudflare',
  },
  {
    name: 'Cloudflare Agents docs',
    slug: 'cloudflare_agents_docs',
    url: 'https://agents.cloudflare.com/mcp',
    recommended: true,
    covers: 'search of the Agents SDK (and Think) documentation',
    auth: 'UNVERIFIED-LIVE: may need no sign-in; run test after adding',
  },
  {
    name: 'Cloudflare docs',
    slug: 'cloudflare_docs',
    url: 'https://docs.mcp.cloudflare.com/mcp',
    recommended: false,
    covers: 'search of all developers.cloudflare.com documentation',
    auth: 'UNVERIFIED-LIVE: may need no sign-in; run test after adding',
  },
];

export function mcpCommands(): string[] {
  const add = (server: McpServer) => `bb mcp-gateway add ${server.url} --name '${server.name}' --slug ${server.slug}`;
  const [api, ...rest] = CLOUDFLARE_MCP_SERVERS;
  return [
    add(api!),
    `bb mcp-gateway sign-in ${api!.slug}`,
    `bb mcp-gateway test ${api!.slug}`,
    ...rest.flatMap((server) => [add(server), `bb mcp-gateway test ${server.slug}`]),
  ];
}

export type OpenConnection = { client: CloudflareClient; accountId: string | null; accountName: string | null };

/** Null when no token is stored. Throws `invalid_token` (without the value) for a malformed one. */
export async function openConnection(settings: ConnectionSettings, deps: RemoteDeps): Promise<OpenConnection | null> {
  const values = await settings.get();
  const token = values.apiToken?.trim();
  if (!token) return null;
  return {
    client: new CloudflareClient({ token, fetch: deps.fetch, sleep: deps.sleep }),
    accountId: values.accountId ? values.accountId.toLowerCase() : null,
    accountName: values.accountName || null,
  };
}

export type ConnectResult = {
  token: TokenCheck;
  tokenKind: TokenKind;
  account: { id: string; name: string | null };
  accountsVisible: number | null;
  warnings: string[];
};

function accountList(accounts: Account[]): string {
  const shown = accounts.slice(0, 20).map((a) => `${a.id} ${a.name}`).join('; ');
  return accounts.length > 20 ? `${shown}; … ${accounts.length - 20} more` : shown;
}

/** Verifies the token and picks the account. Stores nothing: the caller persists the result. */
export async function resolveConnect(client: CloudflareClient, options: { account?: string; signal?: AbortSignal }): Promise<ConnectResult> {
  const requested = options.account ? assertAccountId(options.account) : undefined;
  const token = await verifyToken(client, { accountId: requested, signal: options.signal });
  if (!token.active) {
    throw new PluginCliError(`Cloudflare reports this token as ${token.status}`, {
      code: 'token_inactive',
      hint: `Create or re-enable a token at ${TOKEN_DASHBOARD_URL}, then run \`${CONNECT_COMMAND}\` again.`,
    });
  }
  const warnings: string[] = [];
  let accounts: Account[] | null = null;
  let truncated = false;
  try {
    ({ accounts, truncated } = await listAccounts(client, { signal: options.signal, max: 200 }));
  } catch (error) {
    if (!(error instanceof CloudflareApiError) || ['aborted', 'rate_limited', 'network', 'timeout'].includes(error.kind)) throw error;
    warnings.push(`could not list accounts (${error.message}); the account name is unknown`);
  }
  const visible = accounts ?? [];
  if (requested) {
    const match = visible.find((a) => a.id.toLowerCase() === requested);
    if (!match && visible.length > 0 && !truncated) {
      throw new PluginCliError(`account ${requested} is not visible to this token`, {
        code: 'account_not_visible',
        hint: `The token sees: ${accountList(visible)}. Pass one of those with --account, or widen the token's account resources.`,
      });
    }
    if (!match && accounts !== null) warnings.push(`account ${requested} was not in the token's account list; using it as given`);
    return { token, tokenKind: client.tokenKind, account: { id: requested, name: match?.name ?? null }, accountsVisible: accounts?.length ?? null, warnings };
  }
  if (visible.length === 1) {
    return { token, tokenKind: client.tokenKind, account: { id: visible[0]!.id.toLowerCase(), name: visible[0]!.name }, accountsVisible: 1, warnings };
  }
  if (visible.length === 0) {
    throw new PluginCliError('the token is valid but no account is visible to it', {
      code: 'account_required',
      hint: 'Pass --account <account id> (32 hex characters from the dashboard URL dash.cloudflare.com/<account id>).',
    });
  }
  throw new PluginCliError(`the token sees ${visible.length}${truncated ? '+' : ''} accounts; choose one with --account`, {
    code: 'account_required',
    hint: `Accounts: ${accountList(visible)}.`,
  });
}

export type TokenState = 'active' | 'disabled' | 'expired' | 'rejected' | 'unchecked';

export type ConnectionView = {
  connected: boolean;
  scope: 'this bb server (shared by every user, thread and machine)';
  accountId: string | null;
  accountName: string | null;
  tokenKind: TokenKind | null;
  token: { state: TokenState; verifiedAs: 'user' | 'account' | null; expiresOn: string | null; detail: string | null } | null;
  capabilities: Probe[] | null;
  notes: string[];
};

export const SCOPE = 'this bb server (shared by every user, thread and machine)' as const;

export function disconnectedView(): ConnectionView {
  return { connected: false, scope: SCOPE, accountId: null, accountName: null, tokenKind: null, token: null, capabilities: null, notes: [] };
}

/** Live check for `connect status` and after `connect`: verify, then one cheap read per capability. */
export async function describeConnection(
  conn: OpenConnection,
  options: { signal?: AbortSignal; verified?: TokenCheck; notes?: string[] },
): Promise<ConnectionView> {
  const view: ConnectionView = {
    connected: true,
    scope: SCOPE,
    accountId: conn.accountId,
    accountName: conn.accountName,
    tokenKind: conn.client.tokenKind,
    token: null,
    capabilities: null,
    notes: [...(options.notes ?? [])],
  };
  let check = options.verified;
  if (!check) {
    try {
      check = await verifyToken(conn.client, { accountId: conn.accountId ?? undefined, signal: options.signal });
    } catch (error) {
      if (!(error instanceof CloudflareApiError) || error.kind === 'aborted') throw error;
      const state: TokenState = error.kind === 'unauthorized' || error.kind === 'forbidden' ? 'rejected' : 'unchecked';
      view.token = { state, verifiedAs: null, expiresOn: null, detail: error.hint ? `${error.message}. ${error.hint}` : error.message };
      return view;
    }
  }
  view.token = { state: check.status, verifiedAs: check.kind, expiresOn: check.expiresOn, detail: null };
  if (!check.active) return view;
  if (!conn.accountId) {
    view.notes.push('No account id is stored: run `bb think connect --token-stdin --account <account id>` again.');
    return view;
  }
  try {
    view.capabilities = await probeCapabilities(conn.client, { accountId: conn.accountId, signal: options.signal });
  } catch (error) {
    if (!(error instanceof CloudflareApiError) || error.kind === 'aborted') throw error;
    view.notes.push(`capability probe failed: ${error.message}`);
  }
  return view;
}
