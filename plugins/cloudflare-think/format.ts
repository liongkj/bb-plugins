import type { AgentListResult, AgentSnapshotResult, DoctorResult, StateLookupOutput, TurnsResultOutput } from './contract.js';
import { TOKEN_DASHBOARD_URL } from './cloudflare.js';
import { CONNECT_COMMAND, LOGIN_COMMAND, LOGIN_PASTE_COMMAND, PERMISSION_ROWS, type ConnectionView } from './connection.js';
import type { LoginStart } from './login.js';
import { MEMORY_SCOPE } from './oauth.js';
import type { DocsCheck } from './docs.js';
import {
  asTurnsResultOutput,
  type DeployedAgentsResult,
  type MemoryDetail,
  type MemoryNamespace,
  type MemoryProfile,
  type MemoryRecall,
  type MemorySummaryItem,
  type Probe,
  type RemoteTurnsResult,
} from './remote.js';

export const HUMAN_OUTPUT_MAX_CHARS = 60_000;
const SEVERITY_ORDER = ['error', 'warn', 'info'] as const;
const LABEL = { error: 'ERROR', warn: 'WARN ', info: 'INFO ' } as const;

export function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

export type Surface = { kind: 'cli'; pathArg?: string; persistTo?: string } | { kind: 'tool'; persistTo?: string };
const CLI: Surface = { kind: 'cli' };

function shellArg(value: string): string {
  return /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

function cliPrefix(command: string, surface: Extract<Surface, { kind: 'cli' }>): string {
  const path = surface.pathArg ? ` ${shellArg(surface.pathArg)}` : '';
  const persist = surface.persistTo ? ` --persist-to ${shellArg(surface.persistTo)}` : '';
  return `bb think ${command}${path}${persist}`;
}

function fullOutputHint(surface: Surface): string {
  return surface.kind === 'cli' ? 'use --json' : 'not included in tool output';
}

export function bound(text: string, max = HUMAN_OUTPUT_MAX_CHARS, surface: Surface = CLI): string {
  if (text.length <= max) return text;
  const cut = text.lastIndexOf('\n', max);
  const kept = text.slice(0, cut > 0 ? cut : max);
  const how = surface.kind === 'cli' ? 'use --json or narrower options' : 'use narrower options';
  return `${kept}\n[output truncated: showing ${kept.length} of ${text.length} characters; ${how}]\n`;
}

// cf is the default toolchain; Wrangler stays readable for existing projects without cloudflare.config.ts.
const DEV_COMMAND = '`cf dev` (or `wrangler dev` in a legacy Wrangler project without cloudflare.config.ts)';
const STATE_SOURCE = { cf: 'cf dev state', wrangler: 'legacy wrangler dev state', 'persist-to': '--persist-to state' } as const;

function noStateMessage(lookup: StateLookupOutput, surface: Surface, after: string): string {
  const dirs = (lookup.candidates?.map((candidate) => candidate.dir) ?? [lookup.searched]).join(' or ');
  if (surface.persistTo !== undefined) {
    return `No local dev state under ${dirs}.\nRun \`cf dev -- --persist-to <dir>\` (or \`wrangler dev --persist-to <dir>\` in a legacy Wrangler project) `
      + `with that directory, ${after}, then try again.\n`;
  }
  const persistHint = surface.kind === 'cli' ? ' (or pass --persist-to if your dev server uses one)' : ' (or pass persistTo if your dev server uses --persist-to)';
  return `No local dev state under ${dirs}.\nRun ${DEV_COMMAND} in the project, ${after}, then try again${persistHint}.\n`;
}

/** One line naming where the state came from, plus a pointer to legacy Wrangler state that cf state shadows. */
function stateSourceLines(lookup: StateLookupOutput, surface: Surface): string[] {
  const lines: string[] = [];
  if (lookup.stateTool === 'wrangler') lines.push('Reading legacy Wrangler state (.wrangler/state); cf dev writes .cloudflare/state instead.');
  const legacy = lookup.stateTool === 'cf' ? lookup.candidates?.find((candidate) => candidate.tool === 'wrangler' && candidate.found) : undefined;
  if (legacy) {
    const how = surface.kind === 'cli' ? `pass --persist-to ${shellArg(legacy.dir)}` : `set persistTo to ${legacy.dir}`;
    lines.push(`Legacy Wrangler state also exists at ${legacy.dir}; to read it, ${how}.`);
  }
  return lines;
}

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? '' : 's'}`;
}

function ms(value: number | null): string {
  if (value === null) return 'running';
  return value >= 1000 ? `${(value / 1000).toFixed(1)}s` : `${Math.round(value)}ms`;
}

function bytes(value: number): string {
  if (value >= 1024 * 1024) return `${(value / 1024 / 1024).toFixed(1)} MiB`;
  if (value >= 1024) return `${Math.round(value / 1024)} KiB`;
  return `${value} B`;
}

function more(shown: number, total: number, what: string, how: string): string[] {
  return total > shown ? [`  … ${total - shown} more ${what} (${how})`] : [];
}

export function formatDoctor(report: DoctorResult, maxFindings = 60, surface: Surface = CLI): string {
  const counts = Object.fromEntries(SEVERITY_ORDER.map((s) => [s, report.findings.filter((f) => f.severity === s).length])) as Record<
    (typeof SEVERITY_ORDER)[number],
    number
  >;
  const think = report.versions['@cloudflare/think'];
  const version = think ? ` · @cloudflare/think ${think.installed ?? 'not installed'}${think.declared ? ` (declared ${think.declared})` : ''}` : '';
  const lines = [
    `Think doctor: ${report.path}`,
    `project: ${report.projectKind}${version}`,
    `${plural(counts.error, 'error')}, ${plural(counts.warn, 'warning')}, ${counts.info} info${report.truncated ? ' (findings truncated)' : ''}`,
  ];
  const shown = report.findings.slice(0, maxFindings);
  for (const finding of shown) {
    const where = finding.file ? ` [${finding.file}${finding.line ? `:${finding.line}` : ''}]` : '';
    lines.push(`${LABEL[finding.severity]} ${finding.id}${where}`, `      ${clip(finding.message, 600)}`);
    if (finding.fix) lines.push(`      fix: ${clip(finding.fix, 400)}`);
  }
  lines.push(...more(shown.length, report.findings.length, 'findings', fullOutputHint(surface)));
  if (report.findings.length === 0) lines.push('No problems found.');
  return bound(`${lines.join('\n')}\n`, HUMAN_OUTPUT_MAX_CHARS, surface);
}

export function formatAgentList(list: AgentListResult, surface: Surface = CLI): string {
  if (!list.stateDir) return noStateMessage(list, surface, 'send the agent one message');
  const source = list.stateTool ? `${STATE_SOURCE[list.stateTool]}, ` : '';
  const lines = [...stateSourceLines(list, surface), `Agents in ${list.stateDir} (${source}${list.total} total, newest first):`];
  for (const agent of list.agents) {
    const name = agent.instanceName ?? '(unnamed)';
    const kind = agent.error ? `unreadable: ${clip(agent.error, 160)}` : agent.isThink ? 'think' : 'agent';
    lines.push(`  ${name}  ${agent.className}  ${kind}  ${bytes(agent.sizeBytes)}  ${agent.modifiedAt}`, `      ${agent.file}`);
  }
  lines.push(...more(list.agents.length, list.total, 'agents', surface.kind === 'cli' ? 'raise --limit' : 'call think_state with a larger limit'));
  if (list.agents.length === 0) lines.push('  (no Durable Object databases yet)');
  else if (surface.kind === 'cli') lines.push(`Show one with \`${cliPrefix('state', surface)} --agent <instance>\`.`);
  else lines.push('Show one by calling think_state with agent set to its instance name (or .sqlite file name).');
  return bound(`${lines.join('\n')}\n`, HUMAN_OUTPUT_MAX_CHARS, surface);
}

function truncNote(text: { truncated: boolean; length: number }): string {
  return text.truncated ? ` [${text.length} chars, truncated]` : '';
}

export function formatAgent(snapshot: AgentSnapshotResult, surface: Surface = CLI): string {
  const full = fullOutputHint(surface);
  const lines = [`Agent ${snapshot.instanceName ?? '(unnamed)'} — ${snapshot.file}`];
  if (snapshot.missingTables.length > 0) lines.push(`missing tables: ${snapshot.missingTables.join(', ')}`);
  if (snapshot.sessions.items.length > 0) {
    const extra = snapshot.sessions.truncated ? `, … ${snapshot.sessions.total - snapshot.sessions.items.length} more` : '';
    lines.push(`sessions: ${snapshot.sessions.items.map((s) => `${s.sessionId || '(default)'} (${plural(s.messages, 'message')})`).join(', ')}${extra}`);
  }
  if (snapshot.outputBudget.exhausted) {
    lines.push(`output budget of ${bytes(snapshot.outputBudget.maxBytes)} reached: older or later-listed items were left out; ask for fewer messages`);
  }

  lines.push('', `Context blocks (${snapshot.contextBlocks.total}):`);
  for (const block of snapshot.contextBlocks.items) {
    lines.push(`  ${block.label}${block.updatedAt ? ` · ${block.updatedAt}` : ''}`, `      ${clip(block.content.text, 400)}${truncNote(block.content)}`);
  }
  lines.push(...more(snapshot.contextBlocks.items.length, snapshot.contextBlocks.total, 'blocks', full));

  const tree = snapshot.tree;
  lines.push(
    '',
    `Messages (${snapshot.messages.total}; showing ${snapshot.messages.items.length} newest; roots ${tree.roots}, leaves ${tree.leaves}, branch points ${tree.branchPoints}):`,
  );
  for (const message of snapshot.messages.items) {
    const branch = message.siblingCount > 1 ? ` (branch ${message.siblingCount})` : '';
    lines.push(`  #${message.seq} ${message.role}${branch} ${message.createdAt ?? ''}`.trimEnd());
    if (message.text.text) lines.push(`      ${clip(message.text.text, 300)}${truncNote(message.text)}`);
    for (const call of message.toolCalls) {
      const detail = call.errorText ? `error: ${clip(call.errorText.text, 160)}` : call.input ? clip(call.input.text, 160) : '';
      lines.push(`      tool ${call.name} · ${call.state ?? 'unknown'}${detail ? ` · ${detail}` : ''}`);
    }
    if (message.toolCallsTruncated) lines.push(`      … more tool calls (${full})`);
    if (message.chunking.kind === 'chunked, not reassembled') lines.push(`      chunked (${message.chunking.chunks}), not reassembled: ${message.chunking.reason}`);
    if (message.parseError) lines.push(`      parse error: ${clip(message.parseError, 200)}`);
  }

  lines.push('', `Scheduled jobs (${snapshot.scheduledJobs.total}):`);
  for (const job of snapshot.scheduledJobs.items) {
    const name = job.declaredName ?? job.fn;
    const schedule = job.schedule ? `${job.scheduleKind ?? 'schedule'} '${job.schedule}'` : job.scheduleKind ?? job.capability;
    lines.push(`  ${name} · ${schedule} · next ${job.nextRunAt ?? 'unknown'}${job.running ? ' · RUNNING' : ''}${job.attempts > 0 ? ` · attempts ${job.attempts}` : ''}`);
  }
  lines.push(...more(snapshot.scheduledJobs.items.length, snapshot.scheduledJobs.total, 'jobs', full));

  if (snapshot.compactions.total > 0) {
    lines.push('', `Compactions (${snapshot.compactions.total}):`);
    for (const compaction of snapshot.compactions.items) {
      lines.push(`  ${compaction.fromMessageId}..${compaction.toMessageId} · ${clip(compaction.summary.text, 200)}`);
    }
  }
  if (snapshot.taskRuns) {
    const status = Object.entries(snapshot.taskRuns.byStatus).map(([key, count]) => `${key} ${count}`).join(', ');
    lines.push('', `Task runs: ${snapshot.taskRuns.total}${status ? ` (${status})` : ''}`);
  }
  if (snapshot.submissions) lines.push(`Submissions: ${snapshot.submissions.total}`);
  if (snapshot.thinkConfig.total > 0) {
    lines.push('', `think_config (${snapshot.thinkConfig.total}):`);
    for (const row of snapshot.thinkConfig.items) lines.push(`  ${row.key} = ${clip(row.value.text, 200)}`);
  }
  return bound(`${lines.join('\n')}\n`, HUMAN_OUTPUT_MAX_CHARS, surface);
}

export function formatTurns(result: TurnsResultOutput, instance?: string, surface: Surface = CLI): string {
  const full = fullOutputHint(surface);
  if (!result.stateDir) return noStateMessage(result, surface, 'send the agent a message');
  if (result.stores.length === 0) {
    return `No trace store in ${result.stateDir}/observability yet: the dev server has not recorded a chat turn in this state directory.\n`
      + `Send the agent a message while ${DEV_COMMAND} runs and try again. `
      + 'Under cf dev, local turn traces were observed with `worker.observability: { traces: { enabled: true } }` in '
      + 'cloudflare.config.ts (not verified without it), so set that if none appear; legacy wrangler dev records them with no observability config. '
      + 'Also check that cf (or wrangler) is recent (the local trace store is a newer Miniflare feature) and that the state directory'
      + `${surface.persistTo !== undefined ? ` (--persist-to ${surface.persistTo})` : ''} is the one the dev server writes to.\n`;
  }
  const lines = [...stateSourceLines(result, surface), `Turns${instance ? ` for ${instance}` : ''}: showing ${result.turns.length} of ${result.totalTurns}, oldest first`];
  for (const store of result.stores) {
    if (store.error) lines.push(`  store ${store.file}: ${clip(store.error, 300)}`);
    if (store.missingTables.length > 0) lines.push(`  store ${store.file}: missing tables ${store.missingTables.join(', ')}`);
  }
  for (const turn of result.turns) {
    const usage = turn.usage ? ` · tokens ${turn.usage.inputTokens ?? '?'} in / ${turn.usage.outputTokens ?? '?'} out` : '';
    lines.push(
      '',
      `${turn.startedAt ?? turn.startMs} · ${turn.agentName ?? 'agent'}/${turn.instanceName ?? '?'} · ${turn.status} · ${ms(turn.durationMs)} · ${turn.model ?? 'model ?'}${usage}`,
    );
    if (turn.error) lines.push(`  error: ${clip(turn.error, 400)}`);
    for (const entry of turn.timeline) {
      const err = entry.error ? ` · ${clip(entry.error, 160)}` : '';
      lines.push(`  ${'  '.repeat(Math.min(entry.depth, 6))}+${ms(entry.offsetMs)} ${entry.name} (${ms(entry.durationMs)}${entry.outcome && entry.outcome !== 'ok' ? `, ${entry.outcome}` : ''})${err}`);
    }
    if (turn.truncated.timeline) lines.push(`  … timeline truncated (${full})`);
    for (const call of turn.modelCalls) {
      lines.push(`  model ${call.model ?? '?'} → ${call.finishReason ?? '?'} · ${ms(call.durationMs)}${call.inputTokens !== null ? ` · ${call.inputTokens}/${call.outputTokens ?? '?'} tokens` : ''}${call.error ? ` · ${clip(call.error, 160)}` : ''}`);
    }
    if (turn.truncated.modelCalls) lines.push('  … more model calls (capped per turn)');
    for (const call of turn.toolCalls) {
      lines.push(`  tool ${call.name} · ${ms(call.durationMs)} · ${call.outcome ?? '?'}${call.error ? ` · ${clip(call.error, 160)}` : ''}`);
    }
    if (turn.truncated.toolCalls) lines.push(`  … more tool calls (capped per turn)`);
    for (const log of turn.logs) lines.push(`  log ${log.level ?? ''} ${clip(log.message.text, 200)}`);
    lines.push(`  spans ${turn.spanCount} (storage ops ${turn.storageOps})${turn.decodeErrors > 0 ? ` · ${turn.decodeErrors} undecodable` : ''}`);
  }
  if (result.budgetExhausted) lines.push('', 'Older turns were left out to keep the output under the size budget; ask for fewer turns.');
  if (result.turns.length === 0) lines.push('', 'No chat turns recorded yet.');
  return bound(`${lines.join('\n')}\n`, HUMAN_OUTPUT_MAX_CHARS, surface);
}

export function formatDocsCheck(check: DocsCheck, declared: string | null, path: string): string {
  return `${path}\ndeclared @cloudflare/think: ${declared ?? 'none'}\ninstalled: ${check.installedVersion ?? 'none'}\nstatus: ${check.status}${check.breaking ? ' (breaking)' : ''}\n${check.message}\n`;
}

// ---------------------------------------------------------------------------------------------
// Cloudflare connection and deployed agents (remote; UNVERIFIED-LIVE contracts)

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function accountLabel(id: string | null, name: string | null): string {
  if (!id) return '(no account id)';
  return name ? `${name} (${id})` : id;
}

export function formatConnectGuide(): string {
  const width = Math.max(...PERMISSION_ROWS.map((row) => row.command.length));
  return [
    'Connect a Cloudflare account to read deployed Think agents (trace --remote, deployed, memory).',
    '',
    'Sign in (recommended):',
    `  1. Run \`${LOGIN_COMMAND}\` (add --memory for Agent Memory) and open the link it prints.`,
    '  2. Approve on Cloudflare. Your browser then lands on a 127.0.0.1 address that does not load; that is expected.',
    `  3. Copy that whole address and run: ${LOGIN_PASTE_COMMAND}`,
    '     (or pipe it in: `pbpaste | bb think login --code-stdin`). Never paste it into a chat.',
    '  The login lasts 30 days and refreshes itself; `bb think logout` revokes it.',
    '',
    'API token (CI and headless servers):',
    `  1. Create a read-only API token scoped to one account at ${TOKEN_DASHBOARD_URL}`,
    '     (Create Token › Custom token). Grant only what you will use:',
    ...PERMISSION_ROWS.map((row) => `       ${row.command.padEnd(width)}  ${row.permission}`),
    '  2. In your own terminal, pipe it in:',
    `       ${CONNECT_COMMAND} [--account <account id>]`,
    '  `bb think disconnect` removes it.',
    '',
    'Either credential is stored as a secret (a 0600 file) on this bb server and is shared by every user, thread',
    'and machine of it. It is never sent to machines, the app, logs, CLI output or agent tool output.',
    'When both are stored the login is used, unless `bb plugin config cloudflare-think set preferredAuth token`.',
    "Prefer adding Cloudflare's official MCP servers to bb itself? Run `bb think connect --mcp`.",
    '',
  ].join('\n');
}

export function formatLoginStart(start: LoginStart, options: { replacesLogin: boolean }): string {
  const memory = start.scopes.includes(MEMORY_SCOPE);
  return [
    'Sign in to Cloudflare:',
    '',
    '1. Open this link in your browser, sign in and approve:',
    '',
    `   ${start.url}`,
    '',
    `2. Cloudflare then sends your browser to ${start.redirectUri}?code=…`,
    '   That page does not load; this is expected. Copy the whole address from the address bar.',
    '3. In your own terminal (never in a chat), run:',
    `     ${LOGIN_PASTE_COMMAND}`,
    '   or keep it out of shell history: `pbpaste | bb think login --code-stdin`',
    '',
    `Requested permissions: ${start.scopes.join(' ')}`,
    memory
      ? `Because ${MEMORY_SCOPE} is requested, Cloudflare preselects nothing: tick the permissions you want on its page.`
      : 'Cloudflare preselects these on its page; you can untick any (the commands that need them then say so).',
    `The link works once, until ${iso(start.expiresAt)} (10 minutes). Running \`${LOGIN_COMMAND}\` again replaces it.`,
    ...(options.replacesLogin ? ['A login is already stored; it stays in use until the new one is completed.'] : []),
    ...(start.clientRegistered ? ['(Registered this bb server as a public OAuth client with Cloudflare; it is reused next time.)'] : []),
    '',
  ].join('\n');
}

const PROBE_LABEL: Record<Probe['state'], string> = { granted: 'yes', denied: 'NO (denied)', unavailable: 'unavailable', error: 'unknown' };
const CAPABILITY_COMMAND: Record<Probe['capability'], string> = { trace: 'trace --remote', deployed: 'deployed', memory: 'memory' };
/** The OAuth scope each capability needs (what `connect status` and the settings page name as missing). */
export const CAPABILITY_SCOPE: Record<Probe['capability'], string> = { trace: 'workers-observability.read', deployed: 'workers-scripts.read', memory: MEMORY_SCOPE };

function when(ms: number | null): string {
  return ms === null ? 'unknown' : iso(ms);
}

export function formatConnection(view: ConnectionView, surface: Surface = CLI): string {
  if (!view.connected) {
    const notes = view.notes.map((note) => `note: ${clip(note, 600)}\n`).join('');
    return surface.kind === 'cli'
      ? `Not connected to Cloudflare.\n${notes}\n${formatConnectGuide()}`
      : `Not connected to Cloudflare. The user can sign in with \`${LOGIN_COMMAND}\` in their own terminal (or, for CI, store an API token with \`bb think connect --token-stdin\`).\n`;
  }
  const method = view.method === 'login' ? 'Cloudflare login (OAuth)' : 'API token';
  const stored = [view.stored.login ? 'login' : null, view.stored.token ? 'API token' : null].filter(Boolean).join(' + ');
  const lines = [
    `Cloudflare account: ${accountLabel(view.accountId, view.accountName)}`,
    `Using: ${method} · stored: ${stored || 'nothing'} · preferred: ${view.preferred}`,
  ];
  const login = view.login;
  if (login) {
    lines.push(`Login: ${login.state}${login.identity ? ` as ${login.identity}` : ''}${login.detail ? `\n  ${clip(login.detail, 600)}` : ''}`);
    lines.push(`  scopes granted: ${login.scopes.length > 0 ? login.scopes.join(' ') : '(none reported)'}`);
    lines.push(`  access token expires ${when(login.accessExpiresAt)} (refreshed automatically) · login expires ${iso(login.loginExpiresAt)}`);
    lines.push(`  OAuth client ${login.client}`);
  }
  const token = view.token;
  if (token) {
    const kind = token.verifiedAs ? `${token.verifiedAs} token` : `${view.tokenKind ?? 'unknown'} token`;
    const expiry = token.expiresOn ? `, expires ${token.expiresOn}` : '';
    lines.push(`Token: ${token.state} (${kind}${expiry})${token.detail ? `\n  ${clip(token.detail, 600)}` : ''}`);
  }
  lines.push(`Stored as a secret on ${view.scope}. Tokens are never shown.`);
  if (view.capabilities) {
    const why = view.method === 'login'
      ? 'Capabilities (one read per command):'
      : 'Capabilities (one read per command; Cloudflare has no API that lists a token\'s permissions):';
    lines.push('', why);
    for (const probe of view.capabilities) {
      const needs = view.method === 'login' ? `scope ${CAPABILITY_SCOPE[probe.capability]}` : probe.permission;
      const need = probe.state === 'granted' ? '' : ` · ${clip(probe.detail, 200)} · needs ${needs}`;
      lines.push(`  ${CAPABILITY_COMMAND[probe.capability].padEnd(14)} ${PROBE_LABEL[probe.state]}${need}`);
    }
  }
  for (const note of view.notes) lines.push(`note: ${clip(note, 600)}`);
  return bound(`${lines.join('\n')}\n`, HUMAN_OUTPUT_MAX_CHARS, surface);
}

export function formatRemoteTurns(result: RemoteTurnsResult, account: { id: string; name: string | null }, agent: string | undefined, surface: Surface = CLI): string {
  const header = `Deployed Think turns · Cloudflare account ${accountLabel(account.id, account.name)} · ${iso(result.window.from)} → ${iso(result.window.to)}\n`
    + `source: Workers Observability agent traces API (beta); ${plural(result.totalTraces, 'trace')} read${result.truncated ? ', more exist (narrow --since/--worker/--agent)' : ''}\n`;
  const body = formatTurns(asTurnsResultOutput(result, `cloudflare account ${account.id}`), agent, surface);
  const lines: string[] = [];
  if (result.absent.length > 0) {
    lines.push('', 'Not available from the remote API (present in local `bb think trace`):');
    for (const item of result.absent) lines.push(`  - ${item}`);
  }
  if (result.notes.length > 0) {
    lines.push('', 'Notes:');
    for (const note of result.notes.slice(0, 20)) lines.push(`  - ${clip(note, 400)}`);
    if (result.notes.length > 20) lines.push(`  … ${result.notes.length - 20} more notes`);
  }
  return bound(`${header}${body}${lines.length > 0 ? `${lines.join('\n')}\n` : ''}`, HUMAN_OUTPUT_MAX_CHARS, surface);
}

export function formatDeployed(result: DeployedAgentsResult, accountName: string | null, all: boolean, surface: Surface = CLI): string {
  const which = all ? `${result.namespaces.length} namespaces` : `${result.agentNamespaces} agent-like of ${result.totalNamespaces} namespaces`;
  const lines = [
    `Durable Object namespaces in Cloudflare account ${accountLabel(result.accountId, accountName)}: ${which}${result.truncated ? ' (list truncated)' : ''}`,
  ];
  if (!all) lines.push('Heuristic: SQLite-backed class whose name contains think/agent/chat/assistant/bot. ' + (surface.kind === 'cli' ? 'Pass --all to see every namespace.' : 'Set all to see every namespace.'));
  for (const ns of result.namespaces) {
    const storage = ns.useSqlite === null ? 'storage ?' : ns.useSqlite ? 'SQLite' : 'KV';
    lines.push('', `  ${ns.className ?? '(no class)'} · worker ${ns.script ?? '?'} · ${storage}${all && !ns.looksLikeAgent ? ' · not agent-like' : ''}`, `      namespace ${ns.id ?? '?'}${ns.name ? ` (${ns.name})` : ''}`);
    if (all) lines.push(`      ${clip(ns.reason, 200)}`);
    if (ns.objects) {
      const sample = ns.objects.sample.slice(0, 3).join(', ');
      lines.push(`      objects: ${ns.objects.listed}${ns.objects.truncated ? '+' : ''} listed, ${ns.objects.withStoredData} with stored data${sample ? `; ids ${sample}${ns.objects.sample.length > 3 ? ', …' : ''}` : ''}`);
    }
    if (ns.objectsError) lines.push(`      objects: ${clip(ns.objectsError, 300)}`);
  }
  if (result.namespaces.length === 0) {
    lines.push('', all ? '  (no Durable Object namespaces)' : '  (no namespace looks like an Agent/Think class)');
  } else if (surface.kind === 'cli') {
    const first = result.namespaces.find((ns) => ns.looksLikeAgent) ?? result.namespaces[0]!;
    lines.push('', `Read their turns with \`bb think trace --remote --worker ${shellArg(first.script ?? '<script>')} --agent ${shellArg(first.className ?? '<Class>')}\`.`);
  } else {
    lines.push('', 'Read their turns by calling think_remote_trace with worker and agent set.');
  }
  return bound(`${lines.join('\n')}\n`, HUMAN_OUTPUT_MAX_CHARS, surface);
}

export function formatMemoryNamespaces(list: { namespaces: MemoryNamespace[]; truncated: boolean }): string {
  const lines = [`Agent Memory namespaces (${list.namespaces.length}${list.truncated ? '+' : ''}):`];
  for (const ns of list.namespaces) lines.push(`  ${ns.name}  ${ns.id}${ns.updatedAt ? `  updated ${ns.updatedAt}` : ''}`);
  if (list.namespaces.length === 0) lines.push('  (none)');
  else lines.push('List profiles with `bb think memory profiles <namespace>`.');
  return bound(`${lines.join('\n')}\n`);
}

export function formatMemoryProfiles(namespace: string, list: { profiles: MemoryProfile[]; truncated: boolean }): string {
  const lines = [`Profiles in ${namespace} (${list.profiles.length}${list.truncated ? '+' : ''}; a profile appears once it has been used):`];
  for (const profile of list.profiles) lines.push(`  ${profile.name}${profile.createdAt ? `  created ${profile.createdAt}` : ''}`);
  if (list.profiles.length === 0) lines.push('  (none)');
  else lines.push(`List memories with \`bb think memory list ${shellArg(namespace)} <profile>\`.`);
  return bound(`${lines.join('\n')}\n`);
}

export function formatMemories(namespace: string, profile: string, list: { memories: MemorySummaryItem[]; truncated: boolean }): string {
  const lines = [`Memories in ${namespace}/${profile} (${list.memories.length}${list.truncated ? '+, raise --limit' : ''}):`];
  for (const memory of list.memories) {
    lines.push(`  ${memory.id} · ${memory.type}${memory.sessionId ? ` · session ${memory.sessionId}` : ''}${memory.updatedAt ? ` · ${memory.updatedAt}` : ''}`, `      ${clip(memory.summary, 300)}`);
  }
  if (list.memories.length === 0) lines.push('  (none)');
  return bound(`${lines.join('\n')}\n`);
}

export function formatMemory(memory: MemoryDetail): string {
  const lines = [
    `Memory ${memory.id} · ${memory.type}${memory.sessionId ? ` · session ${memory.sessionId}` : ''}`,
    `created ${memory.createdAt ?? '?'} · updated ${memory.updatedAt ?? '?'}`,
    `summary: ${memory.summary}`,
  ];
  if (memory.content) lines.push('', memory.content.text, ...(memory.content.truncated ? [`[content truncated: ${memory.content.length} characters]`] : []));
  return bound(`${lines.join('\n')}\n`);
}

export function formatRecall(recall: MemoryRecall, surface: Surface = CLI): string {
  const lines = [`Answer: ${recall.answer || '(empty: no memory matched)'}`, '', `Candidates (${recall.count}${recall.truncated ? ', list capped' : ''}):`];
  for (const candidate of recall.candidates) {
    lines.push(`  ${candidate.score.toFixed(2)} ${candidate.id}${candidate.sessionId ? ` · session ${candidate.sessionId}` : ''}`, `      ${clip(candidate.summary, 300)}`);
  }
  if (recall.candidates.length === 0) lines.push('  (none)');
  return bound(`${lines.join('\n')}\n`, HUMAN_OUTPUT_MAX_CHARS, surface);
}
