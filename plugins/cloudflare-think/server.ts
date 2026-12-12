import { PluginCliError, cliCommand, defineCli, type BbPluginApi, type PluginCliContext } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { assertAccountId, CloudflareApiError, CloudflareClient, toPluginCliError, TOKEN_DASHBOARD_URL } from './cloudflare.js';
import {
  accountChoiceHint,
  CLOUDFLARE_MCP_SERVERS,
  CONNECT_COMMAND,
  CONNECTION_SETTINGS,
  contributedDocsMcp,
  describeConnection,
  disconnectedView,
  healthy,
  LOGIN_COMMAND,
  LOGIN_PASTE_COMMAND,
  resolveLoginAccount,
  DOCS_MCP_SERVERS,
  MCP_GATEWAY_EXPERIMENT,
  MCP_SETTINGS_PATH,
  mcpCommands,
  mcpGuide,
  openConnection,
  PERMISSION_ROWS,
  resolveConnect,
  TOKEN_PARITY_NOTE,
  type RemoteDeps,
} from './connection.js';
import { hostContract } from './contract.js';
import { checkDocs, listTopics, readTopic } from './docs.js';
import {
  formatAgent,
  formatAgentList,
  formatConnectGuide,
  formatConnection,
  formatDeployed,
  formatDocsCheck,
  formatDoctor,
  formatLoginStart,
  formatMemories,
  formatMemory,
  formatMemoryNamespaces,
  formatMemoryProfiles,
  formatRecall,
  formatRemoteTurns,
  formatTurns,
  type Surface,
} from './format.js';
import { HOST_ERROR_CODES, HOST_ERROR_TAG, type HostErrorCode } from './host-codes.js';
import { LoginSession } from './login.js';
import { DEFAULT_SCOPES, MEMORY_SCOPE, parseScopes, PASTE_REDIRECT_URI, readGrant, OAuthError } from './oauth.js';
import {
  getMemory,
  listDeployedAgents,
  listMemories,
  listMemoryNamespaces,
  listMemoryProfiles,
  MEMORY_TYPES,
  PERMISSIONS,
  queryThinkTurns,
  recallMemory,
  summarizeMemory,
  TRACE_OPT_IN,
} from './remote.js';
import { resolveTarget, TargetResolutionError, type Target, type TargetRequest } from './target.js';

const HOST_TIMEOUT_MS = 60_000;
const REMOTE_TRACE_MAX = 50;
const HOUR_MS = 3_600_000;
const RETENTION_MS = 7 * 24 * HOUR_MS;
const NOT_CONNECTED_TOOL =
  'not_connected: Cloudflare is not connected on this bb server. Ask the user to run `bb think login` in their own terminal: '
  + 'it prints a Cloudflare sign-in link; after approving, they paste the address their browser lands on with `bb think login --code-stdin`. '
  + `For CI, a read-only API token works instead (\`${CONNECT_COMMAND}\`). Never ask for the code, the address or a token in chat.`;
const NOT_CONNECTED_HINT =
  `Run \`${LOGIN_COMMAND}\` and approve the link it prints (or, for CI, store a read-only API token: \`${CONNECT_COMMAND}\`). Permissions per command: \`bb think connect\`.`;

/** Mirrors remote.ts segment(): `.`/`..` would be resolved by URL and retarget the request. */
const memorySegment = (max: number) =>
  z.string().min(1).max(max).refine((v) => v !== '.' && v !== '..' && !/[\u0000-\u001f/]/.test(v), 'must not contain "/" or control characters, or be "." or ".."');

const pathPositional = [{ name: 'path', description: 'Project directory (default: current directory or the thread environment)' }] as const;
const commonOptions = {
  json: { type: 'boolean', description: 'Emit machine-readable JSON' },
  host: { type: 'string', description: 'Machine (hostId) holding the project; defaults to the thread environment host' },
} as const;
const stateOptions = {
  ...commonOptions,
  'persist-to': { type: 'string', aliases: ['persistTo'], description: 'State directory given to `cf dev` (or legacy `wrangler dev`) with --persist-to, relative to the project' },
} as const;

type HostFailure = { code: HostErrorCode | 'host_error'; message: string };

export function parseHostFailure(error: unknown): HostFailure {
  const raw = error instanceof Error ? error.message : String(error);
  const tagged = HOST_ERROR_TAG.exec(raw);
  const code = HOST_ERROR_CODES.find((c) => c === tagged?.[1]);
  if (tagged && code) return { code, message: raw.slice(tagged[0].length) };
  return { code: 'host_error', message: raw };
}

function hostHint(code: HostFailure['code'], surface: Surface): string | undefined {
  const cli = surface.kind === 'cli';
  switch (code) {
    case 'not_found':
    case 'not_directory':
    case 'invalid_path':
      return cli ? 'Pass a project directory (not a file) that exists on the target machine.' : 'Pass path as a project directory inside the thread environment.';
    case 'outside_root':
      return 'Only directories inside the thread environment (or the current directory outside a thread) can be read.';
    case 'no_state': {
      const persist = surface.persistTo !== undefined ? '' : cli ? ', or pass --persist-to if the dev server uses one' : ', or pass persistTo if the dev server runs with --persist-to';
      return `Run \`cf dev\` (or \`wrangler dev\` in a legacy Wrangler project) and send the agent a message first${persist}; cf dev writes .cloudflare/state/v3, wrangler dev .wrangler/state/v3.`;
    }
    case 'agent_not_found':
      return cli ? 'Run `bb think state` without --agent to list instance names.' : 'Call think_state without agent to list instance names.';
    case 'agent_ambiguous':
      return cli ? 'Pass the .sqlite file path shown by `bb think state`.' : 'Pass agent as the .sqlite file path shown by think_state without agent.';
    case 'host_error':
      return undefined;
  }
}

function jsonResult(value: unknown) {
  return { exitCode: 0, stdout: `${JSON.stringify(value, null, 2)}\n` };
}

const jsonOption = { type: 'boolean', description: 'Emit machine-readable JSON' } as const;

function permissionsText(): string {
  return PERMISSION_ROWS.map((row) => `  ${row.command}: ${row.permission}`).join('\n');
}

/** `deps` injects fetch for tests; bb loads the default export, which uses the global fetch. */
export function createPlugin(deps: RemoteDeps = {}) {
  return (bb: BbPluginApi) => plugin(bb, deps);
}

export default createPlugin();

function plugin(bb: BbPluginApi, deps: RemoteDeps) {
  const host = bb.hosts.experimental_client({ contract: hostContract, experimental_signals: {} });
  const settings = bb.settings.define(CONNECTION_SETTINGS);
  const now = () => (deps.now ? deps.now() : Date.now());
  const session = new LoginSession({
    grants: {
      read: async () => (await settings.get()).oauthGrant,
      write: async (value) => { await settings.experimental_set({ oauthGrant: value }); },
    },
    kv: bb.storage.kv,
    deps: { fetch: deps.fetch, now },
    redirectUri: PASTE_REDIRECT_URI,
  });

  // The MCP provider is synchronous and settings are async: cache the flag. It applies at the next session start anyway.
  let docsMcp: boolean = CONNECTION_SETTINGS.docsMcp.default;
  void settings.get().then((values) => { docsMcp = values.docsMcp; }, () => undefined);
  settings.onChange((next) => { docsMcp = next.docsMcp; });
  bb.agents.experimental_contributeMcpServers(() => contributedDocsMcp(docsMcp));

  async function target(request: TargetRequest): Promise<Target> {
    try {
      return await resolveTarget(bb.sdk, request);
    } catch (error) {
      if (error instanceof TargetResolutionError) throw new PluginCliError(error.message, { code: 'target_unresolved', hint: error.hint });
      throw error;
    }
  }

  function cliTarget(path: string | undefined, host: string | undefined, ctx: PluginCliContext) {
    return target({ path, hostId: host, cwd: ctx.cwd, threadId: ctx.threadId, signal: ctx.signal });
  }

  async function call<M extends keyof typeof hostContract & string>(
    method: M,
    t: Target,
    input: Omit<Parameters<typeof host.call<M>>[1], 'path' | 'root'>,
    surface: Surface,
    signal?: AbortSignal,
  ) {
    try {
      return await host.call(method, { ...input, path: t.path, root: t.root } as Parameters<typeof host.call<M>>[1], {
        hostId: t.hostId,
        signal,
        timeoutMs: HOST_TIMEOUT_MS,
      });
    } catch (error) {
      if (error instanceof PluginCliError) throw error;
      const failure = parseHostFailure(error);
      const hint = hostHint(failure.code, surface);
      if (surface.kind === 'tool') throw new Error(`${failure.message}${hint ? ` ${hint}` : ''}`);
      throw new PluginCliError(failure.message, { code: failure.code, hint });
    }
  }

  async function doctorText(t: Target, surface: Surface, signal?: AbortSignal) {
    const report = await call('doctor', t, {}, surface, signal);
    return { report, text: formatDoctor(report, undefined, surface) };
  }

  async function stateText(
    t: Target,
    opts: { agent?: string; persistTo?: string; limit?: number; maxMessages?: number },
    surface: Surface,
    signal?: AbortSignal,
  ) {
    if (opts.agent) {
      const limits = opts.maxMessages ? { maxMessages: opts.maxMessages } : undefined;
      const result = await call('readAgent', t, { agent: opts.agent, persistTo: opts.persistTo, limits }, surface, signal);
      return { result, text: formatAgent(result.snapshot, surface) };
    }
    const result = await call('listAgents', t, { persistTo: opts.persistTo, limit: opts.limit }, surface, signal);
    return { result, text: formatAgentList(result, surface) };
  }

  async function traceText(t: Target, opts: { instance?: string; persistTo?: string; limit?: number }, surface: Surface, signal?: AbortSignal) {
    const result = await call('readTurns', t, opts, surface, signal);
    return { result, text: formatTurns(result, opts.instance, surface) };
  }

  function cliSurface(pathArg: string | undefined, persistTo?: string): Surface {
    return { kind: 'cli', pathArg, persistTo };
  }

  // ---- Cloudflare (runs on the server; the token never reaches hosts, the frontend or output)

  function remoteFailure(surface: Surface, code: string, message: string, cliHint: string, toolText: string): Error {
    return surface.kind === 'cli' ? new PluginCliError(message, { code, hint: cliHint }) : new Error(toolText);
  }

  function remoteError(error: unknown, surface: Surface): unknown {
    if (error instanceof OAuthError) return remoteFailure(surface, `oauth_${error.kind}`, error.message, `Run \`${LOGIN_COMMAND}\` again.`, `Cloudflare login: ${error.message}`);
    if (!(error instanceof CloudflareApiError)) return error;
    if (surface.kind === 'cli') return toPluginCliError(error);
    return new Error(`Cloudflare: ${error.message}${error.hint ? `. ${error.hint}` : ''}`);
  }

  async function remote<T>(surface: Surface, run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      throw remoteError(error, surface);
    }
  }

  /** A connection with an account id, or a clean refusal. Never calls Cloudflare. */
  async function connected(surface: Surface) {
    const conn = await openConnection(settings, deps, session);
    if (!conn) throw remoteFailure(surface, 'not_connected', 'not connected to Cloudflare', NOT_CONNECTED_HINT, NOT_CONNECTED_TOOL);
    if (!conn.accountId) {
      const login = conn.method === 'login';
      throw remoteFailure(
        surface,
        'account_required',
        `a Cloudflare ${login ? 'login' : 'token'} is stored but no account id`,
        login
          ? `Run \`${LOGIN_COMMAND} --account <account id>\` (\`bb think connect status\` lists the accounts), or \`bb plugin config cloudflare-think set accountId <account id>\`.`
          : `Run \`${CONNECT_COMMAND} --account <account id>\` again, or \`bb plugin config cloudflare-think set accountId <account id>\`.`,
        login
          ? 'A Cloudflare login is stored but no account id. Ask the user to run `bb think login --account <account id>` in their terminal.'
          : 'A Cloudflare token is stored but no account id. Ask the user to run `bb think connect --token-stdin --account <account id>` again in their terminal.',
      );
    }
    return { client: conn.client, account: { id: conn.accountId, name: conn.accountName } };
  }

  async function remoteTraceText(
    opts: { worker?: string; agent?: string; sinceMs: number; limit: number },
    surface: Surface,
    signal?: AbortSignal,
  ) {
    return remote(surface, async () => {
      const { client, account } = await connected(surface);
      const result = await queryThinkTurns(client, {
        accountId: account.id,
        worker: opts.worker,
        agent: opts.agent,
        sinceMs: opts.sinceMs,
        limit: Math.min(opts.limit, REMOTE_TRACE_MAX),
        now: now(),
        signal,
      });
      return { result, text: formatRemoteTurns(result, account, opts.agent, surface) };
    });
  }

  async function deployedText(opts: { worker?: string; all?: boolean; objects?: boolean }, surface: Surface, signal?: AbortSignal) {
    return remote(surface, async () => {
      const { client, account } = await connected(surface);
      const result = await listDeployedAgents(client, { accountId: account.id, worker: opts.worker, all: opts.all, objects: opts.objects, signal });
      return { result, text: formatDeployed(result, account.name, opts.all ?? false, surface) };
    });
  }

  async function recallText(opts: { namespace: string; profile: string; query: string; thinking?: 'low' | 'medium' | 'high'; length?: 'short' | 'medium' | 'long' }, surface: Surface, signal?: AbortSignal) {
    return remote(surface, async () => {
      const { client, account } = await connected(surface);
      const result = await recallMemory(client, {
        accountId: account.id,
        namespace: opts.namespace,
        profile: opts.profile,
        query: opts.query,
        thinkingLevel: opts.thinking,
        responseLength: opts.length,
        signal,
      });
      return { result, text: formatRecall(result, surface) };
    });
  }

  /** Runs one memory read for the CLI. */
  async function memoryCli<T>(json: boolean, signal: AbortSignal | undefined, read: (c: Awaited<ReturnType<typeof connected>>) => Promise<T>, render: (value: T) => string) {
    const surface = cliSurface(undefined);
    const value = await remote(surface, async () => read(await connected(surface)));
    return json ? jsonResult(value) : { exitCode: 0, stdout: render(value) };
  }

  function assertAccount(value: string): string {
    try {
      return assertAccountId(value);
    } catch (error) {
      throw toPluginCliError(error);
    }
  }

  /** After a code exchange (or `login --account`): pick the account through the login, store it, describe. */
  async function afterLogin(requested: string | null, signal: AbortSignal | undefined) {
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
    return describeConnection(
      { ...conn, client: conn.method === 'login' ? conn.client : client, method: 'login', accountId, accountName },
      { signal, notes, whoami: (s) => session.whoami(s) },
    );
  }

  bb.cli.register(
    defineCli({
      name: 'think',
      summary: 'Cloudflare Think agent development: doctor, local state, traces, docs',
      description:
        'Project files and local dev state (`cf dev` → .cloudflare/state/v3; legacy `wrangler dev` → .wrangler/state/v3) are read on the machine that holds the thread environment. Output is bounded; pass --json for the full structured result.',
      commands: {
        doctor: cliCommand({
          summary: 'Check a Think project (package versions, cloudflare.config.ts or legacy Wrangler config, source, schedules)',
          positionals: pathPositional,
          options: commonOptions,
          async run(input, ctx) {
            const t = await cliTarget(input.positionals.path, input.options.host, ctx);
            const { report, text } = await doctorText(t, cliSurface(input.positionals.path), ctx.signal);
            const exitCode = report.findings.some((f) => f.severity === 'error') ? 1 : 0;
            return input.options.json ? { ...jsonResult(report), exitCode } : { exitCode, stdout: text };
          },
        }),
        state: cliCommand({
          summary: 'List local dev agents (cf dev, or legacy wrangler dev), or show one agent\'s context blocks, messages and scheduled jobs',
          positionals: pathPositional,
          options: {
            ...stateOptions,
            agent: { type: 'string', aliases: ['instance'], description: 'Instance name, .sqlite file name or absolute file path to show' },
            limit: { type: 'integer', min: 1, max: 500, default: 50, description: 'Agents to list (1-500)' },
            messages: { type: 'integer', min: 1, max: 200, default: 50, description: 'Newest messages to show with --agent (1-200)' },
          },
          async run(input, ctx) {
            const t = await cliTarget(input.positionals.path, input.options.host, ctx);
            const { result, text } = await stateText(
              t,
              { agent: input.options.agent, persistTo: input.options['persist-to'], limit: input.options.limit, maxMessages: input.options.messages },
              cliSurface(input.positionals.path, input.options['persist-to']),
              ctx.signal,
            );
            return input.options.json ? jsonResult(result) : { exitCode: 0, stdout: text };
          },
        }),
        trace: cliCommand({
          summary: 'Show recent chat turns: local dev trace store, or deployed agents with --remote',
          description:
            'Without --remote: reads the local dev trace store (cf dev, or legacy wrangler dev) on the project machine. With --remote: reads deployed agents through the '
            + `Workers Observability agent traces API (beta) of the connected Cloudflare account (\`bb think connect\`); ${TRACE_OPT_IN}. `
            + 'Remote turns have no persist_* steps, storage ops or logs; the output lists what is missing.',
          positionals: pathPositional,
          options: {
            ...stateOptions,
            instance: {
              type: 'string',
              aliases: ['agent'],
              description: 'Local: agent instance name. With --remote: agent class, or <Class>/<instance>. Alias: --agent',
            },
            limit: { type: 'integer', min: 1, max: 200, default: 5, description: `Newest turns to show (1-200; with --remote at most ${REMOTE_TRACE_MAX})` },
            remote: { type: 'boolean', description: 'Read deployed agents from the connected Cloudflare account instead of local state' },
            worker: { type: 'string', description: 'With --remote: only this Worker script (service name)' },
            since: { type: 'duration', defaultUnit: 'h', min: 60_000, max: RETENTION_MS, description: 'With --remote: how far back to look (default 1h, at most 7d)' },
          },
          constraints: [
            { kind: 'requires', option: 'worker', needs: ['remote'] },
            { kind: 'requires', option: 'since', needs: ['remote'] },
          ],
          async run(input, ctx) {
            if (input.options.remote) {
              if (input.positionals.path !== undefined || input.options['persist-to'] !== undefined || input.options.host !== undefined) {
                throw new PluginCliError('--remote reads the connected Cloudflare account; it takes no path, --persist-to or --host', {
                  code: 'invalid_arguments',
                  hint: 'Narrow remote turns with --worker, --agent <Class>[/<instance>] and --since.',
                });
              }
              const { result, text } = await remoteTraceText(
                { worker: input.options.worker, agent: input.options.instance, sinceMs: input.options.since ?? HOUR_MS, limit: input.options.limit },
                cliSurface(undefined),
                ctx.signal,
              );
              return input.options.json ? jsonResult(result) : { exitCode: 0, stdout: text };
            }
            const t = await cliTarget(input.positionals.path, input.options.host, ctx);
            const { result, text } = await traceText(
              t,
              { instance: input.options.instance, persistTo: input.options['persist-to'], limit: input.options.limit },
              cliSurface(input.positionals.path, input.options['persist-to']),
              ctx.signal,
            );
            return input.options.json ? jsonResult(result) : { exitCode: 0, stdout: text };
          },
        }),
        docs: cliCommand({
          summary: 'List the bundled Think reference topics, or print one',
          positionals: [{ name: 'topic', description: 'Topic name, for example lifecycle-hooks or api-inventory' }],
          options: { json: commonOptions.json },
          async run(input) {
            const topic = input.positionals.topic;
            if (!topic) {
              const topics = listTopics();
              if (input.options.json) return jsonResult({ topics });
              return { exitCode: 0, stdout: `Think reference topics (bb think docs <topic>):\n${topics.map((t) => `  ${t}`).join('\n')}\n\nCompare with the installed package: bb think docs check\n` };
            }
            const text = readTopic(topic);
            if (text === null) {
              throw new PluginCliError(`unknown topic "${topic}"`, { code: 'topic_not_found', hint: 'Run `bb think docs` to list topics.' });
            }
            return input.options.json ? jsonResult({ topic, text }) : { exitCode: 0, stdout: text };
          },
        }),
        'docs check': cliCommand({
          summary: 'Compare the project\'s installed @cloudflare/think with the version the bundled docs describe',
          positionals: pathPositional,
          options: commonOptions,
          async run(input, ctx) {
            const t = await cliTarget(input.positionals.path, input.options.host, ctx);
            const versions = await call('docsCheck', t, {}, cliSurface(input.positionals.path), ctx.signal);
            const check = checkDocs(versions.installedVersion);
            if (input.options.json) return jsonResult({ ...versions, check });
            return { exitCode: 0, stdout: formatDocsCheck(check, versions.declaredVersion, versions.path) };
          },
        }),
        connect: cliCommand({
          summary: 'Connect a Cloudflare API token (for CI; most people use `bb think login`), or show how to add Cloudflare\'s MCP servers with --mcp',
          description:
            `\`${LOGIN_COMMAND}\` is the usual way to connect. This command stores an API token instead, for CI and headless servers: it verifies the token, picks the account and stores both on this bb server. The token is never printed. Create a read-only, account-scoped token at ${TOKEN_DASHBOARD_URL}.\n`
            + `Minimum permissions per command:\n${permissionsText()}\n`
            + `Pipe the token from your own terminal: ${CONNECT_COMMAND} [--account <id>]\n`
            + 'When a login is also stored, the login is used unless preferredAuth is token (`bb plugin config cloudflare-think set preferredAuth token`).\n'
            + TOKEN_PARITY_NOTE,
          options: {
            token: { type: 'string', stdin: true, description: 'Cloudflare API token; pipe it with --token-stdin instead of passing it inline' },
            account: { type: 'string', description: 'Account id (32 hex) when the token sees several accounts; required for account tokens (cfat_ or legacy unprefixed account tokens)' },
            mcp: { type: 'boolean', description: `How to add Cloudflare's official MCP server (${MCP_SETTINGS_PATH}, or the bb mcp-gateway commands) and which docs servers this plugin adds itself` },
            json: jsonOption,
          },
          constraints: [
            { kind: 'at-most-one', options: ['token', 'mcp'] },
            { kind: 'requires', option: 'account', needs: ['token'] },
          ],
          async run(input, ctx) {
            if (input.options.mcp) {
              const docsContributed = (await settings.get()).docsMcp;
              return input.options.json
                ? jsonResult({
                    servers: CLOUDFLARE_MCP_SERVERS,
                    settingsPath: MCP_SETTINGS_PATH,
                    enableExperiment: MCP_GATEWAY_EXPERIMENT,
                    commands: mcpCommands(),
                    contributed: docsContributed ? DOCS_MCP_SERVERS.map((server) => server.slug) : [],
                  })
                : { exitCode: 0, stdout: mcpGuide({ docsContributed }) };
            }
            const token = input.options.token?.trim();
            if (!token) {
              if (input.options.json) {
                throw new PluginCliError('no token given', {
                  code: 'token_required',
                  hint: `Create a read-only token at ${TOKEN_DASHBOARD_URL} (${PERMISSION_ROWS.map((row) => `${row.command}: ${row.permission}`).join('; ')}), then run \`${CONNECT_COMMAND}\`.`,
                });
              }
              return { exitCode: 1, stdout: formatConnectGuide(), stderr: 'no token given: pipe one in with --token-stdin (see above)\n' };
            }
            const surface = cliSurface(undefined);
            const view = await remote(surface, async () => {
              const client = new CloudflareClient({ token, fetch: deps.fetch, sleep: deps.sleep });
              const resolved = await resolveConnect(client, { account: input.options.account, signal: ctx.signal });
              await settings.experimental_set({ apiToken: token, accountId: resolved.account.id, accountName: resolved.account.name ?? '' });
              const values = await settings.get();
              const hasLogin = readGrant(values.oauthGrant) !== null;
              const preferred = values.preferredAuth === 'token' ? 'token' : 'login';
              const notes = [...resolved.warnings];
              if (hasLogin && preferred === 'login') {
                notes.push('A login is also stored and stays in use for remote commands. To use this token instead: `bb plugin config cloudflare-think set preferredAuth token` (or `bb think logout`).');
              }
              return describeConnection(
                { client, method: 'token', accountId: resolved.account.id, accountName: resolved.account.name, stored: { login: hasLogin, token: true }, preferred: 'token', login: null },
                { signal: ctx.signal, verified: resolved.token, notes },
              );
            });
            if (input.options.json) return jsonResult(view);
            return { exitCode: 0, stdout: `Connected.\n${formatConnection(view)}` };
          },
        }),
        'connect status': cliCommand({
          summary: 'Show the Cloudflare connection: which method is active (login or API token), account, granted scopes, expiry and what it can read (never a token)',
          options: { json: jsonOption },
          async run(input, ctx) {
            const surface = cliSurface(undefined);
            const view = await remote(surface, async () => {
              const conn = await openConnection(settings, deps, session);
              if (conn) return describeConnection(conn, { signal: ctx.signal, whoami: (signal) => session.whoami(signal) });
              const pending = await session.pending();
              return disconnectedView({
                preferred: (await settings.get()).preferredAuth === 'token' ? 'token' : 'login',
                notes: pending ? [`A login is waiting for its code until ${new Date(pending.expiresAt).toISOString()}: ${LOGIN_PASTE_COMMAND}`] : [],
              });
            });
            const exitCode = healthy(view) ? 0 : 1;
            return input.options.json ? { ...jsonResult(view), exitCode } : { exitCode, stdout: formatConnection(view) };
          },
        }),
        disconnect: cliCommand({
          summary: 'Delete the stored Cloudflare API token from this bb server (`bb think logout` removes the login)',
          options: { json: jsonOption },
          async run(input) {
            const values = await settings.get();
            const had = Boolean(values.apiToken);
            const keepAccount = readGrant(values.oauthGrant) !== null;
            await settings.experimental_set({ apiToken: null, ...(keepAccount ? {} : { accountId: null, accountName: null }) });
            if (input.options.json) return jsonResult({ disconnected: had, loginRemains: keepAccount });
            return {
              exitCode: 0,
              stdout: (had
                ? `Disconnected: the token was deleted from this bb server. It is still valid at Cloudflare; revoke it at ${TOKEN_DASHBOARD_URL} if you no longer need it.\n`
                : 'No API token is stored; nothing to remove.\n')
                + (keepAccount ? `The Cloudflare login is still stored and in use; \`bb think logout\` removes it.\n` : ''),
            };
          },
        }),
        login: cliCommand({
          summary: 'Sign in to Cloudflare: prints a link to approve, then `--code` takes the address your browser lands on',
          description:
            'Step 1: `bb think login` prints a Cloudflare authorization link (valid 10 minutes). Open it, sign in and approve.\n'
            + `Step 2: Cloudflare sends your browser to ${PASTE_REDIRECT_URI}, which does not load. That is expected: copy the whole address from the address bar and run\n`
            + `  ${LOGIN_PASTE_COMMAND}\n`
            + 'or pipe it in to keep it out of shell history: `pbpaste | bb think login --code-stdin`. The bare code also works.\n'
            + `Default permissions: ${DEFAULT_SCOPES.join(' ')} (read-only; preselected on Cloudflare's page). --memory adds ${MEMORY_SCOPE}, which every Agent Memory call needs; Cloudflare then preselects nothing, so tick the permissions yourself.\n`
            + 'The tokens are stored as a secret on this bb server (shared by every user, thread and machine of it), refreshed automatically and never printed. A login lasts 30 days. '
            + '`bb think login --account <id>` picks the account of an existing login. `bb think logout` revokes it.',
          options: {
            code: { type: 'string', stdin: true, description: 'The address your browser landed on after approving (or just its code). --code-stdin reads it from stdin' },
            memory: { type: 'boolean', description: `Also request ${MEMORY_SCOPE} (needed by every Agent Memory command)` },
            scopes: { type: 'string', description: `Space- or comma-separated scopes to request instead of the default (${DEFAULT_SCOPES.join(' ')}); offline_access, user:read and account:read are always added` },
            account: { type: 'string', description: 'Account id (32 hex) to use when the login sees several accounts' },
            reregister: { type: 'boolean', description: 'Register a new OAuth client with Cloudflare instead of reusing the cached one (when Cloudflare says the client is invalid)' },
            json: jsonOption,
          },
          constraints: [
            { kind: 'at-most-one', options: ['code', 'memory'] },
            { kind: 'at-most-one', options: ['code', 'scopes'] },
            { kind: 'at-most-one', options: ['code', 'reregister'] },
          ],
          async run(input, ctx) {
            const surface = cliSurface(undefined);
            const requested = input.options.account ? assertAccount(input.options.account) : null;
            if (input.options.code !== undefined) {
              const code = input.options.code.trim();
              // An empty paste must not fall through to starting a new attempt (that would replace the pending one).
              if (code === '') throw new PluginCliError('--code is empty', { code: 'invalid_arguments', hint: `Paste the address Cloudflare sent your browser to: ${LOGIN_PASTE_COMMAND}` });
              const view = await remote(surface, async () => {
                const { account } = await session.finish(code, ctx.signal);
                return afterLogin(requested ?? account, ctx.signal);
              });
              const exitCode = view.accountId ? 0 : 1;
              if (input.options.json) return { ...jsonResult(view), exitCode };
              return { exitCode, stdout: `Logged in to Cloudflare.\n${formatConnection(view)}` };
            }
            const existing = readGrant((await settings.get()).oauthGrant);
            const onlyAccount = requested !== null && existing !== null && !input.options.memory && input.options.scopes === undefined && !input.options.reregister;
            if (onlyAccount) {
              const view = await remote(surface, () => afterLogin(requested, ctx.signal));
              const exitCode = view.accountId ? 0 : 1;
              return input.options.json ? { ...jsonResult(view), exitCode } : { exitCode, stdout: formatConnection(view) };
            }
            let scopes: string[];
            try {
              scopes = input.options.scopes !== undefined ? parseScopes(input.options.scopes) : [...DEFAULT_SCOPES];
            } catch (error) {
              throw new PluginCliError(error instanceof Error ? error.message : String(error), { code: 'invalid_arguments', hint: 'Pass scope ids such as workers-scripts.read, separated by spaces or commas.' });
            }
            if (input.options.memory && !scopes.includes(MEMORY_SCOPE)) scopes.push(MEMORY_SCOPE);
            const start = await remote(surface, () => session.start({ scopes, account: requested, reregister: input.options.reregister, signal: ctx.signal }));
            if (input.options.json) {
              return jsonResult({ authorizeUrl: start.url, redirectUri: start.redirectUri, scopes: start.scopes, expiresAt: new Date(start.expiresAt).toISOString(), replacesLogin: existing !== null });
            }
            return { exitCode: 0, stdout: formatLoginStart(start, { replacesLogin: existing !== null }) };
          },
        }),
        logout: cliCommand({
          summary: 'Revoke the Cloudflare login at Cloudflare and delete it from this bb server',
          options: { json: jsonOption },
          async run(input, ctx) {
            const result = await session.logout(ctx.signal);
            const values = await settings.get();
            const tokenRemains = Boolean(values.apiToken);
            if (result.hadLogin && !tokenRemains) await settings.experimental_set({ accountId: null, accountName: null });
            if (input.options.json) return jsonResult({ loggedOut: result.hadLogin, revoked: result.revoked, detail: result.detail, tokenRemains });
            const lines = !result.hadLogin
              ? ['Not logged in; nothing to remove.']
              : result.revoked
                ? ['Logged out: the login was revoked at Cloudflare and deleted from this bb server.']
                : [`Logged out: the login was deleted from this bb server, but revoking it at Cloudflare failed (${result.detail ?? 'unknown error'}). It expires on its own within 30 days.`];
            if (tokenRemains) lines.push('An API token is still stored and now used by remote commands; `bb think disconnect` removes it.');
            return { exitCode: 0, stdout: `${lines.join('\n')}\n` };
          },
        }),
        deployed: cliCommand({
          summary: 'List deployed Workers whose Durable Object classes look like Think/Agent classes (connected account)',
          description: `Uses the Durable Objects namespaces API. Needs ${PERMISSIONS.deployed}. The class-name heuristic misses agents with other names: use --all.`,
          options: {
            worker: { type: 'string', description: 'Only namespaces of this Worker script' },
            all: { type: 'boolean', description: 'Show every Durable Object namespace, not only agent-like ones' },
            objects: { type: 'boolean', description: 'Also list a sample of object ids per namespace (one request per namespace, at most 20)' },
            json: jsonOption,
          },
          async run(input, ctx) {
            const { result, text } = await deployedText(
              { worker: input.options.worker, all: input.options.all, objects: input.options.objects },
              cliSurface(undefined),
              ctx.signal,
            );
            return input.options.json ? jsonResult(result) : { exitCode: 0, stdout: text };
          },
        }),
        memory: cliCommand({
          summary: 'List Cloudflare Agent Memory namespaces (private beta; read-only)',
          description: `Agent Memory HTTP API, read operations only. Needs ${PERMISSIONS.memory} and an account enrolled in the private beta.`,
          options: { limit: { type: 'integer', min: 1, max: 1000, default: 100, description: 'Namespaces to list' }, json: jsonOption },
          async run(input, ctx) {
            return memoryCli(input.options.json, ctx.signal, ({ client, account }) => listMemoryNamespaces(client, { accountId: account.id, max: input.options.limit, signal: ctx.signal }), formatMemoryNamespaces);
          },
        }),
        'memory profiles': cliCommand({
          summary: 'List the profiles of an Agent Memory namespace',
          positionals: [{ name: 'namespace', required: true, description: 'Namespace name' }],
          options: { limit: { type: 'integer', min: 1, max: 1000, default: 100, description: 'Profiles to list' }, json: jsonOption },
          async run(input, ctx) {
            const namespace = input.positionals.namespace;
            return memoryCli(input.options.json, ctx.signal, ({ client, account }) => listMemoryProfiles(client, { accountId: account.id, namespace, max: input.options.limit, signal: ctx.signal }), (list) => formatMemoryProfiles(namespace, list));
          },
        }),
        'memory list': cliCommand({
          summary: 'List memories (summaries) of an Agent Memory profile',
          positionals: [
            { name: 'namespace', required: true, description: 'Namespace name' },
            { name: 'profile', required: true, description: 'Profile name' },
          ],
          options: {
            session: { type: 'string', description: 'Only memories tagged with this session id' },
            type: { type: 'enum', values: MEMORY_TYPES, description: 'Only this memory type' },
            limit: { type: 'integer', min: 1, max: 500, default: 50, description: 'Memories to list' },
            json: jsonOption,
          },
          async run(input, ctx) {
            const { namespace, profile } = input.positionals;
            return memoryCli(
              input.options.json,
              ctx.signal,
              ({ client, account }) => listMemories(client, { accountId: account.id, namespace, profile, sessionId: input.options.session, type: input.options.type, max: input.options.limit, signal: ctx.signal }),
              (list) => formatMemories(namespace, profile, list),
            );
          },
        }),
        'memory get': cliCommand({
          summary: 'Show one memory with its content',
          positionals: [
            { name: 'namespace', required: true, description: 'Namespace name' },
            { name: 'profile', required: true, description: 'Profile name' },
            { name: 'id', required: true, description: 'Memory id' },
          ],
          options: { json: jsonOption },
          async run(input, ctx) {
            const { namespace, profile, id } = input.positionals;
            return memoryCli(input.options.json, ctx.signal, ({ client, account }) => getMemory(client, { accountId: account.id, namespace, profile, memoryId: id, signal: ctx.signal }), formatMemory);
          },
        }),
        'memory recall': cliCommand({
          summary: 'Ask an Agent Memory profile a question (recall; Cloudflare runs LLM synthesis for it)',
          positionals: [
            { name: 'namespace', required: true, description: 'Namespace name' },
            { name: 'profile', required: true, description: 'Profile name' },
            { name: 'query', required: true, variadic: true, description: 'Question, at most 1 KB' },
          ],
          options: {
            thinking: { type: 'enum', values: ['low', 'medium', 'high'], description: 'Recall thinking level (Cloudflare default: low)' },
            length: { type: 'enum', values: ['short', 'medium', 'long'], description: 'Answer length (Cloudflare default: medium)' },
            json: jsonOption,
          },
          async run(input, ctx) {
            const { namespace, profile } = input.positionals;
            const { result, text } = await recallText(
              { namespace, profile, query: input.positionals.query.join(' '), thinking: input.options.thinking, length: input.options.length },
              cliSurface(undefined),
              ctx.signal,
            );
            return input.options.json ? jsonResult(result) : { exitCode: 0, stdout: text };
          },
        }),
        'memory summary': cliCommand({
          summary: 'Summarize an Agent Memory profile or one session (Cloudflare runs LLM synthesis for it)',
          positionals: [
            { name: 'namespace', required: true, description: 'Namespace name' },
            { name: 'profile', required: true, description: 'Profile name' },
          ],
          options: { session: { type: 'string', description: 'Only this session id' }, json: jsonOption },
          async run(input, ctx) {
            const { namespace, profile } = input.positionals;
            return memoryCli(
              input.options.json,
              ctx.signal,
              ({ client, account }) => summarizeMemory(client, { accountId: account.id, namespace, profile, sessionId: input.options.session, signal: ctx.signal }),
              (summary) => `${summary.summary}\n${summary.truncated ? '[summary truncated]\n' : ''}`,
            );
          },
        }),
      },
    }),
  );

  async function toolTarget(threadId: string, path: string | undefined, signal: AbortSignal) {
    try {
      return await resolveTarget(bb.sdk, { threadId, path, signal });
    } catch (error) {
      if (error instanceof TargetResolutionError) throw new Error(`${error.message}${error.hint ? ` ${error.hint}` : ''}`);
      throw error;
    }
  }

  const pathParam = z.string().max(4096).optional().describe('Project directory; absolute, or relative to the thread environment root. Defaults to the environment root.');
  const persistParam = z.string().max(4096).optional().describe('State directory given to cf dev (or legacy wrangler dev) with --persist-to, relative to the project');

  bb.agents.registerTool({
    name: 'think_doctor',
    description:
      'Check a Cloudflare Think (@cloudflare/think) project for setup problems: package and peer versions, Durable Object bindings and SQLite migrations (cloudflare.config.ts or legacy Wrangler config), removed framework imports, invalid declared schedules. Returns findings with ids, files and fixes.',
    presentation: { label: { pending: 'Checking Think project', completed: 'Checked Think project' } },
    parameters: z.object({ path: pathParam }),
    async execute({ path }, { threadId, signal }) {
      return (await doctorText(await toolTarget(threadId, path, signal), { kind: 'tool' }, signal)).text;
    },
  });

  bb.agents.registerTool({
    name: 'think_state',
    description:
      'Read local dev state of Cloudflare Think agents (cf dev → .cloudflare/state/v3; legacy wrangler dev → .wrangler/state/v3). Without agent: lists Durable Object instances. With agent (instance name or .sqlite file): shows context blocks (memory), the stored transcript with tool calls, scheduled jobs, compactions and task runs. Read-only; safe while the dev server runs.',
    presentation: { label: { pending: 'Reading Think agent state', completed: 'Read Think agent state' } },
    parameters: z.object({
      path: pathParam,
      agent: z.string().min(1).max(4096).optional().describe('Instance name or .sqlite file to show; omit to list agents'),
      persistTo: persistParam,
      limit: z.number().int().min(1).max(500).optional().describe('Agents to list when agent is omitted (default 50)'),
      maxMessages: z.number().int().min(1).max(200).optional().describe('Newest messages to include (default 50)'),
    }),
    async execute({ path, ...opts }, { threadId, signal }) {
      const t = await toolTarget(threadId, path, signal);
      return (await stateText(t, { ...opts, limit: opts.limit ?? 50 }, { kind: 'tool', persistTo: opts.persistTo }, signal)).text;
    },
  });

  bb.agents.registerTool({
    name: 'think_trace',
    description:
      'Show recent chat turns of local Cloudflare Think agents from the local dev trace store (cf dev, or legacy wrangler dev): per-turn timeline, model calls with finish reasons and token usage, tool executions with timings and errors.',
    presentation: { label: { pending: 'Reading Think traces', completed: 'Read Think traces' } },
    parameters: z.object({
      path: pathParam,
      instance: z.string().min(1).max(500).optional().describe('Only turns of this agent instance name'),
      persistTo: persistParam,
      limit: z.number().int().min(1).max(50).optional().describe('Newest turns to show (default 5)'),
    }),
    async execute({ path, instance, persistTo, limit }, { threadId, signal }) {
      const t = await toolTarget(threadId, path, signal);
      return (await traceText(t, { instance, persistTo, limit: limit ?? 5 }, { kind: 'tool', persistTo }, signal)).text;
    },
  });
  // Always registered: a configure() selection only applies when a session starts, so gating would hide the tools
  // for the rest of a thread whose user connects mid-thread. The refusal is cheap and makes no request.
  const notConnectedNote =
    'Until the user connects Cloudflare on this bb server (`bb think login` in their own terminal, or an API token with `bb think connect --token-stdin`), it makes no request and fails with not_connected '
    + 'and instructions to relay. Never ask the user for a code, a redirect address or a token.';

  bb.agents.registerTool({
    name: 'think_remote_trace',
    description:
      'Show recent chat turns of DEPLOYED Cloudflare Think/Agents agents from the connected Cloudflare account (Workers Observability agent traces API, beta): '
      + 'model calls with finish reasons and token usage, tool executions with timings and errors. Lists what the remote API cannot provide (persist steps, storage ops, logs). '
      + notConnectedNote,
    presentation: { label: { pending: 'Reading deployed Think traces', completed: 'Read deployed Think traces' } },
    parameters: z.object({
      worker: z.string().min(1).max(200).optional().describe('Worker script (service) name'),
      agent: z.string().min(1).max(500).optional().describe('Agent class name, or <Class>/<instance>'),
      sinceMinutes: z.number().int().min(1).max(7 * 24 * 60).optional().describe('How far back to look in minutes (default 60, at most 7 days)'),
      limit: z.number().int().min(1).max(20).optional().describe('Newest turns to show (default 5)'),
    }),
    async execute({ worker, agent, sinceMinutes, limit }, { signal }) {
      const opts = { worker, agent, sinceMs: (sinceMinutes ?? 60) * 60_000, limit: limit ?? 5 };
      return (await remoteTraceText(opts, { kind: 'tool' }, signal)).text;
    },
  });

  bb.agents.registerTool({
    name: 'think_deployed',
    description:
      'List deployed Workers in the connected Cloudflare account whose Durable Object classes look like Think/Agent classes (class name and SQLite storage heuristic), '
      + 'with namespace ids and optionally a sample of object ids. '
      + notConnectedNote,
    presentation: { label: { pending: 'Listing deployed Think agents', completed: 'Listed deployed Think agents' } },
    parameters: z.object({
      worker: z.string().min(1).max(200).optional().describe('Only namespaces of this Worker script'),
      all: z.boolean().optional().describe('Show every Durable Object namespace, not only agent-like ones'),
      objects: z.boolean().optional().describe('Include a sample of object ids per namespace'),
    }),
    async execute(opts, { signal }) {
      return (await deployedText(opts, { kind: 'tool' }, signal)).text;
    },
  });

  bb.agents.registerTool({
    name: 'think_memory_recall',
    description:
      'Ask a Cloudflare Agent Memory profile (private beta) a question and get the synthesized answer with the matching memories. Read-only, but Cloudflare runs LLM synthesis for each call. '
      + notConnectedNote,
    presentation: { label: { pending: 'Recalling Agent Memory', completed: 'Recalled Agent Memory' } },
    parameters: z.object({
      namespace: memorySegment(32).describe('Agent Memory namespace name'),
      profile: memorySegment(100).describe('Profile name inside the namespace'),
      query: z.string().min(1).max(1024).describe('Question, at most 1 KB'),
    }),
    async execute(opts, { signal }) {
      return (await recallText(opts, { kind: 'tool' }, signal)).text;
    },
  });
}
