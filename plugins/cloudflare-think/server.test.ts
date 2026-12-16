import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { BbPluginApi, ExperimentalPluginMcpServer, PluginAgentConfigurationContext, PluginCliRegistration, StandardSchemaV1 } from '@get-bb/plugin-sdk';
import { experimental_createHostEntryHarness } from '@get-bb/plugin-sdk/testing/host';
import { createHash } from 'node:crypto';
import type { FetchLike } from './cloudflare.js';
import { fakeCloudflareMcp, SECRET_MARK, type ExecuteOutcome, type ExecuteRequest } from './fake-cloudflare-mcp.js';
import hostEntry, { resolveTarget as resolveHostTarget, TargetError } from './host.js';
import plugin, { createPlugin } from './server.js';

const here = fileURLToPath(new URL('.', import.meta.url));

type RpcHandler = (input: unknown, context: unknown) => unknown;
type RpcRegistration = { contract: Record<string, { input: StandardSchemaV1; output: StandardSchemaV1 }>; handlers: Record<string, RpcHandler> };
type Tool = { name: string; parameters: { parse(value: unknown): unknown }; execute(args: unknown, ctx: unknown): Promise<unknown> };

function makeWorkspace() {
  const base = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'think-server-')));
  const project = join(base, 'env', 'app');
  cpSync(join(here, 'fixtures', 'project-good'), project, { recursive: true });
  cpSync(join(here, 'fixtures', 'wrangler-state'), join(project, '.wrangler', 'state'), { recursive: true });
  mkdirSync(join(project, 'node_modules', '@cloudflare', 'think'), { recursive: true });
  writeFileSync(join(project, 'node_modules', '@cloudflare', 'think', 'package.json'), JSON.stringify({ name: '@cloudflare/think', version: '0.25.2' }));
  mkdirSync(join(base, 'outside'));
  return { base, env: join(base, 'env'), project, outside: join(base, 'outside') };
}

type Descriptor = { type: 'string' | 'boolean' | 'number' | 'select'; options?: string[]; secret?: boolean; default?: unknown; experimental_schema?: StandardSchemaV1 };
const cleanups: (() => Promise<void>)[] = [];
type McpProvider = (context: PluginAgentConfigurationContext) => readonly ExperimentalPluginMcpServer[] | null;

/**
 * Host calls go through the SDK's host-entry harness (the daemon's validation, JSON transport and
 * paths). The SDK's createFakePluginHost would cover the rest, but it needs better-sqlite3, hono and
 * cron-parser, which this plugin does not install; the server-side fake below stays minimal and
 * validates settings like bb does (type, then experimental_schema).
 */
function makeBb(envPath: string, options: { environmentId?: string | null; fetch?: FetchLike; settings?: Record<string, unknown>; now?: number | (() => number) } = {}) {
  const stored: Record<string, unknown> = { ...options.settings };
  const kv = new Map<string, unknown>();
  let cli: PluginCliRegistration | null = null;
  let mcpProvider: McpProvider | null = null;
  const tools = new Map<string, Tool>();
  const hostCalls: { method: string; hostId: string }[] = [];
  const hostTemp = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'think-host-'));
  const harness = experimental_createHostEntryHarness(hostEntry, { experimental_paths: { dataDir: hostTemp, tempDir: hostTemp } });
  cleanups.push(async () => {
    await harness.experimental_dispose();
    rmSync(hostTemp, { recursive: true, force: true });
  });
  let handle: { experimental_set(values: Record<string, unknown>): Promise<Record<string, unknown>> } | null = null;
  const listeners: ((next: Record<string, unknown>, prev: Record<string, unknown>) => void)[] = [];
  let rpc: RpcRegistration | null = null;
  const published: string[] = [];
  const bb = {
    rpc: {
      register: (contract: Record<string, { input: StandardSchemaV1; output: StandardSchemaV1 }>, handlers: Record<string, RpcHandler>) => {
        assert.equal(rpc, null, 'one rpc contract');
        rpc = { contract, handlers };
      },
    },
    realtime: { publish: (channel: string) => { published.push(channel); } },
    hosts: {
      experimental_client: () => ({
        async call(method: Parameters<typeof harness.experimental_call>[0], input: never, options: { hostId: string; signal?: AbortSignal }) {
          hostCalls.push({ method, hostId: options.hostId });
          return harness.experimental_call(method, input, { signal: options.signal });
        },
      }),
    },
    cli: { register: (registration: PluginCliRegistration) => { cli = registration; } },
    storage: {
      kv: {
        get: async (key: string) => structuredClone(kv.get(key)),
        set: async (key: string, value: unknown) => { kv.set(key, JSON.parse(JSON.stringify(value))); },
        delete: async (key: string) => { kv.delete(key); },
        list: async (prefix = '') => [...kv.keys()].filter((key) => key.startsWith(prefix)),
      },
    },
    agents: {
      registerTool: (tool: Tool) => { tools.set(tool.name, tool); },
      experimental_contributeMcpServers: (provider: McpProvider) => {
        assert.equal(mcpProvider, null, 'one MCP provider per factory');
        mcpProvider = provider;
      },
    },
    settings: {
      define: (descriptors: Record<string, Descriptor>) => {
        const snapshot = () => Object.fromEntries(Object.entries(descriptors).map(([key, d]) => [key, stored[key] ?? d.default]));
        const settingsHandle = {
          get: async () => snapshot(),
          experimental_set: async (values: Record<string, unknown>) => {
            for (const [key, value] of Object.entries(values)) {
              const descriptor = descriptors[key];
              assert.ok(descriptor, `undefined setting ${key}`);
              if (value === null) continue;
              if (descriptor.type === 'select') assert.ok(descriptor.options?.includes(value as string), `setting ${key} must be one of ${descriptor.options}`);
              else assert.equal(typeof value, descriptor.type, `setting ${key} must be a ${descriptor.type}`);
              if (descriptor.secret) assert.ok(!String(value).includes('\n'), `secret setting ${key} must be one line`);
              const checked = descriptor.experimental_schema?.['~standard'].validate(value);
              assert.ok(!(checked instanceof Promise), 'experimental_schema must validate synchronously');
              assert.equal(checked?.issues, undefined, `setting ${key} rejected by its schema`);
            }
            const prev = snapshot();
            for (const [key, value] of Object.entries(values)) {
              if (value === null) delete stored[key];
              else stored[key] = value;
            }
            const next = snapshot();
            for (const listener of listeners) listener(next, prev);
            return next;
          },
          onChange: (listener: (next: Record<string, unknown>, prev: Record<string, unknown>) => void) => { listeners.push(listener); },
        };
        handle = settingsHandle;
        return settingsHandle;
      },
    },
    sdk: {
      threads: { get: async () => ({ environmentId: options.environmentId === undefined ? 'env_1' : options.environmentId }) },
      environments: { get: async () => ({ hostId: 'host_env', path: envPath, additionalPaths: [] }) },
      system: { config: async () => ({ primaryHostId: 'host_primary' }) },
    },
  };
  const factory = options.fetch ? createPlugin({ fetch: options.fetch, sleep: async () => undefined, now: () => (typeof options.now === 'function' ? options.now() : options.now ?? Date.now()) }) : plugin;
  factory(bb as unknown as BbPluginApi);
  assert.ok(cli, 'cli registered');
  const registration: PluginCliRegistration = cli;
  assert.ok(rpc, 'rpc registered');
  const registered: RpcRegistration = rpc;
  /** Like bb's rpc route: validate input, call, validate output, strict JSON round trip. */
  const callRpc = async (method: string, input: unknown = null, caller: { kind: 'client' } | { kind: 'plugin'; pluginId: string } = { kind: 'client' }) => {
    const entry = registered.contract[method];
    assert.ok(entry, `rpc ${method} declared`);
    const parsedInput = await entry.input['~standard'].validate(input);
    if (parsedInput.issues) throw new Error(`invalid input for ${method}: ${JSON.stringify(parsedInput.issues)}`);
    const handler = registered.handlers[method]!;
    const result = await handler(parsedInput.value, { experimental_caller: caller, experimental_user: { id: 'usr_1' }, experimental_signal: new AbortController().signal });
    const parsedOutput = await entry.output['~standard'].validate(result);
    if (parsedOutput.issues) throw new Error(`invalid output for ${method}: ${JSON.stringify(parsedOutput.issues)}`);
    const text = JSON.stringify(parsedOutput.value);
    rpcResponses.push(text);
    return JSON.parse(text);
  };
  const rpcResponses: string[] = [];
  return {
    stored,
    kv,
    hostCalls,
    published,
    callRpc,
    rpcResponses,
    run: (argv: string[], ctx: { cwd?: string; threadId?: string } = {}) => Promise.resolve(registration.run(argv, ctx)),
    tool: async (name: string, args: unknown) => {
      const tool = tools.get(name);
      assert.ok(tool, `tool ${name} registered`);
      return tool.execute(tool.parameters.parse(args), { threadId: 'thr_1', projectId: 'proj_1', signal: new AbortController().signal });
    },
    toolNames: [...tools.keys()],
    mcpServers: (providerId = 'claude-code') => {
      assert.ok(mcpProvider, 'MCP provider registered');
      const context = { pluginMetadata: {}, thread: { id: 'thr_1', title: null }, provider: { id: providerId } } as unknown as PluginAgentConfigurationContext;
      return mcpProvider(context);
    },
    setSettings: (values: Record<string, unknown>) => {
      assert.ok(handle, 'settings defined');
      return handle.experimental_set(values);
    },
  };
}

after(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

test('doctor runs on the thread environment host and reports a clean project', async () => {
  const ws = makeWorkspace();
  try {
    const bb = makeBb(ws.env);
    const result = await bb.run(['doctor'], { cwd: ws.project, threadId: 'thr_1' });
    assert.equal(result.exitCode, 0, result.stderr);
    assert.match(result.stdout ?? '', /Think doctor: .*app/);
    assert.match(result.stdout ?? '', /\n0 errors, /);
    assert.deepEqual(bb.hostCalls, [{ method: 'doctor', hostId: 'host_env' }]);
    const asJson = await bb.run(['doctor', ws.project, '--json'], { threadId: 'thr_1' });
    assert.equal(JSON.parse(asJson.stdout ?? '').projectKind, 'think');
  } finally {
    rmSync(ws.base, { recursive: true, force: true });
  }
});

test('state lists agents, then shows one agent by instance name', async () => {
  const ws = makeWorkspace();
  try {
    const bb = makeBb(ws.env);
    const list = await bb.run(['state', 'app'], { cwd: ws.env, threadId: 'thr_1' });
    assert.equal(list.exitCode, 0, list.stderr);
    assert.match(list.stdout ?? '', /p2 {2}ProtoAgent {2}think/);
    const agent = await bb.run(['state', '--agent', 'p2'], { cwd: ws.project, threadId: 'thr_1' });
    assert.equal(agent.exitCode, 0, agent.stderr);
    assert.match(agent.stdout ?? '', /memory .*\n\s+User likes tea\./);
    assert.match(agent.stdout ?? '', /tool set_context · output-available/);
    assert.match(agent.stdout ?? '', /hourlyDigest · interval 'every 1 hour'/);
    const missing = await bb.run(['state', '--agent', 'nope', '--json'], { cwd: ws.project, threadId: 'thr_1' });
    assert.equal(missing.exitCode, 1);
    const envelope = JSON.parse(missing.stdout ?? '').error;
    assert.equal(envelope.code, 'agent_not_found');
    assert.match(envelope.message, /^no agent "nope"/);
    assert.match(envelope.hint, /bb think state` without --agent/);
    const human = await bb.run(['state', '--agent', 'nope'], { cwd: ws.project, threadId: 'thr_1' });
    assert.equal(human.exitCode, 1);
    assert.match(human.stderr ?? '', /no agent "nope"/);
  } finally {
    rmSync(ws.base, { recursive: true, force: true });
  }
});

test('trace shows the recorded turn with model and tool calls', async () => {
  const ws = makeWorkspace();
  try {
    const bb = makeBb(ws.env);
    const result = await bb.run(['trace', '--instance', 'p2'], { cwd: ws.project, threadId: 'thr_1' });
    assert.equal(result.exitCode, 0, result.stderr);
    assert.match(result.stdout ?? '', /showing 1 of 1/);
    assert.match(result.stdout ?? '', /tool set_context · \d+ms · ok/);
    assert.match(result.stdout ?? '', /persist_chat_result/);
    const none = await bb.run(['trace', '--instance', 'other', '--json'], { cwd: ws.project, threadId: 'thr_1' });
    assert.equal(JSON.parse(none.stdout ?? '').totalTurns, 0);
  } finally {
    rmSync(ws.base, { recursive: true, force: true });
  }
});

test('docs lists topics, prints a topic and checks the installed version', async () => {
  const ws = makeWorkspace();
  try {
    const bb = makeBb(ws.env);
    const list = await bb.run(['docs']);
    assert.match(list.stdout ?? '', /lifecycle-hooks/);
    const topic = await bb.run(['docs', 'lifecycle-hooks']);
    assert.equal(topic.exitCode, 0);
    assert.ok((topic.stdout ?? '').length > 200);
    const unknown = await bb.run(['docs', 'no-such-topic']);
    assert.equal(unknown.exitCode, 1);
    const check = await bb.run(['docs', 'check'], { cwd: ws.project, threadId: 'thr_1' });
    assert.equal(check.exitCode, 0, check.stderr);
    assert.match(check.stdout ?? '', /installed: 0\.25\.2\nstatus: current/);
  } finally {
    rmSync(ws.base, { recursive: true, force: true });
  }
});

test('paths outside the environment and working directory are refused', async () => {
  const ws = makeWorkspace();
  try {
    const bb = makeBb(ws.env);
    const result = await bb.run(['doctor', ws.outside, '--json'], { cwd: ws.project, threadId: 'thr_1' });
    assert.equal(result.exitCode, 1);
    assert.equal(JSON.parse(result.stdout ?? '').error.code, 'target_unresolved');
    assert.equal(bb.hostCalls.length, 0);
    const persist = await bb.run(['state', '--persist-to', ws.outside, '--json'], { cwd: ws.project, threadId: 'thr_1' });
    assert.equal(persist.exitCode, 1);
    assert.equal(JSON.parse(persist.stdout ?? '').error.code, 'outside_root');
    const missingPersist = await bb.run(['state', '--persist-to', '../../outside/nope', '--json'], { cwd: ws.project, threadId: 'thr_1' });
    assert.equal(JSON.parse(missingPersist.stdout ?? '').error.code, 'outside_root');
    const file = await bb.run(['doctor', join(ws.project, 'package.json'), '--json'], { cwd: ws.project, threadId: 'thr_1' });
    assert.equal(file.exitCode, 1);
    assert.equal(JSON.parse(file.stdout ?? '').error.code, 'not_directory');
  } finally {
    rmSync(ws.base, { recursive: true, force: true });
  }
});

test('the host refuses a symlink that escapes the root', () => {
  const ws = makeWorkspace();
  try {
    symlinkSync(ws.outside, join(ws.project, 'link'));
    assert.throws(() => resolveHostTarget(join(ws.project, 'link'), ws.env), TargetError);
    assert.throws(() => resolveHostTarget(join(ws.project, 'package.json'), ws.env), /not a directory/);
    assert.equal(resolveHostTarget(ws.project, ws.env), ws.project);
  } finally {
    rmSync(ws.base, { recursive: true, force: true });
  }
});

test('without a thread the primary host and the working directory are used', async () => {
  const ws = makeWorkspace();
  try {
    const bb = makeBb(ws.env);
    const result = await bb.run(['state'], { cwd: ws.project });
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(bb.hostCalls, [{ method: 'listAgents', hostId: 'host_primary' }]);
    const empty = await bb.run(['state'], { cwd: ws.outside });
    assert.match(empty.stdout ?? '', new RegExp(`No local dev state under ${ws.outside}/\\.cloudflare/state or ${ws.outside}/\\.wrangler/state\\.`));
    assert.match(empty.stdout ?? '', /Run `cf dev`/);
    assert.match(empty.stdout ?? '', /or pass --persist-to/);
    mkdirSync(join(ws.outside, 'dev-state'));
    const persisted = await bb.run(['state', '--persist-to', 'dev-state'], { cwd: ws.outside });
    assert.match(persisted.stdout ?? '', new RegExp(`No local dev state under ${ws.outside}/dev-state\\.`));
    assert.match(persisted.stdout ?? '', /with that directory/);
    const trace = await bb.run(['trace', '--persist-to', 'dev-state'], { cwd: ws.outside });
    assert.match(trace.stdout ?? '', new RegExp(`No local dev state under ${ws.outside}/dev-state\\.`));
    const missingAgent = await bb.run(['state', '--agent', 'p2', '--json'], { cwd: ws.outside });
    const envelope = JSON.parse(missingAgent.stdout ?? '').error;
    assert.equal(envelope.code, 'no_state');
    assert.match(envelope.hint, /^Run `cf dev` \(or `wrangler dev` in a legacy Wrangler project\).*or pass --persist-to if the dev server uses one; cf dev writes \.cloudflare\/state\/v3/);
  } finally {
    rmSync(ws.base, { recursive: true, force: true });
  }
});

test('agent tools default to the environment root and return bounded text', async () => {
  const ws = makeWorkspace();
  try {
    const bb = makeBb(ws.project);
    assert.deepEqual(bb.toolNames.sort(), ['think_deployed', 'think_doctor', 'think_memory_recall', 'think_remote_trace', 'think_state', 'think_trace']);
    assert.match(String(await bb.tool('think_doctor', {})), /0 errors/);
    assert.match(String(await bb.tool('think_state', { agent: 'p2', maxMessages: 1 })), /Messages \(2; showing 1 newest/);
    assert.match(String(await bb.tool('think_trace', { limit: 1 })), /set_context/);
    await assert.rejects(bb.tool('think_doctor', { path: ws.outside }), /outside this thread's environment/);
  } finally {
    rmSync(ws.base, { recursive: true, force: true });
  }
});

test('agent tools refuse to read when the thread has no environment directory', async () => {
  const ws = makeWorkspace();
  try {
    const bb = makeBb(ws.project, { environmentId: null });
    await assert.rejects(bb.tool('think_doctor', { path: ws.outside }), /no environment directory/);
    await assert.rejects(bb.tool('think_state', { path: ws.project }), /no environment directory/);
    assert.equal(bb.hostCalls.length, 0);
  } finally {
    rmSync(ws.base, { recursive: true, force: true });
  }
});

test('agent tool output gives tool hints, not CLI flags, and think_state takes a limit', async () => {
  const ws = makeWorkspace();
  try {
    const classDir = join(ws.project, '.wrangler', 'state', 'v3', 'do', 'think-proto-ProtoAgent');
    const [db] = readdirSync(classDir).filter((name) => name.endsWith('.sqlite'));
    cpSync(join(classDir, db!), join(classDir, `${'0'.repeat(64)}.sqlite`));
    const bb = makeBb(ws.project);
    const list = String(await bb.tool('think_state', { limit: 1 }));
    assert.match(list, /2 total/);
    assert.match(list, /call think_state with a larger limit/);
    assert.match(list, /calling think_state with agent set/);
    assert.doesNotMatch(list, /--limit|--json|bb think/);
    await assert.rejects(bb.tool('think_state', { agent: 'nope' }), (error: Error) => {
      assert.match(error.message, /no agent "nope".*Call think_state without agent/);
      assert.doesNotMatch(error.message, /think:|--agent/);
      return true;
    });
    const cli = await bb.run(['state', 'app'], { cwd: ws.env, threadId: 'thr_1' });
    assert.match(cli.stdout ?? '', /Show one with `bb think state app --agent <instance>`/);
  } finally {
    rmSync(ws.base, { recursive: true, force: true });
  }
});

// ---- Cloudflare connection (mocked fetch; every remote contract is UNVERIFIED-LIVE)

const TOKEN = 'cfut_SECRETsecretSECRETsecret0123456789abcdef';
const ACCOUNT = '023e105f4ecef8ad9ca31a8372d0c353';
const NOW = 1765530005000;
const accountPath = `/accounts/${ACCOUNT}`;

function cfFixture(name: string): unknown {
  return JSON.parse(readFileSync(join(here, 'fixtures', 'cloudflare-api', name), 'utf8'));
}

type Reply = { status?: number; body?: unknown };

function mockFetch(routes: Record<string, Reply[]>) {
  const calls: { key: string; url: URL; auth: string | null }[] = [];
  const fetch: FetchLike = async (input, init) => {
    const url = new URL(input);
    const key = `${init.method ?? 'GET'} ${url.pathname.replace('/client/v4', '')}`;
    calls.push({ key, url, auth: new Headers(init.headers).get('authorization') });
    const queue = routes[key];
    if (!queue || queue.length === 0) throw new Error(`unexpected request ${key}`);
    const reply = queue.length > 1 ? queue.shift()! : queue[0]!;
    return new Response(JSON.stringify(reply.body), { status: reply.status ?? 200, headers: { 'content-type': 'application/json' } });
  };
  return { fetch, calls };
}

const probeRoutes = (): Record<string, Reply[]> => ({
  [`GET ${accountPath}/workers/observability/agents/traces`]: [{ body: cfFixture('agent-traces-list.json') }],
  [`GET ${accountPath}/workers/durable_objects/namespaces`]: [{ status: 403, body: cfFixture('error-403-core.json') }],
  [`GET ${accountPath}/agent-memory/namespaces`]: [{ status: 404, body: cfFixture('memory-404.json') }],
});

function noLeak(...texts: (string | undefined)[]) {
  for (const text of texts) assert.ok(!(text ?? '').includes(TOKEN) && !(text ?? '').includes('SECRETsecret'), 'token leaked into output');
}

test('connect without a token explains permissions and the dashboard URL; --mcp prints bb mcp-gateway commands', async () => {
  const { fetch, calls } = mockFetch({});
  const bb = makeBb('/nowhere', { fetch });
  const bare = await bb.run(['connect', '--json']);
  assert.equal(bare.exitCode, 1);
  const error = JSON.parse(bare.stdout ?? '').error;
  assert.equal(error.code, 'token_required');
  assert.match(error.hint, /https:\/\/dash\.cloudflare\.com\/profile\/api-tokens/);
  assert.match(error.hint, /Workers Observability › Read/);
  assert.match(error.hint, /--token-stdin/);
  const human = await bb.run(['connect']);
  assert.equal(human.exitCode, 1);
  assert.match(human.stdout ?? '', /Account › Workers Scripts › Read/);
  assert.match(human.stderr ?? '', /no token given/);
  const mcp = await bb.run(['connect', '--mcp']);
  assert.equal(mcp.exitCode, 0);
  const guide = mcp.stdout ?? '';
  const settingsAt = guide.indexOf('Settings → MCP connections');
  const cliAt = guide.indexOf('bb mcp-gateway add https://mcp.cloudflare.com/mcp');
  assert.ok(settingsAt > 0 && cliAt > settingsAt, 'the Settings UI comes before the terminal commands');
  assert.match(guide, /Settings → Experiments: turn on MCP connections/);
  assert.match(guide, /sign-in card in the thread/);
  assert.match(guide, /bb settings experiment mcpGateway true\n {2}bb mcp-gateway add https:\/\/mcp\.cloudflare\.com\/mcp --name 'Cloudflare API' --slug cloudflare/);
  assert.match(guide, /bb mcp-gateway sign-in cloudflare/);
  assert.match(guide, /this plugin adds them .*while its docsMcp setting is on/);
  assert.match(guide, /cloudflare_agents_docs {2}https:\/\/agents\.cloudflare\.com\/mcp/);
  assert.doesNotMatch(guide, /bb mcp-gateway add https:\/\/docs\.mcp\.cloudflare\.com/, 'contributed docs servers need no gateway entry');
  assert.doesNotMatch(guide, /observability\.mcp\.cloudflare\.com\/mcp --name/);
  const mcpJson = JSON.parse((await bb.run(['connect', '--mcp', '--json'])).stdout ?? '');
  assert.equal(mcpJson.settingsPath, 'Settings → MCP connections');
  assert.deepEqual(mcpJson.contributed, ['cloudflare_agents_docs', 'cloudflare_docs']);
  assert.equal(mcpJson.servers.length, 3);
  assert.equal(calls.length, 0);
  const both = await bb.run(['connect', '--mcp', '--token', TOKEN]);
  assert.equal(both.exitCode, 1);
  noLeak(both.stdout, both.stderr);
});

test('connect verifies the token, requires a choice among several accounts, stores the secret and never prints it', async () => {
  const { fetch, calls } = mockFetch({
    'GET /user/tokens/verify': [{ body: cfFixture('token-verify-user.json') }],
    'GET /accounts': [{ body: cfFixture('accounts-page1.json') }, { body: cfFixture('accounts-page2.json') }, { body: cfFixture('accounts-page1.json') }, { body: cfFixture('accounts-page2.json') }],
    ...probeRoutes(),
  });
  const bb = makeBb('/nowhere', { fetch });
  const ambiguous = await bb.run(['connect', '--token', TOKEN, '--json']);
  assert.equal(ambiguous.exitCode, 1);
  const error = JSON.parse(ambiguous.stdout ?? '').error;
  assert.equal(error.code, 'account_required');
  assert.match(error.hint, /Acme Prod/);
  assert.equal(bb.stored.apiToken, undefined, 'nothing stored before an account is chosen');

  const ok = await bb.run(['connect', '--token', `  ${TOKEN}\n`, '--account', ACCOUNT.toUpperCase()]);
  assert.equal(ok.exitCode, 0, ok.stderr);
  assert.deepEqual([bb.stored.apiToken, bb.stored.accountId, bb.stored.accountName], [TOKEN, ACCOUNT, 'Acme Prod']);
  assert.match(ok.stdout ?? '', /Connected\.\nCloudflare account: Acme Prod \(023e105f4ecef8ad9ca31a8372d0c353\)/);
  assert.match(ok.stdout ?? '', /Token: active \(user token, expires 2027-01-01T00:00:00Z\)/);
  assert.match(ok.stdout ?? '', /trace --remote +yes/);
  assert.match(ok.stdout ?? '', /deployed +NO \(denied\).*needs Account › Workers Scripts › Read/);
  assert.match(ok.stdout ?? '', /memory +unavailable/);
  noLeak(ok.stdout, ok.stderr, ambiguous.stdout, ambiguous.stderr);
  assert.ok(calls.every((call) => call.auth === `Bearer ${TOKEN}`));
});

test('connect status never prints the token, and reports a revoked token without throwing', async () => {
  const { fetch } = mockFetch({ 'GET /user/tokens/verify': [{ body: cfFixture('token-verify-user.json') }], ...probeRoutes() });
  const bb = makeBb('/nowhere', { fetch, settings: { apiToken: TOKEN, accountId: ACCOUNT, accountName: 'Acme Prod' } });
  const human = await bb.run(['connect', 'status']);
  assert.equal(human.exitCode, 0, human.stderr);
  assert.match(human.stdout ?? '', /Cloudflare account: Acme Prod/);
  assert.match(human.stdout ?? '', /shared by every user, thread and machine/);
  const asJson = await bb.run(['connect', 'status', '--json']);
  const view = JSON.parse(asJson.stdout ?? '');
  assert.deepEqual([view.connected, view.accountId, view.token.state], [true, ACCOUNT, 'active']);
  assert.deepEqual(view.capabilities.map((p: { state: string }) => p.state), ['granted', 'denied', 'unavailable']);
  noLeak(human.stdout, human.stderr, asJson.stdout);

  const echoed = { success: false, errors: [{ code: 1000, message: `Invalid API Token ${TOKEN}` }], messages: [], result: null };
  const revoked = makeBb('/nowhere', { fetch: mockFetch({ 'GET /user/tokens/verify': [{ status: 401, body: echoed }] }).fetch, settings: { apiToken: TOKEN, accountId: ACCOUNT } });
  const status = await revoked.run(['connect', 'status']);
  assert.equal(status.exitCode, 1);
  assert.match(status.stdout ?? '', /Token: rejected/);
  assert.match(status.stdout ?? '', /\[redacted\]/);
  noLeak(status.stdout, status.stderr);
});

test('without a connection, remote commands and tools refuse cleanly and make no request', async () => {
  const { fetch, calls } = mockFetch({});
  const bb = makeBb('/nowhere', { fetch });
  const status = await bb.run(['connect', 'status']);
  assert.equal(status.exitCode, 0);
  assert.match(status.stdout ?? '', /^Not connected to Cloudflare\./);
  for (const argv of [['deployed'], ['trace', '--remote'], ['memory'], ['memory', 'recall', 'ns', 'p', 'what?']]) {
    const result = await bb.run([...argv, '--json']);
    assert.equal(result.exitCode, 1, argv.join(' '));
    const error = JSON.parse(result.stdout ?? '').error;
    assert.equal(error.code, 'not_connected', argv.join(' '));
    assert.match(error.hint, /^[^]*?bb think login[^]*bb think connect --token-stdin/);
  }
  for (const [name, args] of [['think_remote_trace', {}], ['think_deployed', {}], ['think_memory_recall', { namespace: 'n', profile: 'p', query: 'q' }]] as const) {
    await assert.rejects(bb.tool(name, args), (error: Error) => {
      assert.match(error.message, /Cloudflare is not connected.*Ask the user to run `bb think login`.*Never ask for the code, the address or a token in chat/);
      return true;
    });
  }
  const disconnect = await bb.run(['disconnect']);
  assert.match(disconnect.stdout ?? '', /No API token is stored; nothing to remove/);
  const logout = await bb.run(['logout']);
  assert.equal(logout.exitCode, 0);
  assert.match(logout.stdout ?? '', /Not logged in; nothing to remove/);
  assert.equal(calls.length, 0);
  const local = await bb.run(['trace', '--worker', 'x']);
  assert.equal(local.exitCode, 1, '--worker needs --remote');
});

test('trace --remote renders deployed turns with the local formatter and lists what the API lacks', async () => {
  const tracesPath = `GET ${accountPath}/workers/observability/agents/traces`;
  const { fetch, calls } = mockFetch({
    [tracesPath]: [{ body: cfFixture('agent-traces-list.json') }],
    [`${tracesPath}/4bf92f3577b34da6a3ce929d0e0e4736/events`]: [{ body: cfFixture('agent-trace-events.json') }],
  });
  const bb = makeBb('/nowhere', { fetch, now: NOW, settings: { apiToken: TOKEN, accountId: ACCOUNT, accountName: 'Acme Prod' } });
  const result = await bb.run(['trace', '--remote', '--worker', 'think-app', '--agent', 'ChatAgent/alice', '--since', '2h', '--limit', '3']);
  assert.equal(result.exitCode, 0, result.stderr);
  const out = result.stdout ?? '';
  assert.match(out, /^Deployed Think turns · Cloudflare account Acme Prod/);
  assert.match(out, /Turns for ChatAgent\/alice: showing 1 of 1/);
  assert.match(out, /ChatAgent\/alice · ok · 4\.2s · @cf\/moonshotai\/kimi-k2\.6 · tokens 1800 in \/ 240 out/);
  assert.match(out, /tool set_context · 300ms · ok/);
  assert.match(out, /Not available from the remote API[^\n]*\n {2}- chat_turn spans/);
  assert.match(out, /persist_\* steps/);
  const query = calls[0]!.url.searchParams;
  assert.deepEqual([query.get('service'), query.get('agent'), query.get('from')], ['think-app', 'ChatAgent', String(NOW - 7_200_000)]);
  noLeak(out, result.stderr);

  const asJson = JSON.parse((await bb.run(['trace', '--remote', '--json'])).stdout ?? '');
  assert.equal(asJson.source, 'agents-traces-api');
  const tool = String(await bb.tool('think_remote_trace', { agent: 'ChatAgent', limit: 1 }));
  assert.match(tool, /tool set_context/);
  assert.doesNotMatch(tool, /--json/);

  const mixed = await bb.run(['trace', '--remote', '--persist-to', 'x', '--json']);
  assert.equal(JSON.parse(mixed.stdout ?? '').error.code, 'invalid_arguments');
});

test('deployed lists agent-like namespaces; 403 maps to the missing permission for the CLI and the tool', async () => {
  const nsPath = `GET ${accountPath}/workers/durable_objects/namespaces`;
  const { fetch } = mockFetch({ [nsPath]: [{ body: cfFixture('do-namespaces.json') }] });
  const bb = makeBb('/nowhere', { fetch, settings: { apiToken: TOKEN, accountId: ACCOUNT } });
  const result = await bb.run(['deployed']);
  assert.equal(result.exitCode, 0, result.stderr);
  assert.match(result.stdout ?? '', /2 agent-like of 3 namespaces/);
  assert.match(result.stdout ?? '', /ChatAgent · worker think-app · SQLite/);
  assert.match(result.stdout ?? '', /bb think trace --remote --worker think-app --agent ChatAgent/);
  assert.match(String(await bb.tool('think_deployed', { all: true })), /RateLimiter · worker .* · not agent-like/);

  const denied = makeBb('/nowhere', { fetch: mockFetch({ [nsPath]: [{ status: 403, body: cfFixture('error-403-core.json') }] }).fetch, settings: { apiToken: TOKEN, accountId: ACCOUNT } });
  const cli = await denied.run(['deployed', '--json']);
  const error = JSON.parse(cli.stdout ?? '').error;
  assert.equal(error.code, 'cloudflare_forbidden');
  assert.match(error.hint, /Workers Scripts › Read/);
  await assert.rejects(denied.tool('think_deployed', {}), /^Error: Cloudflare: .*Workers Scripts › Read/);
});

test('memory reads and recall go through the connection; disconnect deletes the secret', async () => {
  const base = `${accountPath}/agent-memory/namespaces`;
  const { fetch, calls } = mockFetch({
    [`GET ${base}`]: [{ body: cfFixture('memory-namespaces.json') }],
    [`POST ${base}/support/profiles/user%2042/recall`]: [{ body: cfFixture('memory-recall.json') }],
    [`GET ${base}/missing/profiles`]: [{ status: 404, body: cfFixture('memory-404.json') }],
  });
  const bb = makeBb('/nowhere', { fetch, settings: { apiToken: TOKEN, accountId: ACCOUNT } });
  assert.match((await bb.run(['memory'])).stdout ?? '', /support/);
  const recall = await bb.run(['memory', 'recall', 'support', 'user 42', 'drink', 'preference?']);
  assert.equal(recall.exitCode, 0, recall.stderr);
  assert.match(recall.stdout ?? '', /Answer: The user prefers tea over coffee\./);
  assert.match(String(await bb.tool('think_memory_recall', { namespace: 'support', profile: 'user 42', query: 'drink?' })), /prefers tea/);
  assert.equal(calls.filter((c) => c.key.startsWith('POST')).length, 2);
  const missing = await bb.run(['memory', 'profiles', 'missing', '--json']);
  const error = JSON.parse(missing.stdout ?? '').error;
  assert.equal(error.code, 'cloudflare_not_found');
  assert.match(error.hint, /private beta/);

  const gone = await bb.run(['disconnect']);
  assert.match(gone.stdout ?? '', /Disconnected/);
  assert.deepEqual(bb.stored, {});
  noLeak(gone.stdout);
  assert.equal(JSON.parse((await bb.run(['deployed', '--json'])).stdout ?? '').error.code, 'not_connected');
});

test('the sign-in-free docs MCP servers are contributed by url while docsMcp is on, with a stable result', async () => {
  const bb = makeBb('/nowhere');
  await Promise.resolve();
  const servers = bb.mcpServers();
  assert.deepEqual(servers, [
    { name: 'cloudflare_agents_docs', url: 'https://agents.cloudflare.com/mcp' },
    { name: 'cloudflare_docs', url: 'https://docs.mcp.cloudflare.com/mcp' },
  ]);
  assert.equal(bb.mcpServers('codex'), servers, 'same value for every resolution while nothing changed');
  for (const server of servers ?? []) {
    assert.match(server.name, /^[a-zA-Z0-9_-]{1,64}$/);
    assert.ok(!('headers' in server), 'no credentials in headers');
  }
  assert.ok(!(servers ?? []).some((server) => 'url' in server && server.url === 'https://mcp.cloudflare.com/mcp'), 'the OAuth server stays on the MCP gateway');

  await bb.setSettings({ docsMcp: false });
  assert.equal(bb.mcpServers(), null);
  const guide = (await bb.run(['connect', '--mcp'])).stdout ?? '';
  assert.match(guide, /docsMcp setting is off/);
  assert.match(guide, /bb mcp-gateway add https:\/\/docs\.mcp\.cloudflare\.com\/mcp/);
  assert.deepEqual(JSON.parse((await bb.run(['connect', '--mcp', '--json'])).stdout ?? '').contributed, []);
  await bb.setSettings({ docsMcp: null });
  assert.equal(bb.mcpServers(), servers);
});

test('a stored docsMcp=false is read at load', async () => {
  const bb = makeBb('/nowhere', { settings: { docsMcp: false } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(bb.mcpServers(), null);
});

test('remote tools are always registered and their descriptions say they refuse with not_connected', async () => {
  const bb = makeBb('/nowhere', { fetch: mockFetch({}).fetch });
  for (const name of ['think_remote_trace', 'think_deployed', 'think_memory_recall']) assert.ok(bb.toolNames.includes(name), name);
  await assert.rejects(bb.tool('think_deployed', {}), /^Error: not_connected: .*bb think connect --token-stdin/);
  const help = await bb.run(['connect', '--help']);
  assert.match(help.stdout ?? '', /separate from cf's own login \(`cf auth login`, checked with `cf auth whoami`\)/);
  assert.match(help.stdout ?? '', /CLOUDFLARE_API_TOKEN/);
});

test('settings are validated like bb does: the account id schema rejects a malformed id', async () => {
  const bb = makeBb('/nowhere');
  await assert.rejects(bb.setSettings({ accountId: 'not-an-account' }), /rejected by its schema/);
  await assert.rejects(bb.setSettings({ docsMcp: 'yes' }), /must be a boolean/);
  await bb.setSettings({ accountId: ACCOUNT });
  assert.equal(bb.stored.accountId, ACCOUNT);
});

test('an empty remote trace window explains the cf observability opt-in', async () => {
  const empty = { success: true, errors: [], messages: [], result: [], result_info: { count: 0 } };
  const { fetch } = mockFetch({ [`GET ${accountPath}/workers/observability/agents/traces`]: [{ body: empty }] });
  const bb = makeBb('/nowhere', { fetch, now: NOW, settings: { apiToken: TOKEN, accountId: ACCOUNT } });
  const result = await bb.run(['trace', '--remote', '--json']);
  assert.equal(result.exitCode, 0, result.stderr);
  const notes: string[] = JSON.parse(result.stdout ?? '').notes;
  const note = notes.find((n) => n.startsWith('No agent traces'));
  assert.ok(note, notes.join('\n'));
  assert.match(note, /cloudflare\.config\.ts: `worker\.observability: \{ traces: \{ enabled: true \} \}`, then `cf deploy`/);
  assert.match(note, /observability\.agents\.enabled = true.*UNVERIFIED under cf/);
  assert.match(note, /cf observability tail --worker <name>/);
});

// ---------------------------------------------------------------------------------------------
// bb think login / logout against a fake mcp.cloudflare.com

const oneAccount = { success: true, errors: [], messages: [], result: [{ id: ACCOUNT, name: 'Acme Prod' }], result_info: { page: 1, per_page: 50, count: 1, total_count: 1, total_pages: 1 } };

function loginRoutes(request: ExecuteRequest): ExecuteOutcome | undefined {
  if (request.method === 'GET' && request.path === '/accounts') return { envelope: oneAccount };
  if (request.path === `${accountPath}/workers/observability/agents/traces`) return { envelope: cfFixture('agent-traces-list.json') };
  if (request.path === `${accountPath}/workers/observability/agents/traces/4bf92f3577b34da6a3ce929d0e0e4736/events`) return { envelope: cfFixture('agent-trace-events.json') };
  if (request.path === `${accountPath}/workers/durable_objects/namespaces`) {
    return { error: { message: 'Cloudflare API error: 403 Authentication error', apiStatus: 403, missingScope: 'workers-scripts.read' } };
  }
  if (request.path === `${accountPath}/agent-memory/namespaces`) return { error: { message: 'Cloudflare API error: 404 Not found', apiStatus: 404 } };
  return undefined;
}

function noSecret(...texts: (string | undefined)[]) {
  for (const text of texts) assert.ok(!(text ?? '').includes(SECRET_MARK), `a token or code leaked: ${clipForAssert(text)}`);
}

function clipForAssert(text: string | undefined): string {
  const at = (text ?? '').indexOf(SECRET_MARK);
  return (text ?? '').slice(Math.max(0, at - 60), at + 40);
}

async function loggedIn(options: { sse?: boolean; clock?: { now: number } } = {}) {
  const fake = fakeCloudflareMcp({ execute: loginRoutes, sse: options.sse });
  const clock = options.clock ?? { now: NOW };
  const bb = makeBb('/nowhere', { fetch: fake.fetch, now: () => clock.now });
  const start = await bb.run(['login', '--json']);
  assert.equal(start.exitCode, 0, start.stdout);
  const { authorizeUrl } = JSON.parse(start.stdout ?? '');
  const approved = fake.approve(authorizeUrl);
  const finish = await bb.run(['login', '--code', approved.redirect]);
  return { fake, bb, clock, start, finish, approved };
}

test('login prints an authorize link with PKCE S256 and the minimal read scopes; nothing secret is stored outside the secret setting', async () => {
  const fake = fakeCloudflareMcp({ execute: loginRoutes });
  const bb = makeBb('/nowhere', { fetch: fake.fetch, now: NOW });
  const human = await bb.run(['login']);
  assert.equal(human.exitCode, 0, human.stderr);
  const out = human.stdout ?? '';
  assert.match(out, /^Sign in to Cloudflare:/);
  assert.match(out, /https:\/\/mcp\.cloudflare\.com\/authorize\?/);
  assert.match(out, /bb think login --code '<the address Cloudflare sent you to>'/);
  assert.match(out, /--code-stdin/);
  assert.match(out, /Registered this bb server as a public OAuth client/);
  const url = new URL(/https:\/\/mcp\.cloudflare\.com\/authorize\?\S+/.exec(out)![0]);
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(url.searchParams.get('scope'), 'offline_access user:read account:read workers-observability.read workers-scripts.read');
  assert.equal(url.searchParams.get('redirect_uri'), 'http://127.0.0.1:8976/cloudflare-think/callback');
  const pending = bb.kv.get('oauth:pending') as { verifier: string; state: string };
  assert.equal(url.searchParams.get('state'), pending.state);
  assert.equal(url.searchParams.get('code_challenge'), createHash('sha256').update(pending.verifier).digest('base64url'));
  assert.ok(!out.includes(pending.verifier), 'the verifier is never printed');

  const memory = JSON.parse((await bb.run(['login', '--memory', '--json'])).stdout ?? '');
  assert.ok(memory.scopes.includes('agent-memory.write'));
  const custom = JSON.parse((await bb.run(['login', '--scopes', 'workers-scripts.read', '--json'])).stdout ?? '');
  assert.deepEqual(custom.scopes, ['offline_access', 'user:read', 'account:read', 'workers-scripts.read']);
  assert.equal(fake.log.filter((e) => e.endpoint === '/register').length, 1, 'DCR once, then cached');
  assert.equal(bb.stored.oauthGrant, undefined, 'no grant before the code is pasted');
});

test('login --code with the pasted URL exchanges the code, picks the only account and reports scopes and expiry; tokens never leak', async () => {
  const { fake, bb, finish } = await loggedIn();
  assert.equal(finish.exitCode, 0, finish.stdout);
  const out = finish.stdout ?? '';
  assert.match(out, /^Logged in to Cloudflare\.\nCloudflare account: Acme Prod \(023e105f4ecef8ad9ca31a8372d0c353\)/);
  assert.match(out, /Using: Cloudflare login \(OAuth\) · stored: login · preferred: login/);
  assert.match(out, /Login: active as dev@example\.com/);
  assert.match(out, /scopes granted: offline_access user:read account:read workers-observability\.read workers-scripts\.read/);
  assert.match(out, /access token expires 2025-12-12T10:00:05\.000Z \(refreshed automatically\) · login expires 2026-01-11T09:00:05\.000Z/);
  assert.match(out, /trace --remote +yes/);
  assert.match(out, /deployed +NO \(denied\) · HTTP 403 · needs scope workers-scripts\.read/);
  assert.equal(bb.stored.accountId, ACCOUNT);
  assert.equal(bb.kv.has('oauth:pending'), false, 'single use');
  noSecret(out, JSON.stringify([...bb.kv.values()]));
  assert.ok(String(bb.stored.oauthGrant).includes(SECRET_MARK), 'tokens live only in the secret setting');

  // Every MCP request carries the bearer token and the protocol header; execute gets { code, truncate: false }.
  const mcpCalls = fake.log.filter((e) => e.endpoint === '/mcp');
  assert.ok(mcpCalls.every((e) => e.headers?.['mcp-protocol-version'] === '2025-06-18' && e.auth?.startsWith('Bearer at')));
  const execute = mcpCalls.find((e) => e.tool === 'execute')!;
  assert.deepEqual(Object.keys(execute.args as object).sort(), ['code', 'truncate']);
  assert.equal(fake.log.filter((e) => e.endpoint !== '/mcp' && e.endpoint !== '/register' && e.endpoint !== '/token').length, 0, 'nothing goes to api.cloudflare.com');

  const status = await bb.run(['connect', 'status', '--json']);
  assert.equal(status.exitCode, 0);
  const view = JSON.parse(status.stdout ?? '');
  assert.equal(view.method, 'login');
  assert.equal(view.login.state, 'active');
  assert.equal(view.login.client, 'clie…');
  assert.deepEqual(view.stored, { login: true, token: false });
  noSecret(status.stdout);

  const trace = await bb.run(['trace', '--remote', '--worker', 'think-app', '--since', '2h']);
  assert.equal(trace.exitCode, 0, trace.stdout);
  assert.match(trace.stdout ?? '', /^Deployed Think turns · Cloudflare account Acme Prod/);
  const tool = await bb.tool('think_remote_trace', { worker: 'think-app', since: '2h' });
  noSecret(trace.stdout, JSON.stringify(tool));

  const deployed = await bb.run(['deployed', '--json']);
  assert.equal(deployed.exitCode, 1);
  const error = JSON.parse(deployed.stdout ?? '').error;
  assert.match(`${error.message} ${error.hint}`, /workers-scripts\.read/);
  assert.match(error.hint, /bb think login/);
  noSecret(deployed.stdout);
});

test('a bare pasted code works over SSE replies; the stdin form takes the same input', async () => {
  const fake = fakeCloudflareMcp({ execute: loginRoutes, sse: true });
  const bb = makeBb('/nowhere', { fetch: fake.fetch, now: NOW });
  const { authorizeUrl } = JSON.parse((await bb.run(['login', '--json'])).stdout ?? '');
  const { code } = fake.approve(authorizeUrl);
  const finish = await bb.run(['login', '--code', code, '--json']);
  assert.equal(finish.exitCode, 0, finish.stdout);
  const view = JSON.parse(finish.stdout ?? '');
  assert.equal(view.accountId, ACCOUNT);
  assert.equal(view.login.identity, 'dev@example.com');
  noSecret(finish.stdout);
});

test('a URL from another attempt, a bogus code, or no pending login are refused cleanly without leaking the code', async () => {
  const fake = fakeCloudflareMcp({ execute: loginRoutes });
  const bb = makeBb('/nowhere', { fetch: fake.fetch, now: NOW });
  const none = await bb.run(['login', '--code', 'bogus-code-SECRETsecret', '--json']);
  assert.equal(none.exitCode, 1);
  const noneError = JSON.parse(none.stdout ?? '').error;
  assert.match(noneError.message, /no login is waiting for a code/);
  assert.match(noneError.hint, /bb think login/);
  noSecret(none.stdout);

  const first = JSON.parse((await bb.run(['login', '--json'])).stdout ?? '');
  const pendingBefore = JSON.stringify(bb.kv.get('oauth:pending'));
  const empty = await bb.run(['login', '--code', '  ', '--json']);
  assert.equal(empty.exitCode, 1, 'an empty paste is an error, not a new attempt');
  assert.equal(JSON.stringify(bb.kv.get('oauth:pending')), pendingBefore, 'the pending attempt survives an empty paste');
  const noState = await bb.run(['login', '--code', 'http://127.0.0.1:8976/cloudflare-think/callback?code=abcdefgh-SECRETsecret', '--json']);
  assert.match(JSON.parse(noState.stdout ?? '').error.message, /no state parameter/);
  noSecret(noState.stdout);
  const old = fake.approve(first.authorizeUrl);
  await bb.run(['login', '--json']);
  const mismatch = await bb.run(['login', '--code', old.redirect, '--json']);
  assert.equal(mismatch.exitCode, 1);
  assert.match(JSON.parse(mismatch.stdout ?? '').error.message, /different login attempt \(state mismatch\)/);
  noSecret(mismatch.stdout);

  const bogus = await bb.run(['login', '--code', 'bogus-SECRETsecret-code']);
  assert.equal(bogus.exitCode, 1);
  assert.match(bogus.stderr ?? bogus.stdout ?? '', /code exchange refused: invalid_grant/);
  noSecret(bogus.stdout, bogus.stderr);
  assert.equal(bb.stored.oauthGrant, undefined);

  const denied = await bb.run(['login', '--json']);
  const state = new URL(JSON.parse(denied.stdout ?? '').authorizeUrl).searchParams.get('state');
  const cancel = await bb.run(['login', '--code', `http://127.0.0.1:8976/cloudflare-think/callback?error=access_denied&state=${state}`, '--json']);
  assert.match(JSON.parse(cancel.stdout ?? '').error.message, /cancelled on Cloudflare's consent page/);
  assert.equal(bb.kv.has('oauth:pending'), false);
});

test('an access token the server rejects is refreshed once and the refresh token rotates; an expired login asks for bb think login', async () => {
  const { fake, bb } = await loggedIn();
  const before = JSON.parse(String(bb.stored.oauthGrant));
  fake.expireAccess();
  const trace = await bb.run(['trace', '--remote', '--worker', 'think-app', '--since', '2h']);
  assert.equal(trace.exitCode, 0, trace.stdout);
  const after = JSON.parse(String(bb.stored.oauthGrant));
  assert.notEqual(after.accessToken, before.accessToken);
  assert.notEqual(after.refreshToken, before.refreshToken);
  assert.equal(fake.log.filter((e) => e.form?.grant_type === 'refresh_token').length, 1);

  fake.revokeAll();
  const dead = await bb.run(['deployed', '--json']);
  assert.equal(dead.exitCode, 1);
  const error = JSON.parse(dead.stdout ?? '').error;
  assert.match(error.hint, /Run `bb think login` again|bb think login/);
  noSecret(dead.stdout);
  assert.equal(bb.stored.oauthGrant, undefined, 'a dead grant is cleared');
  await assert.rejects(bb.tool('think_deployed', {}), /not_connected: .*bb think login/);
});

test('the access token is refreshed before it expires (no 401 round trip)', async () => {
  const clock = { now: NOW };
  const { fake, bb } = await loggedIn({ clock });
  clock.now += 3600_000;
  const status = await bb.run(['connect', 'status', '--json']);
  assert.equal(status.exitCode, 0, status.stdout);
  assert.equal(fake.log.filter((e) => e.form?.grant_type === 'refresh_token').length, 1);
  assert.equal(fake.log.filter((e) => e.endpoint === '/mcp' && e.auth === `Bearer ${fake.issued[0]!.access}` && fake.log.indexOf(e) > fake.log.findIndex((x) => x.form?.grant_type === 'refresh_token')).length, 0);
});

test('logout revokes the grant at Cloudflare and clears it; the token method remains independent', async () => {
  const { fake, bb } = await loggedIn();
  const out = await bb.run(['logout']);
  assert.equal(out.exitCode, 0);
  assert.match(out.stdout ?? '', /^Logged out: the login was revoked at Cloudflare and deleted from this bb server\./);
  assert.deepEqual(fake.log.filter((e) => e.form?.token).map((e) => e.form?.token_type_hint), ['refresh_token', 'access_token']);
  assert.ok(fake.issued.every((g) => g.revoked));
  assert.equal(bb.stored.oauthGrant, undefined);
  assert.equal(bb.stored.accountId, undefined, 'no credential left, so the account goes too');
  noSecret(out.stdout);
  const status = await bb.run(['connect', 'status']);
  assert.match(status.stdout ?? '', /^Not connected to Cloudflare\./);
});

test('with both stored, the login is used unless preferredAuth is token', async () => {
  const fake = fakeCloudflareMcp({ execute: loginRoutes });
  const api = mockFetch({ ...probeRoutes(), [`GET ${accountPath}/tokens/verify`]: [{ body: cfFixture('token-verify-account.json') }] });
  const fetch: FetchLike = (input, init) => (new URL(input).hostname === 'mcp.cloudflare.com' ? fake.fetch(input, init) : api.fetch(input, init));
  const bb = makeBb('/nowhere', { fetch, now: NOW, settings: { apiToken: TOKEN, accountId: ACCOUNT, accountName: 'Acme Prod' } });
  const { authorizeUrl } = JSON.parse((await bb.run(['login', '--json'])).stdout ?? '');
  const finish = await bb.run(['login', '--code', fake.approve(authorizeUrl).redirect, '--json']);
  assert.equal(JSON.parse(finish.stdout ?? '').method, 'login');
  assert.equal(api.calls.length, 0, 'the token is not used while the login is preferred');
  await bb.setSettings({ preferredAuth: 'token' });
  const status = JSON.parse((await bb.run(['connect', 'status', '--json'])).stdout ?? '');
  assert.equal(status.method, 'token');
  assert.deepEqual(status.stored, { login: true, token: true });
  assert.ok(api.calls.length > 0);
  noLeak(JSON.stringify(status));
  const disconnect = await bb.run(['disconnect']);
  assert.match(disconnect.stdout ?? '', /The Cloudflare login is still stored and in use/);
  assert.equal(bb.stored.accountId, ACCOUNT, 'the login keeps the account');
});

// ---------------------------------------------------------------------------------------------
// Settings page RPC: the same connection ops as the CLI, secret-free responses

test('rpc login.start/finish use the CLI login path: the same pending attempt and stored grant; no secret in any response', async () => {
  const fake = fakeCloudflareMcp({ execute: loginRoutes });
  const bb = makeBb('/nowhere', { fetch: fake.fetch, now: NOW });
  assert.deepEqual(await bb.callRpc('connection.get'), { rows: [], preferred: 'login', pendingLogin: null });

  const start = await bb.callRpc('login.start', { memory: true });
  assert.equal(start.ok, true);
  assert.deepEqual(Object.keys(start).sort(), ['authorizeUrl', 'expiresAt', 'ok', 'redirectUri', 'replacesLogin', 'scopes']);
  const url = new URL(start.authorizeUrl);
  const pending = bb.kv.get('oauth:pending') as { verifier: string; state: string; scopes: string[] };
  assert.equal(url.searchParams.get('state'), pending.state, 'the pending attempt lives in plugin kv, as for `bb think login`');
  assert.equal(url.searchParams.get('code_challenge'), createHash('sha256').update(pending.verifier).digest('base64url'));
  assert.ok(pending.scopes.includes('agent-memory.write'));
  assert.equal(start.redirectUri, 'http://127.0.0.1:8976/cloudflare-think/callback');
  assert.deepEqual((await bb.callRpc('connection.get')).pendingLogin, { expiresAt: NOW + 600_000, memory: true });

  // The CLI finishes an attempt the page started: one code path, one pending slot.
  const approved = fake.approve(start.authorizeUrl);
  const cli = await bb.run(['login', '--code', approved.redirect, '--json']);
  assert.equal(cli.exitCode, 0, cli.stdout);
  assert.ok(String(bb.stored.oauthGrant).includes(SECRET_MARK));

  // And the page finishes an attempt it started.
  const again = await bb.callRpc('login.start', { memory: false });
  assert.equal(again.replacesLogin, true);
  const finish = await bb.callRpc('login.finish', { pasted: fake.approve(again.authorizeUrl).redirect });
  assert.equal(finish.ok, true, JSON.stringify(finish));
  assert.equal(bb.kv.has('oauth:pending'), false, 'single use');
  const [row] = finish.view.rows;
  assert.equal(row.method, 'login');
  assert.equal(row.accountId, ACCOUNT);
  assert.equal(row.accountName, 'Acme Prod');
  assert.equal(row.inUse, true);
  assert.equal(row.preferred, false, 'one method stored: nothing to prefer');
  assert.deepEqual(row.scopes, ['offline_access', 'user:read', 'account:read', 'workers-observability.read', 'workers-scripts.read']);
  assert.equal(row.check.state, 'active');
  assert.equal(row.check.identity, 'dev@example.com');
  assert.deepEqual(row.check.missing, ['workers-scripts.read']);
  assert.ok(bb.published.includes('connection'));

  const check = await bb.callRpc('connection.check', { method: 'login' });
  assert.equal(check.rows[0].check.state, 'active');
  const removed = await bb.callRpc('login.remove');
  assert.equal(removed.revoked, true);
  assert.deepEqual(removed.view.rows, []);
  assert.equal(bb.stored.oauthGrant, undefined);

  for (const text of bb.rpcResponses) {
    noSecret(text);
    for (const secret of [pending.verifier, approved.code]) assert.ok(!text.includes(secret), 'no verifier or code in a response');
  }
});

test('rpc login.finish explains state mismatch, an expired attempt and a refused code without echoing the paste', async () => {
  const clock = { now: NOW };
  const fake = fakeCloudflareMcp({ execute: loginRoutes });
  const bb = makeBb('/nowhere', { fetch: fake.fetch, now: () => clock.now });
  const first = await bb.callRpc('login.start', { memory: false });
  clock.now += 1_000;
  const second = await bb.callRpc('login.start', { memory: false });
  const mismatch = await bb.callRpc('login.finish', { pasted: fake.approve(first.authorizeUrl).redirect });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.error.reason, 'state_mismatch');
  assert.match(mismatch.error.message, /different login attempt/);
  assert.equal(mismatch.pendingExpiresAt, second.expiresAt, 'a mismatch leaves the newest attempt waiting');

  const bogus = await bb.callRpc('login.finish', { pasted: 'bogus-SECRETsecret-code' });
  assert.equal(bogus.error.reason, 'invalid_grant');
  assert.equal(bogus.pendingExpiresAt, null, 'a refused exchange consumes the attempt');
  for (const text of bb.rpcResponses) assert.ok(!text.includes('bogus-SECRETsecret-code'), 'the paste is not echoed');

  const late = await bb.callRpc('login.start', { memory: false });
  clock.now += 11 * 60_000;
  const expired = await bb.callRpc('login.finish', { pasted: fake.approve(late.authorizeUrl).redirect });
  assert.equal(expired.error.reason, 'login_expired');
  assert.equal((await bb.callRpc('connection.get')).pendingLogin, null);
  assert.equal(bb.stored.oauthGrant, undefined);
  for (const text of bb.rpcResponses) noSecret(text);
  await assert.rejects(bb.callRpc('login.finish', { pasted: '   ' }), /invalid input/);
});

test('rpc token.connect verifies like `connect --token-stdin`; prefer switches preferredAuth; nothing secret comes back', async () => {
  const fake = fakeCloudflareMcp({ execute: loginRoutes });
  const api = mockFetch({
    'GET /user/tokens/verify': [{ body: cfFixture('token-verify-user.json') }],
    'GET /accounts': [{ body: cfFixture('accounts-page1.json') }, { body: cfFixture('accounts-page2.json') }, { body: cfFixture('accounts-page1.json') }, { body: cfFixture('accounts-page2.json') }],
    ...probeRoutes(),
  });
  const fetch: FetchLike = (input, init) => (new URL(input).hostname === 'mcp.cloudflare.com' ? fake.fetch(input, init) : api.fetch(input, init));
  const bb = makeBb('/nowhere', { fetch, now: NOW });

  const ambiguous = await bb.callRpc('token.connect', { token: TOKEN, accountId: null });
  assert.equal(ambiguous.ok, false);
  assert.equal(ambiguous.error.reason, 'account_required');
  assert.equal(bb.stored.apiToken, undefined);

  const ok = await bb.callRpc('token.connect', { token: `  ${TOKEN} `, accountId: ACCOUNT.toUpperCase() });
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.deepEqual([bb.stored.apiToken, bb.stored.accountId], [TOKEN, ACCOUNT]);
  const [row] = ok.view.rows;
  assert.deepEqual([row.method, row.inUse, row.preferred, row.accountName], ['token', true, false, 'Acme Prod']);
  assert.equal(row.check.state, 'active');
  assert.equal(row.check.expiresOn, '2027-01-01T00:00:00Z');
  assert.equal(row.expiresAt, Date.parse('2027-01-01T00:00:00Z'));

  // Add a login: both stored, the login is preferred by default; the page flips it.
  const start = await bb.callRpc('login.start', { memory: false });
  const finish = await bb.callRpc('login.finish', { pasted: fake.approve(start.authorizeUrl).redirect });
  assert.deepEqual(finish.view.rows.map((r: { method: string; inUse: boolean; preferred: boolean }) => [r.method, r.inUse, r.preferred]), [['login', true, true], ['token', false, false]]);
  const preferToken = await bb.callRpc('connection.prefer', { method: 'token' });
  assert.equal(bb.stored.preferredAuth, 'token');
  assert.deepEqual(preferToken.rows.map((r: { inUse: boolean; preferred: boolean }) => [r.inUse, r.preferred]), [[false, false], [true, true]]);
  const status = JSON.parse((await bb.run(['connect', 'status', '--json'])).stdout ?? '');
  assert.equal(status.method, 'token', 'the CLI sees the same preference');

  const tokenGone = await bb.callRpc('token.remove');
  assert.deepEqual(tokenGone.rows.map((r: { method: string }) => r.method), ['login']);
  assert.equal(bb.stored.apiToken, undefined);
  assert.equal(bb.stored.accountId, ACCOUNT, 'the login keeps the account');
  for (const text of bb.rpcResponses) noLeak(text);
});

test('rpc methods refuse calls from other plugins', async () => {
  const bb = makeBb('/nowhere', { settings: { apiToken: TOKEN, accountId: ACCOUNT } });
  await assert.rejects(bb.callRpc('connection.get', null, { kind: 'plugin', pluginId: 'other' }), (error: Error & { code?: string }) => error.code === 'forbidden');
  await assert.rejects(bb.callRpc('token.remove', null, { kind: 'plugin', pluginId: 'other' }), (error: Error & { code?: string }) => error.code === 'forbidden');
  assert.equal(bb.stored.apiToken, TOKEN);
});
