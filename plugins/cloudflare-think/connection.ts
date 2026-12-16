import { PluginCliError, type PluginSettingsHandle } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import {
  assertAccountId,
  CloudflareApiError,
  CloudflareClient,
  LOGIN_COMMAND,
  TOKEN_DASHBOARD_URL,
  type AuthMethod,
  type ClientOptions,
  type FetchLike,
  type TokenKind,
} from './cloudflare.js';
import { summarize, type GrantSummary, type LoginSession } from './login.js';
import { readGrant } from './oauth.js';
import { listAccounts, PERMISSIONS, probeCapabilities, verifyToken, type Account, type Probe, type TokenCheck } from './remote.js';

/**
 * The plugin-owned Cloudflare connection, per bb server. Two methods, both stored as secret settings (a 0600
 * file on the server, never in bb.db, never sent to the frontend or to hosts):
 * - login (`bb think login`): an OAuth grant for Cloudflare's API MCP server; requests run through its
 *   `execute` tool (mcp-transport.ts).
 * - token (`bb think connect --token-stdin`): an API token sent to api.cloudflare.com; for CI and headless use.
 * When both are stored, `preferredAuth` picks one (default: login). Credentials are read here, handed to a
 * CloudflareClient and nowhere else.
 */

export const CONNECTION_SETTINGS = {
  oauthGrant: {
    type: 'string',
    label: 'Cloudflare login',
    description: 'Written by `bb think login`, removed by `bb think logout`. Holds the OAuth tokens; do not edit.',
    secret: true,
  },
  preferredAuth: {
    type: 'select',
    label: 'Preferred Cloudflare method',
    description: 'Which credential remote commands use when both a login and an API token are stored. The other one is used when only it is stored.',
    options: ['login', 'token'] as string[],
    experimental_optionLabels: { login: 'Login (bb think login)', token: 'API token (bb think connect --token-stdin)' },
    default: 'login',
  },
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
  docsMcp: {
    type: 'boolean',
    label: 'Cloudflare docs MCP servers',
    description:
      'Add the sign-in-free Cloudflare docs MCP servers (Agents SDK docs and developers.cloudflare.com search) to Claude Code, Codex and HTTP-MCP ACP agent sessions. '
      + 'Takes effect when a thread next starts or resumes its agent session.',
    default: true,
  },
} as const;

export type ConnectionSettings = PluginSettingsHandle<typeof CONNECTION_SETTINGS>;

/** Injected in tests; production uses the global fetch. */
export type RemoteDeps = { fetch?: FetchLike; sleep?: ClientOptions['sleep']; now?: () => number };

export const CONNECT_COMMAND = `printf '%s' "$CF_API_TOKEN" | bb think connect --token-stdin`;
export { LOGIN_COMMAND };
export const LOGIN_PASTE_COMMAND = "bb think login --code '<the address Cloudflare sent you to>'";

/**
 * cf and Wrangler read CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID (and cf keeps its own `cf auth login`);
 * none of that reaches this plugin, and its token never reaches cf.
 */
export const TOKEN_PARITY_NOTE =
  'This token is separate from cf\'s own login (`cf auth login`, checked with `cf auth whoami`) and from the CLOUDFLARE_API_TOKEN that cf and Wrangler read: '
  + 'connecting here does not log cf in, and logging cf in does not connect the plugin. Use a dedicated read-only token rather than a deploy token.';

export const PERMISSION_ROWS: readonly { command: string; permission: string }[] = [
  { command: 'connect, connect status', permission: PERMISSIONS.connect },
  { command: 'trace --remote', permission: PERMISSIONS.trace },
  { command: 'deployed', permission: PERMISSIONS.deployed },
  { command: 'memory …', permission: PERMISSIONS.memory },
];

export type McpServer = { name: string; slug: string; url: string; recommended: boolean; covers: string; auth: string; signIn: boolean };

/** From developers.cloudflare.com/agents/model-context-protocol/cloudflare/servers-for-cloudflare (2026-12-12). */
export const CLOUDFLARE_MCP_SERVERS: readonly McpServer[] = [
  {
    name: 'Cloudflare API',
    slug: 'cloudflare',
    url: 'https://mcp.cloudflare.com/mcp',
    recommended: true,
    covers: 'the whole Cloudflare API through the search/execute Code Mode tools (agent traces, telemetry, Durable Objects, Agent Memory), plus docs and whoami',
    auth: 'OAuth: sign in and pick the permissions on Cloudflare',
    signIn: true,
  },
  {
    name: 'Cloudflare Agents docs',
    slug: 'cloudflare_agents_docs',
    url: 'https://agents.cloudflare.com/mcp',
    recommended: true,
    covers: 'search of the Agents SDK (and Think) documentation',
    auth: 'none (no sign-in; initialize and tools/list answered without credentials on 2026-12-12)',
    signIn: false,
  },
  {
    name: 'Cloudflare docs',
    slug: 'cloudflare_docs',
    url: 'https://docs.mcp.cloudflare.com/mcp',
    recommended: false,
    covers: 'search of all developers.cloudflare.com documentation',
    auth: 'none (no sign-in; initialize and tools/list answered without credentials on 2026-12-12)',
    signIn: false,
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

/** The sign-in-free servers, which the plugin adds to agent sessions itself while `docsMcp` is on. */
export const DOCS_MCP_SERVERS: readonly McpServer[] = CLOUDFLARE_MCP_SERVERS.filter((server) => !server.signIn);

/** Same array every call, so a resumed session sees unchanged servers. */
const CONTRIBUTED_DOCS_MCP = DOCS_MCP_SERVERS.map((server) => Object.freeze({ name: server.slug, url: server.url }));

export function contributedDocsMcp(enabled: boolean): readonly { name: string; url: string }[] | null {
  return enabled ? CONTRIBUTED_DOCS_MCP : null;
}

export const MCP_GATEWAY_EXPERIMENT = 'bb settings experiment mcpGateway true';
export const MCP_SETTINGS_PATH = 'Settings → MCP connections';

/** `bb think connect --mcp`: the Settings UI first (bb 0.52), then the terminal commands. */
export function mcpGuide(options: { docsContributed: boolean }): string {
  const [api] = CLOUDFLARE_MCP_SERVERS;
  const docs = DOCS_MCP_SERVERS.map((server) => `  ${server.slug}  ${server.url}  ${server.covers}`);
  return [
    `Cloudflare's official MCP servers. ${api!.name} (${api!.url}) covers ${api!.covers}.`,
    '',
    'In the bb app:',
    '  1. Settings → Experiments: turn on MCP connections.',
    `  2. ${MCP_SETTINGS_PATH}: add ${api!.url}. bb shows a sign-in card in the thread the first time an agent uses it; sign in and pick the permissions on Cloudflare.`,
    '',
    'Or from a terminal (sign-in runs in the terminal):',
    `  ${MCP_GATEWAY_EXPERIMENT}`,
    ...mcpCommands().slice(0, 3).map((command) => `  ${command}`),
    '',
    options.docsContributed
      ? 'Docs servers (no sign-in): this plugin adds them to Claude Code, Codex and HTTP-MCP ACP agent sessions while its docsMcp setting is on (it is), from the next session start:'
      : 'Docs servers (no sign-in): the plugin\'s docsMcp setting is off, so add them yourself or turn it on with `bb plugin config cloudflare-think set docsMcp true`:',
    ...docs,
    ...(options.docsContributed ? [] : mcpCommands().slice(3).map((command) => `  ${command}`)),
    '',
    `The MCP sign-in is separate from \`bb think connect\` (the plugin's own read-only API token) and from cf's login (\`cf auth login\`).`,
    '',
  ].join('\n');
}

export type OpenConnection = {
  client: CloudflareClient;
  method: AuthMethod;
  accountId: string | null;
  accountName: string | null;
  /** Which credentials are stored, whichever is active. */
  stored: { login: boolean; token: boolean };
  preferred: AuthMethod;
  login: GrantSummary | null;
};

/** Which stored credential remote commands use. */
export function activeMethod(stored: { login: boolean; token: boolean }, preferred: AuthMethod): AuthMethod | null {
  if (stored.login && stored.token) return preferred;
  if (stored.login) return 'login';
  if (stored.token) return 'token';
  return null;
}

/**
 * Null when nothing is stored (or, with `force`, when that method is not stored). `force` opens one stored method
 * whichever is active, for the settings page's per-row check. Throws `invalid_token` (without the value) for a
 * malformed API token.
 */
export async function openConnection(settings: ConnectionSettings, deps: RemoteDeps, session: LoginSession, force?: AuthMethod): Promise<OpenConnection | null> {
  const values = await settings.get();
  const token = values.apiToken?.trim();
  const grant = readGrant(values.oauthGrant);
  const stored = { login: grant !== null, token: Boolean(token) };
  const preferred: AuthMethod = values.preferredAuth === 'token' ? 'token' : 'login';
  const method = force ? (stored[force] ? force : null) : activeMethod(stored, preferred);
  if (method === null) return null;
  const client = method === 'login'
    ? new CloudflareClient({ transport: session.transport(), sleep: deps.sleep, timeoutMs: 60_000 })
    : new CloudflareClient({ token: token!, fetch: deps.fetch, sleep: deps.sleep });
  return {
    client,
    method,
    accountId: values.accountId ? values.accountId.toLowerCase() : null,
    accountName: values.accountName || null,
    stored,
    preferred,
    login: grant ? summarize(grant) : null,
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

export type LoginState = 'active' | 'rejected' | 'unchecked';

export type ConnectionView = {
  connected: boolean;
  scope: 'this bb server (shared by every user, thread and machine)';
  /** The credential remote commands use; null when not connected. */
  method: AuthMethod | null;
  stored: { login: boolean; token: boolean };
  preferred: AuthMethod;
  /** Login details (never the tokens). */
  login: (GrantSummary & { state: LoginState; identity: string | null; detail: string | null }) | null;
  accountId: string | null;
  accountName: string | null;
  tokenKind: TokenKind | null;
  token: { state: TokenState; verifiedAs: 'user' | 'account' | null; expiresOn: string | null; detail: string | null } | null;
  capabilities: Probe[] | null;
  notes: string[];
};

export const SCOPE = 'this bb server (shared by every user, thread and machine)' as const;

export function disconnectedView(options: { preferred?: AuthMethod; notes?: string[] } = {}): ConnectionView {
  return {
    connected: false,
    scope: SCOPE,
    method: null,
    stored: { login: false, token: false },
    preferred: options.preferred ?? 'login',
    login: null,
    accountId: null,
    accountName: null,
    tokenKind: null,
    token: null,
    capabilities: null,
    notes: options.notes ?? [],
  };
}

/** True when the active credential was checked and works (used for `connect status` exit codes). */
export function healthy(view: ConnectionView): boolean {
  if (!view.connected) return true;
  return view.method === 'login' ? view.login?.state === 'active' : view.token?.state === 'active';
}

/**
 * Live check for `connect status`, `connect` and `login`: verify the active credential (token verify for an API
 * token, MCP `whoami` for the login), then one cheap read per capability.
 */
export async function describeConnection(
  conn: OpenConnection,
  options: { signal?: AbortSignal; verified?: TokenCheck; notes?: string[]; whoami?: (signal?: AbortSignal) => Promise<string | null> },
): Promise<ConnectionView> {
  const view: ConnectionView = {
    connected: true,
    scope: SCOPE,
    method: conn.method,
    stored: conn.stored,
    preferred: conn.preferred,
    login: null,
    accountId: conn.accountId,
    accountName: conn.accountName,
    tokenKind: conn.client.tokenKind,
    token: null,
    capabilities: null,
    notes: [...(options.notes ?? [])],
  };
  if (conn.stored.login && conn.stored.token) {
    view.notes.push(conn.method === 'login'
      ? 'An API token is also stored; it is used only when preferredAuth is token (`bb plugin config cloudflare-think set preferredAuth token`).'
      : 'A login is also stored but preferredAuth is token; `bb plugin config cloudflare-think set preferredAuth login` switches to it.');
  }
  if (conn.method === 'login') {
    if (!conn.login) return view;
    view.login = { ...conn.login, state: 'unchecked', identity: null, detail: null };
    if (options.whoami) {
      try {
        view.login.identity = await options.whoami(options.signal);
        view.login.state = 'active';
      } catch (error) {
        if (!(error instanceof CloudflareApiError) || error.kind === 'aborted') throw error;
        view.login.state = error.kind === 'unauthorized' ? 'rejected' : 'unchecked';
        view.login.detail = error.hint ? `${error.message}. ${error.hint}` : error.message;
        if (view.login.state === 'rejected') return view;
      }
    }
  } else {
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
  }
  if (!conn.accountId) {
    view.notes.push(conn.method === 'login'
      ? `No account id is stored: run \`${LOGIN_COMMAND} --account <account id>\`.`
      : 'No account id is stored: run `bb think connect --token-stdin --account <account id>` again.');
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

/**
 * Picks the account for a fresh login: the one asked for, else the stored one if the login sees it, else the
 * only one. Never throws for several accounts: the login is already stored, so the caller reports the choice.
 */
export async function resolveLoginAccount(
  client: CloudflareClient,
  options: { requested: string | null; current: string | null; signal?: AbortSignal },
): Promise<{ account: { id: string; name: string | null } | null; accounts: Account[]; truncated: boolean; warning: string | null }> {
  const requested = options.requested ? assertAccountId(options.requested) : null;
  const { accounts, truncated } = await listAccounts(client, { signal: options.signal, max: 200 });
  const find = (id: string) => accounts.find((a) => a.id.toLowerCase() === id);
  if (requested) {
    const match = find(requested);
    if (!match && accounts.length > 0 && !truncated) {
      throw new PluginCliError(`account ${requested} is not visible to this login`, {
        code: 'account_not_visible',
        hint: `The login sees: ${accountList(accounts)}. Run \`${LOGIN_COMMAND} --account <id>\` with one of those.`,
      });
    }
    return { account: { id: requested, name: match?.name ?? null }, accounts, truncated, warning: match ? null : `account ${requested} was not in the login's account list; using it as given` };
  }
  const current = options.current ? find(options.current.toLowerCase()) : undefined;
  if (current) return { account: { id: current.id.toLowerCase(), name: current.name }, accounts, truncated, warning: null };
  if (accounts.length === 1) return { account: { id: accounts[0]!.id.toLowerCase(), name: accounts[0]!.name }, accounts, truncated, warning: null };
  return { account: null, accounts, truncated, warning: null };
}

export function accountChoiceHint(accounts: Account[], truncated: boolean): string {
  return accounts.length === 0
    ? `The login sees no account. Run \`${LOGIN_COMMAND} --account <account id>\` (32 hex characters from dash.cloudflare.com/<account id>).`
    : `The login sees ${accounts.length}${truncated ? '+' : ''} accounts: ${accountList(accounts)}. Pick one with \`${LOGIN_COMMAND} --account <account id>\`.`;
}
