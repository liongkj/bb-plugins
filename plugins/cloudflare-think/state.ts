import { closeSync, copyFileSync, existsSync, mkdtempSync, openSync, readdirSync, readSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

export type Capped = { text: string; length: number; truncated: boolean };

export type AgentFile = {
  script: string;
  className: string;
  instanceName: string | null;
  file: string;
  sizeBytes: number;
  modifiedAt: string;
  tablesPresent: string[];
  isThink: boolean;
  error: string | null;
};

export type AgentList = { stateDir: string; agents: AgentFile[]; total: number; truncated: boolean };

export type ContextBlock = { label: string; content: Capped; updatedAt: string | null };

export type ToolCall = {
  name: string;
  callId: string | null;
  state: string | null;
  input: Capped | null;
  output: Capped | null;
  errorText: Capped | null;
};

export type MessageChunking =
  | { kind: 'inline' }
  | { kind: 'reassembled'; chunks: number }
  | { kind: 'chunked, not reassembled'; chunks: number; reason: string };

export type Message = {
  sessionId: string;
  id: string;
  parentId: string | null;
  seq: number;
  role: string;
  type: string;
  createdAt: string | null;
  tokenEstimate: number;
  siblingCount: number;
  childCount: number;
  text: Capped;
  partTypes: string[];
  toolCalls: ToolCall[];
  toolCallsTruncated: boolean;
  chunking: MessageChunking;
  parseError: string | null;
};

export type MessageTree = {
  roots: number;
  leaves: number;
  branchPoints: number;
  maxSiblings: number;
};

export type Compaction = {
  sessionId: string;
  id: string;
  fromMessageId: string;
  toMessageId: string;
  summary: Capped;
  createdAt: string | null;
};

export type ScheduledJob = {
  id: string;
  capability: string;
  fn: string;
  declaredName: string | null;
  group: string | null;
  scheduleKind: string | null;
  schedule: string | null;
  nextRunAt: string | null;
  attempts: number;
  running: boolean;
  executionStartedAt: string | null;
  createdAt: string | null;
  payload: Capped | null;
};

export type TaskRunCounts = { total: number; byStatus: Record<string, number>; byDefinition: Record<string, number>; keysTruncated: boolean };

export type OutputBudget = { maxBytes: number; usedBytes: number; exhausted: boolean };

export type Section<T> = { items: T[]; total: number; truncated: boolean };

export type AgentSnapshot = {
  file: string;
  instanceName: string | null;
  tablesPresent: string[];
  tablesTruncated: boolean;
  missingTables: string[];
  sessions: Section<{ sessionId: string; messages: number }>;
  outputBudget: OutputBudget;
  contextBlocks: Section<ContextBlock>;
  messages: Section<Message>;
  tree: MessageTree;
  compactions: Section<Compaction>;
  scheduledJobs: Section<ScheduledJob>;
  taskRuns: TaskRunCounts | null;
  submissions: { total: number; legacyTable: number | null } | null;
  thinkConfig: Section<{ key: string; value: Capped }>;
};

export type ReadAgentOptions = {
  sessionId?: string;
  maxMessages?: number;
  maxTextChars?: number;
  maxToolCalls?: number;
  maxBlocks?: number;
  maxJobs?: number;
  maxCompactions?: number;
  maxConfigRows?: number;
  maxOutputBytes?: number;
};

export const KNOWN_TABLES = [
  '__miniflare_do_name',
  'cf_agents_context_blocks',
  'cf_agents_session_messages',
  'cf_agents_session_message_chunks',
  'cf_agents_session_compactions',
  'cf_agents_jobs',
  'cf_agents_task_runs',
  'think_config',
] as const;

// The host RPC output limit is 8 MiB; leave room for the envelope and JSON escaping.
export const DEFAULT_OUTPUT_BUDGET_BYTES = 4 * 1024 * 1024;
const MAX_TABLES = 200;
const MAX_SESSIONS = 100;
const MAX_PART_TYPES = 50;
const MAX_COUNT_KEYS = 50;
const SUBMISSION_DEFINITION = '__cf_think_harness_submission';
const LEGACY_SUBMISSIONS = 'cf_think_submissions';
// 11 (CORRUPT) is retried because an immutable read can observe a page workerd is mid-way through writing.
const RETRY_CODES = new Set([5, 6, 11]);
const sleeper = new Int32Array(new SharedArrayBuffer(4));

export function cap(value: string, max: number): Capped {
  return value.length <= max
    ? { text: value, length: value.length, truncated: false }
    : { text: value.slice(0, max), length: value.length, truncated: true };
}

export function toIso(value: unknown): string | null {
  if (typeof value === 'string') {
    if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value)) return `${value.replace(' ', 'T')}Z`;
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? value : new Date(parsed).toISOString();
  }
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
  // Agents SDK mixes unixepoch() seconds and Date.now() milliseconds across tables.
  return new Date(value < 1e11 ? value * 1000 : value).toISOString();
}

function isRetryable(error: unknown): boolean {
  const code = (error as { errcode?: number } | null)?.errcode;
  return typeof code === 'number' && RETRY_CODES.has(code & 0xff);
}

function isWalWithoutLog(file: string): boolean {
  if (existsSync(`${file}-wal`)) return false;
  const header = Buffer.alloc(20);
  const fd = openSync(file, 'r');
  try {
    readSync(fd, header, 0, 20, 0);
  } finally {
    closeSync(fd);
  }
  return header[18] === 2;
}

type OpenStrategy = 'immutable' | 'shared-shm' | 'copy' | 'plain';

function strategyFor(file: string): OpenStrategy {
  if (!existsSync(`${file}-wal`)) return isWalWithoutLog(file) ? 'immutable' : 'plain';
  return existsSync(`${file}-shm`) ? 'shared-shm' : 'copy';
}

// Every strategy avoids writing beside the database: workerd keeps DO databases in WAL mode, often
// without a -wal file (read as an immutable snapshot); with a -wal, SQLite would create or rewrite
// the -shm wal-index, so an existing -shm is mapped read-only and a missing one means reading a copy.
function openDb(file: string, strategy: Exclude<OpenStrategy, 'copy'>): DatabaseSync {
  if (strategy === 'plain') return new DatabaseSync(file, { readOnly: true, timeout: 250 });
  const url = pathToFileURL(file);
  url.searchParams.set(strategy === 'immutable' ? 'immutable' : 'readonly_shm', '1');
  return new DatabaseSync(url, { readOnly: true, timeout: 250 });
}

export type DbReadOptions = {
  /** Parent directory for the rare temporary copy; the host passes its per-worker temp dir. */
  tempDir?: string;
  attempts?: number;
};

// node:sqlite cannot open a WAL database whose -shm is missing without creating one (readonly_shm=1 fails
// with SQLITE_CANTOPEN), so that case reads a copy. The host puts it in its per-worker temp dir, which bb
// deletes with the worker, so a killed read does not leave the user's conversation data behind.
function readCopy<T>(file: string, read: (db: DatabaseSync) => T, tempDir: string): T {
  const dir = mkdtempSync(join(tempDir, 'think-db-'));
  let db: DatabaseSync | null = null;
  try {
    const copy = join(dir, 'db.sqlite');
    copyFileSync(file, copy);
    if (existsSync(`${file}-wal`)) copyFileSync(`${file}-wal`, `${copy}-wal`);
    db = new DatabaseSync(copy, { readOnly: true });
    return read(db);
  } finally {
    db?.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

function readOnce<T>(file: string, read: (db: DatabaseSync) => T, tempDir: string): T {
  const strategy = strategyFor(file);
  if (strategy === 'copy') return readCopy(file, read, tempDir);
  let db: DatabaseSync | null = null;
  try {
    db = openDb(file, strategy);
    return read(db);
  } catch (error) {
    if (strategy !== 'shared-shm' || isRetryable(error)) throw error;
    db?.close();
    db = null;
    return readCopy(file, read, tempDir);
  } finally {
    db?.close();
  }
}

export function withReadOnlyDb<T>(file: string, read: (db: DatabaseSync) => T, options: DbReadOptions = {}): T {
  const attempts = options.attempts ?? 5;
  const tempDir = options.tempDir ?? tmpdir();
  for (let attempt = 1; ; attempt++) {
    try {
      return readOnce(file, read, tempDir);
    } catch (error) {
      if (!isRetryable(error) || attempt >= attempts) throw error;
      Atomics.wait(sleeper, 0, 0, 50 * attempt);
    }
  }
}

export function tableNames(db: DatabaseSync): string[] {
  return (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as { name: string }[]).map(
    (row) => row.name,
  );
}

function columnNames(db: DatabaseSync, table: string): Set<string> {
  return new Set((db.prepare(`PRAGMA table_info("${table}")`).all() as { name: string }[]).map((row) => row.name));
}

export type StateTool = 'cf' | 'wrangler' | 'persist-to';
export type StateCandidate = { tool: StateTool; base: string };

export const CF_CONFIG_FILE = 'cloudflare.config.ts';

/** The directory of the nearest cloudflare.config.ts at or above `project`, without leaving `boundary`. */
export function nearestCfProject(project: string, boundary: string = project): string | null {
  for (let dir = project; ; dir = dirname(dir)) {
    if (existsSync(join(dir, CF_CONFIG_FILE))) return dir;
    const parent = dirname(dir);
    if (dir === boundary || parent === dir || !within(parent, boundary)) return null;
  }
}

/**
 * Where local dev state may live, in lookup order. `cf dev` (and the Vite plugin 2.0) write
 * `.cloudflare/state/v3` next to the nearest cloudflare.config.ts; legacy Wrangler projects write
 * `.wrangler/state/v3` in the project. `--persist-to DIR` means `DIR/v3` for both.
 */
export function stateCandidates(project: string, persistTo?: string, boundary: string = project): StateCandidate[] {
  if (persistTo !== undefined) return [{ tool: 'persist-to', base: isAbsolute(persistTo) ? persistTo : resolve(project, persistTo) }];
  const cfRoot = nearestCfProject(project, boundary) ?? project;
  return [
    { tool: 'cf', base: join(cfRoot, '.cloudflare', 'state') },
    { tool: 'wrangler', base: join(project, '.wrangler', 'state') },
  ];
}

/** The v3 state directory inside a state base (`.cloudflare/state`, `.wrangler/state` or a --persist-to dir). */
export function stateDirIn(base: string): string | null {
  const candidates = basename(base) === 'v3' ? [base] : [join(base, 'v3'), base];
  return candidates.find((dir) => existsSync(join(dir, 'do')) || existsSync(join(dir, 'observability'))) ?? null;
}

export function findStateDir(project: string, persistTo?: string, boundary: string = project): { stateDir: string; tool: StateTool } | null {
  for (const candidate of stateCandidates(project, persistTo, boundary)) {
    const stateDir = stateDirIn(candidate.base);
    if (stateDir !== null) return { stateDir, tool: candidate.tool };
  }
  return null;
}

export function within(child: string, parent: string): boolean {
  const rel = relative(parent, child);
  return rel === '' || (!isAbsolute(rel) && rel.split(sep)[0] !== '..');
}

export function realPathOrNull(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

// Resolves symlinks and returns the real path only when it stays inside realBase.
export function containedReal(realBase: string, path: string): string | null {
  const real = realPathOrNull(path);
  return real !== null && within(real, realBase) ? real : null;
}

function safeReaddir(dir: string): string[] {
  try {
    return readdirSync(dir).sort();
  } catch {
    return [];
  }
}

function splitDoDir(name: string): { script: string; className: string } {
  const dash = name.lastIndexOf('-');
  return dash <= 0 ? { script: name, className: name } : { script: name.slice(0, dash), className: name.slice(dash + 1) };
}

function describeAgentFile(file: string, script: string, className: string, sizeBytes: number, modifiedAt: string, tempDir?: string): AgentFile {
  const base = { script, className, file, sizeBytes, modifiedAt };
  try {
    return withReadOnlyDb(file, (db) => {
      const tablesPresent = tableNames(db);
      return {
        ...base,
        instanceName: readInstanceName(db, new Set(tablesPresent)),
        tablesPresent,
        isThink: tablesPresent.includes('cf_agents_session_messages') || tablesPresent.includes('think_config'),
        error: null,
      };
    }, { tempDir });
  } catch (error) {
    return { ...base, instanceName: null, tablesPresent: [], isThink: false, error: (error as Error).message };
  }
}

function readInstanceName(db: DatabaseSync, tables: Set<string>): string | null {
  if (!tables.has('__miniflare_do_name')) return null;
  const row = db.prepare('SELECT name FROM __miniflare_do_name ORDER BY id LIMIT 1').get() as { name: string | null } | undefined;
  return row?.name ?? null;
}

export function listAgents(stateDir: string, opts: { limit?: number; tempDir?: string } = {}): AgentList {
  const limit = opts.limit ?? 200;
  const files: { file: string; script: string; className: string; sizeBytes: number; modifiedAt: string }[] = [];
  const realState = realPathOrNull(stateDir);
  const doRoot = realState === null ? null : containedReal(realState, join(stateDir, 'do'));
  for (const dir of doRoot === null ? [] : safeReaddir(doRoot)) {
    const full = containedReal(realState as string, join(doRoot as string, dir));
    if (full === null || !statSync(full).isDirectory()) continue;
    const { script, className } = splitDoDir(dir);
    for (const name of safeReaddir(full)) {
      if (!name.endsWith('.sqlite') || name === 'metadata.sqlite') continue;
      const file = containedReal(realState as string, join(full, name));
      if (file === null) continue;
      const stat = statSync(file);
      if (!stat.isFile()) continue;
      files.push({ file, script, className, sizeBytes: stat.size, modifiedAt: stat.mtime.toISOString() });
    }
  }
  files.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt) || a.file.localeCompare(b.file));
  const agents = files
    .slice(0, limit)
    .map(({ file, script, className, sizeBytes, modifiedAt }) => describeAgentFile(file, script, className, sizeBytes, modifiedAt, opts.tempDir));
  return { stateDir, agents, total: files.length, truncated: files.length > limit };
}

type Part = Record<string, unknown>;

function stringify(value: unknown): string {
  if (value === undefined) return '';
  return typeof value === 'string' ? value : (JSON.stringify(value) ?? String(value));
}

function toolCallFromPart(part: Part, maxChars: number): ToolCall | null {
  const type = typeof part.type === 'string' ? part.type : '';
  const name = type === 'dynamic-tool' ? part.toolName : type.startsWith('tool-') ? type.slice(5) : null;
  if (typeof name !== 'string') return null;
  return {
    name,
    callId: typeof part.toolCallId === 'string' ? part.toolCallId : null,
    state: typeof part.state === 'string' ? part.state : null,
    input: 'input' in part ? cap(stringify(part.input), maxChars) : null,
    output: 'output' in part ? cap(stringify(part.output), maxChars) : null,
    errorText: typeof part.errorText === 'string' ? cap(part.errorText, maxChars) : null,
  };
}

type MessageRow = {
  session_id: string;
  id: string;
  seq: number;
  parent_id: string | null;
  type: string;
  role: string;
  content: string;
  content_chunks: number;
  token_estimate: number;
  created_at: number;
};

function reassemble(db: DatabaseSync, row: MessageRow, hasChunkTable: boolean): { json: string; chunking: MessageChunking } {
  if (row.content_chunks <= 0) return { json: row.content, chunking: { kind: 'inline' } };
  if (!hasChunkTable) {
    return {
      json: row.content,
      chunking: { kind: 'chunked, not reassembled', chunks: row.content_chunks, reason: 'cf_agents_session_message_chunks table missing' },
    };
  }
  const chunks = db
    .prepare('SELECT content FROM cf_agents_session_message_chunks WHERE session_id = ? AND id = ? ORDER BY idx ASC')
    .all(row.session_id, row.id) as { content: string }[];
  if (chunks.length !== row.content_chunks) {
    return {
      json: row.content,
      chunking: {
        kind: 'chunked, not reassembled',
        chunks: row.content_chunks,
        reason: `expected ${row.content_chunks} continuation rows, found ${chunks.length}`,
      },
    };
  }
  return { json: row.content + chunks.map((chunk) => chunk.content).join(''), chunking: { kind: 'reassembled', chunks: chunks.length } };
}

function toMessage(db: DatabaseSync, row: MessageRow, hasChunkTable: boolean, opts: Required<ReadAgentOptions>): Message {
  const { json, chunking } = reassemble(db, row, hasChunkTable);
  let parts: Part[] = [];
  let parseError: string | null = null;
  try {
    const parsed = JSON.parse(json) as { parts?: unknown };
    parts = Array.isArray(parsed.parts) ? (parsed.parts.filter((p) => p && typeof p === 'object') as Part[]) : [];
  } catch (error) {
    parseError = (error as Error).message;
  }
  const texts = parts.filter((p) => p.type === 'text' && typeof p.text === 'string').map((p) => p.text as string);
  const tools = parts.map((p) => toolCallFromPart(p, opts.maxTextChars)).filter((t): t is ToolCall => t !== null);
  return {
    sessionId: row.session_id,
    id: row.id,
    parentId: row.parent_id,
    seq: row.seq,
    role: row.role,
    type: row.type,
    createdAt: toIso(row.created_at),
    tokenEstimate: row.token_estimate,
    siblingCount: 0,
    childCount: 0,
    text: cap(texts.join('\n'), opts.maxTextChars),
    partTypes: [...new Set(parts.map((p) => String(p.type)))].slice(0, MAX_PART_TYPES),
    toolCalls: tools.slice(0, opts.maxToolCalls),
    toolCallsTruncated: tools.length > opts.maxToolCalls,
    chunking,
    parseError,
  };
}

function readMessages(
  db: DatabaseSync,
  tables: Set<string>,
  opts: Required<ReadAgentOptions>,
  budget: OutputBudget,
): { messages: Section<Message>; tree: MessageTree; sessions: Section<{ sessionId: string; messages: number }> } {
  const emptyTree = { roots: 0, leaves: 0, branchPoints: 0, maxSiblings: 0 };
  const empty = { items: [], total: 0, truncated: false };
  if (!tables.has('cf_agents_session_messages')) return { messages: empty, tree: emptyTree, sessions: empty };
  const allSessions = (
    db.prepare('SELECT session_id, COUNT(*) AS n FROM cf_agents_session_messages GROUP BY session_id ORDER BY session_id').all() as {
      session_id: string;
      n: number;
    }[]
  ).map((row) => ({ sessionId: row.session_id, messages: row.n }));
  const sessionItems = allSessions.slice(0, MAX_SESSIONS);
  const sessions = { items: sessionItems, total: allSessions.length, truncated: allSessions.length > sessionItems.length };
  const filter = opts.sessionId === undefined ? '' : 'WHERE session_id = ?';
  const params = opts.sessionId === undefined ? [] : [opts.sessionId];
  const edges = db.prepare(`SELECT session_id, id, parent_id FROM cf_agents_session_messages ${filter}`).all(...params) as {
    session_id: string;
    id: string;
    parent_id: string | null;
  }[];
  const children = new Map<string, number>();
  for (const edge of edges) {
    const key = `${edge.session_id}\u0000${edge.parent_id ?? ''}`;
    children.set(key, (children.get(key) ?? 0) + 1);
  }
  const childCount = (sessionId: string, id: string) => children.get(`${sessionId}\u0000${id}`) ?? 0;
  const tree = {
    roots: edges.filter((edge) => edge.parent_id === null).length,
    leaves: edges.filter((edge) => childCount(edge.session_id, edge.id) === 0).length,
    branchPoints: [...children.entries()].filter(([key, n]) => !key.endsWith('\u0000') && n > 1).length,
    maxSiblings: Math.max(0, ...children.values()),
  };
  const rows = db
    .prepare(
      `SELECT session_id, id, seq, parent_id, type, role, content, content_chunks, token_estimate, created_at
       FROM cf_agents_session_messages ${filter} ORDER BY created_at DESC, seq DESC LIMIT ?`,
    )
    .all(...params, opts.maxMessages) as MessageRow[];
  const hasChunkTable = tables.has('cf_agents_session_message_chunks');
  const items = takeWithinBudget(rows, budget, (row) => {
    const message = toMessage(db, row, hasChunkTable, opts);
    message.siblingCount = children.get(`${row.session_id}\u0000${row.parent_id ?? ''}`) ?? 1;
    message.childCount = childCount(row.session_id, row.id);
    return message;
  });
  items.sort((a, b) => a.sessionId.localeCompare(b.sessionId) || a.seq - b.seq);
  return { messages: { items, total: edges.length, truncated: edges.length > items.length }, tree, sessions };
}

function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value) ?? '', 'utf8');
}

function charge(budget: OutputBudget, value: unknown): void {
  budget.usedBytes += jsonBytes(value);
}

// Builds items in order until the next one would overrun the budget; later rows are dropped.
function takeWithinBudget<R, T>(rows: R[], budget: OutputBudget, build: (row: R) => T): T[] {
  const out: T[] = [];
  for (const row of rows) {
    if (budget.exhausted) break;
    const item = build(row);
    const size = jsonBytes(item) + 1;
    if (budget.usedBytes + size > budget.maxBytes) {
      budget.exhausted = true;
      break;
    }
    budget.usedBytes += size;
    out.push(item);
  }
  return out;
}

function topCounts(counts: Record<string, number>): { kept: Record<string, number>; truncated: boolean } {
  const entries = Object.entries(counts).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  return { kept: Object.fromEntries(entries.slice(0, MAX_COUNT_KEYS)), truncated: entries.length > MAX_COUNT_KEYS };
}

function countRows(db: DatabaseSync, table: string): number {
  return (db.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).get() as { n: number }).n;
}

function readContextBlocks(db: DatabaseSync, tables: Set<string>, opts: Required<ReadAgentOptions>, budget: OutputBudget): Section<ContextBlock> {
  if (!tables.has('cf_agents_context_blocks')) return { items: [], total: 0, truncated: false };
  const rows = db.prepare('SELECT label, content, updated_at FROM cf_agents_context_blocks ORDER BY label LIMIT ?').all(opts.maxBlocks) as {
    label: string;
    content: string;
    updated_at: string | number | null;
  }[];
  const total = countRows(db, 'cf_agents_context_blocks');
  const items = takeWithinBudget(rows, budget, (row) => ({ label: row.label, content: cap(row.content ?? '', opts.maxTextChars), updatedAt: toIso(row.updated_at) }));
  return { items, total, truncated: total > items.length };
}

type JobPayload = {
  declared?: { name?: string; group?: string; schedule?: Record<string, unknown>; scheduledFor?: number };
};

function describeSchedule(schedule: Record<string, unknown> | undefined): { kind: string | null; text: string | null } {
  if (!schedule) return { kind: null, text: null };
  const kind = typeof schedule.kind === 'string' ? schedule.kind : null;
  if (typeof schedule.normalizedSchedule === 'string') return { kind, text: schedule.normalizedSchedule };
  if (typeof schedule.cron === 'string') return { kind, text: `cron ${schedule.cron}` };
  if (typeof schedule.intervalMs === 'number') return { kind, text: `every ${schedule.intervalMs} ms` };
  return { kind, text: JSON.stringify(schedule) };
}

function readJobs(db: DatabaseSync, tables: Set<string>, opts: Required<ReadAgentOptions>, budget: OutputBudget): Section<ScheduledJob> {
  if (!tables.has('cf_agents_jobs')) return { items: [], total: 0, truncated: false };
  const columns = columnNames(db, 'cf_agents_jobs');
  const optional = (name: string) => (columns.has(name) ? name : `NULL AS ${name}`);
  const rows = db
    .prepare(
      `SELECT id, capability, fn, time, payload, ${optional('attempts')}, ${optional('running')},
              ${optional('execution_started_at')}, ${optional('created_at')}
       FROM cf_agents_jobs ORDER BY time ASC LIMIT ?`,
    )
    .all(opts.maxJobs) as {
    id: string;
    capability: string;
    fn: string;
    time: number;
    payload: string | null;
    attempts: number | null;
    running: number | null;
    execution_started_at: number | null;
    created_at: number | null;
  }[];
  const total = countRows(db, 'cf_agents_jobs');
  const items = takeWithinBudget(rows, budget, (row): ScheduledJob => {
    let payload: JobPayload = {};
    try {
      payload = row.payload ? (JSON.parse(row.payload) as JobPayload) : {};
    } catch {
      payload = {};
    }
    const declared = payload.declared;
    const schedule = describeSchedule(declared?.schedule);
    return {
      id: row.id,
      capability: row.capability,
      fn: row.fn,
      declaredName: declared?.name ?? null,
      group: declared?.group ?? null,
      scheduleKind: schedule.kind,
      schedule: schedule.text,
      nextRunAt: toIso(row.time),
      attempts: row.attempts ?? 0,
      running: Boolean(row.running),
      executionStartedAt: toIso(row.execution_started_at),
      createdAt: toIso(row.created_at),
      payload: declared || !row.payload ? null : cap(row.payload, opts.maxTextChars),
    };
  });
  return { items, total, truncated: total > items.length };
}

function readCompactions(db: DatabaseSync, tables: Set<string>, opts: Required<ReadAgentOptions>, budget: OutputBudget): Section<Compaction> {
  if (!tables.has('cf_agents_session_compactions')) return { items: [], total: 0, truncated: false };
  const rows = db
    .prepare(
      `SELECT session_id, id, from_message_id, to_message_id, summary, created_at
       FROM cf_agents_session_compactions ORDER BY created_at DESC LIMIT ?`,
    )
    .all(opts.maxCompactions) as {
    session_id: string;
    id: string;
    from_message_id: string;
    to_message_id: string;
    summary: string;
    created_at: number;
  }[];
  const total = countRows(db, 'cf_agents_session_compactions');
  const items = takeWithinBudget(rows, budget, (row) => ({
    sessionId: row.session_id,
    id: row.id,
    fromMessageId: row.from_message_id,
    toMessageId: row.to_message_id,
    summary: cap(row.summary, opts.maxTextChars),
    createdAt: toIso(row.created_at),
  }));
  return { items, total, truncated: total > items.length };
}

function readTaskRuns(db: DatabaseSync, tables: Set<string>): { counts: TaskRunCounts; submissions: number } | null {
  if (!tables.has('cf_agents_task_runs')) return null;
  const rows = db.prepare('SELECT definition, status, COUNT(*) AS n FROM cf_agents_task_runs GROUP BY definition, status').all() as {
    definition: string;
    status: string;
    n: number;
  }[];
  let total = 0;
  const byStatus: Record<string, number> = {};
  const byDefinition: Record<string, number> = {};
  for (const row of rows) {
    total += row.n;
    byStatus[row.status] = (byStatus[row.status] ?? 0) + row.n;
    byDefinition[row.definition] = (byDefinition[row.definition] ?? 0) + row.n;
  }
  const status = topCounts(byStatus);
  const definition = topCounts(byDefinition);
  return {
    counts: { total, byStatus: status.kept, byDefinition: definition.kept, keysTruncated: status.truncated || definition.truncated },
    submissions: byDefinition[SUBMISSION_DEFINITION] ?? 0,
  };
}

function readSubmissions(tables: Set<string>, taskRuns: { submissions: number } | null, db: DatabaseSync): AgentSnapshot['submissions'] {
  const legacy = tables.has(LEGACY_SUBMISSIONS) ? countRows(db, LEGACY_SUBMISSIONS) : null;
  if (!taskRuns && legacy === null) return null;
  return { total: (taskRuns?.submissions ?? 0) + (legacy ?? 0), legacyTable: legacy };
}

function readThinkConfig(db: DatabaseSync, tables: Set<string>, opts: Required<ReadAgentOptions>, budget: OutputBudget): AgentSnapshot['thinkConfig'] {
  if (!tables.has('think_config')) return { items: [], total: 0, truncated: false };
  const rows = db.prepare('SELECT key, value FROM think_config ORDER BY key LIMIT ?').all(opts.maxConfigRows) as { key: string; value: string }[];
  const total = countRows(db, 'think_config');
  const items = takeWithinBudget(rows, budget, (row) => ({ key: row.key, value: cap(String(row.value), opts.maxTextChars) }));
  return { items, total, truncated: total > items.length };
}

const DEFAULT_OPTIONS: Required<Omit<ReadAgentOptions, 'sessionId'>> = {
  maxMessages: 50,
  maxTextChars: 2000,
  maxToolCalls: 20,
  maxBlocks: 50,
  maxJobs: 50,
  maxCompactions: 20,
  maxConfigRows: 50,
  maxOutputBytes: DEFAULT_OUTPUT_BUDGET_BYTES,
};

export function readAgent(file: string, options: ReadAgentOptions = {}, read: DbReadOptions = {}): AgentSnapshot {
  const opts = { ...DEFAULT_OPTIONS, ...options } as Required<ReadAgentOptions>;
  return withReadOnlyDb(file, (db) => {
    const present = tableNames(db);
    const tables = new Set(present);
    const budget: OutputBudget = { maxBytes: opts.maxOutputBytes, usedBytes: 0, exhausted: false };
    const tablesPresent = present.slice(0, MAX_TABLES);
    const taskRuns = readTaskRuns(db, tables);
    const head = {
      file,
      instanceName: readInstanceName(db, tables),
      tablesPresent,
      tablesTruncated: present.length > tablesPresent.length,
      missingTables: KNOWN_TABLES.filter((table) => !tables.has(table)),
      taskRuns: taskRuns?.counts ?? null,
      submissions: readSubmissions(tables, taskRuns, db),
    };
    charge(budget, head);
    const contextBlocks = readContextBlocks(db, tables, opts, budget);
    const scheduledJobs = readJobs(db, tables, opts, budget);
    const compactions = readCompactions(db, tables, opts, budget);
    const thinkConfig = readThinkConfig(db, tables, opts, budget);
    const { messages, tree, sessions } = readMessages(db, tables, opts, budget);
    return { ...head, sessions, contextBlocks, messages, tree, compactions, scheduledJobs, thinkConfig, outputBudget: budget };
  }, read);
}
