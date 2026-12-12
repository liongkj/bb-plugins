import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { cap, containedReal, realPathOrNull, tableNames, toIso, withReadOnlyDb, type Capped, type DbReadOptions } from './state.js';

export type AttrValue = null | boolean | number | string | AttrValue[] | { [key: string]: AttrValue };
export type Attributes = Record<string, AttrValue>;

const MAX_DEPTH = 32;

const JsonbType = {
  Null: 0,
  True: 1,
  False: 2,
  Int: 3,
  Int5: 4,
  Float: 5,
  Float5: 6,
  Text: 7,
  TextJ: 8,
  Text5: 9,
  TextRaw: 10,
  Array: 11,
  Object: 12,
} as const;

const utf8 = new TextDecoder('utf-8', { fatal: false });

function readHeader(bytes: Uint8Array, offset: number): { type: number; start: number; end: number } {
  const first = bytes[offset];
  if (first === undefined) throw new Error(`jsonb: header past end at ${offset}`);
  const type = first & 0x0f;
  const sizeCode = first >> 4;
  let start = offset + 1;
  let size = sizeCode;
  if (sizeCode >= 12) {
    const width = 1 << (sizeCode - 12);
    size = 0;
    for (let i = 0; i < width; i++) {
      const byte = bytes[start + i];
      if (byte === undefined) throw new Error('jsonb: truncated size field');
      size = size * 256 + byte;
    }
    start += width;
  }
  const end = start + size;
  if (end > bytes.length) throw new Error(`jsonb: element at ${offset} overruns blob (${end} > ${bytes.length})`);
  return { type, start, end };
}

function parseInteger(text: string, radix: 10 | 16): number | string {
  const negative = text.startsWith('-');
  const digits = text.replace(/^[-+]/, '').replace(/^0x/i, '');
  const big = BigInt(radix === 16 ? `0x${digits}` : digits) * (negative ? -1n : 1n);
  return big <= BigInt(Number.MAX_SAFE_INTEGER) && big >= BigInt(Number.MIN_SAFE_INTEGER) ? Number(big) : big.toString();
}

function unescapeJson5(text: string): string {
  const normalized = text
    .replace(/\\\r?\n|\\\u2028|\\\u2029/g, '')
    .replace(/\\x([0-9a-fA-F]{2})/g, '\\u00$1')
    .replace(/\\'/g, "'")
    .replace(/\\v/g, '\\u000b')
    .replace(/\\0/g, '\\u0000');
  return JSON.parse(`"${normalized}"`) as string;
}

function decodeElement(bytes: Uint8Array, offset: number, depth: number): { value: AttrValue; next: number } {
  if (depth > MAX_DEPTH) throw new Error('jsonb: nesting too deep');
  const { type, start, end } = readHeader(bytes, offset);
  const text = () => utf8.decode(bytes.subarray(start, end));
  switch (type) {
    case JsonbType.Null:
      return { value: null, next: end };
    case JsonbType.True:
      return { value: true, next: end };
    case JsonbType.False:
      return { value: false, next: end };
    case JsonbType.Int:
      return { value: parseInteger(text(), 10), next: end };
    case JsonbType.Int5:
      return { value: parseInteger(text(), 16), next: end };
    case JsonbType.Float:
    case JsonbType.Float5:
      return { value: Number(text()), next: end };
    case JsonbType.Text:
    case JsonbType.TextRaw:
      return { value: text(), next: end };
    case JsonbType.TextJ:
      return { value: JSON.parse(`"${text()}"`) as string, next: end };
    case JsonbType.Text5:
      return { value: unescapeJson5(text()), next: end };
    case JsonbType.Array: {
      const items: AttrValue[] = [];
      for (let cursor = start; cursor < end; ) {
        const child = decodeElement(bytes, cursor, depth + 1);
        items.push(child.value);
        cursor = child.next;
      }
      return { value: items, next: end };
    }
    case JsonbType.Object: {
      const object: { [key: string]: AttrValue } = {};
      for (let cursor = start; cursor < end; ) {
        const key = decodeElement(bytes, cursor, depth + 1);
        if (typeof key.value !== 'string') throw new Error(`jsonb: non-text object key at ${cursor}`);
        const value = decodeElement(bytes, key.next, depth + 1);
        object[key.value] = value.value;
        cursor = value.next;
      }
      return { value: object, next: end };
    }
    default:
      throw new Error(`jsonb: reserved element type ${type} at ${offset}`);
  }
}

/**
 * Miniflare's trace store writes span attributes with `jsonb(...)`, so the blob is SQLite's
 * binary JSON format (https://sqlite.org/jsonb.html). Text input is accepted as plain JSON.
 */
export function decodeAttributes(blob: Uint8Array | string | null | undefined): Attributes {
  if (blob === null || blob === undefined || blob.length === 0) return {};
  const value = typeof blob === 'string' ? (JSON.parse(blob) as AttrValue) : decodeElement(blob, 0, 0).value;
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('span attributes are not an object');
  return value;
}

export type ModelCall = {
  spanId: string;
  model: string | null;
  provider: string | null;
  finishReason: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  timeToFirstChunkMs: number | null;
  offsetMs: number;
  durationMs: number | null;
  outcome: string | null;
  error: string | null;
};

export type ToolExecution = {
  spanId: string;
  name: string;
  callId: string | null;
  offsetMs: number;
  durationMs: number | null;
  outcome: string | null;
  error: string | null;
};

export type TimelineEntry = {
  spanId: string;
  parentId: string | null;
  name: string;
  depth: number;
  offsetMs: number;
  durationMs: number | null;
  outcome: string | null;
  error: string | null;
};

export type TurnLog = { level: string | null; message: Capped; at: string | null };

export type Usage = {
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  cacheReadInputTokens: number | null;
  reasoningOutputTokens: number | null;
};

export type Turn = {
  traceId: string;
  spanId: string;
  startedAt: string | null;
  startMs: number;
  durationMs: number | null;
  status: string;
  error: string | null;
  agentName: string | null;
  instanceName: string | null;
  sessionId: string | null;
  requestId: string | null;
  trigger: string | null;
  channel: string | null;
  provider: string | null;
  model: string | null;
  finishReason: string | null;
  usage: Usage | null;
  modelCalls: ModelCall[];
  toolCalls: ToolExecution[];
  persistSteps: TimelineEntry[];
  timeline: TimelineEntry[];
  storageOps: number;
  spanCount: number;
  logs: TurnLog[];
  truncated: { spans: boolean; timeline: boolean; modelCalls: boolean; toolCalls: boolean; persistSteps: boolean; logs: boolean };
  decodeErrors: number;
};

export type TurnsResult = {
  file: string;
  missingTables: string[];
  turns: Turn[];
  totalTurns: number;
  truncated: boolean;
  rootDecodeErrors: number;
};

export type ReadTurnsOptions = {
  instanceName?: string;
  conversationId?: string;
  limit?: number;
  maxSpansPerTurn?: number;
  maxTimeline?: number;
  maxModelCalls?: number;
  maxToolCalls?: number;
  maxPersistSteps?: number;
  maxLogs?: number;
  maxErrorChars?: number;
};

type SpanRow = {
  trace_id: string;
  span_id: string;
  parent_id: string | null;
  name: string | null;
  start_ms: number | null;
  duration_ms: number | null;
  outcome: string | null;
  error: string | null;
  attributes: Uint8Array | string | null;
  depth?: number;
};

// Same relative path under `.cloudflare/state/v3` (cf dev, observed with cf 1.1.0) and legacy `.wrangler/state/v3`.
const TRACE_STORE_DIR = join('observability', 'miniflare-wobs-trace-store');
const STORAGE_SPAN = /^durable_object_storage_/;

export function listTraceStores(stateDir: string): string[] {
  const realState = realPathOrNull(stateDir);
  const dir = realState === null ? null : containedReal(realState, join(stateDir, TRACE_STORE_DIR));
  if (dir === null) return [];
  try {
    return readdirSync(dir)
      .filter((name) => name.endsWith('.sqlite') && name !== 'metadata.sqlite')
      .sort()
      .map((name) => containedReal(realState as string, join(dir, name)))
      .filter((file): file is string => file !== null && statSync(file).isFile());
  } catch {
    return [];
  }
}

function str(attrs: Attributes, key: string): string | null {
  const value = attrs[key];
  return typeof value === 'string' ? value : null;
}

function num(attrs: Attributes, key: string): number | null {
  const value = attrs[key];
  return typeof value === 'number' ? value : null;
}

function safeDecode(row: SpanRow, onError: () => void): Attributes {
  try {
    return decodeAttributes(row.attributes);
  } catch {
    onError();
    return {};
  }
}

function usageOf(attrs: Attributes): Usage | null {
  const usage = {
    inputTokens: num(attrs, 'gen_ai.usage.input_tokens'),
    outputTokens: num(attrs, 'gen_ai.usage.output_tokens'),
    totalTokens: num(attrs, 'cloudflare.agents.usage.total_tokens'),
    cacheReadInputTokens: num(attrs, 'gen_ai.usage.cache_read.input_tokens'),
    reasoningOutputTokens: num(attrs, 'gen_ai.usage.reasoning.output_tokens'),
  };
  return Object.values(usage).every((value) => value === null) ? null : usage;
}

function matchesFilter(attrs: Attributes, opts: ReadTurnsOptions): boolean {
  if (opts.instanceName !== undefined && str(attrs, 'cloudflare.agents.session.name') !== opts.instanceName) return false;
  if (opts.conversationId !== undefined) {
    const ids = [str(attrs, 'cloudflare.agents.session.id'), str(attrs, 'gen_ai.conversation.id')];
    if (!ids.includes(opts.conversationId)) return false;
  }
  return true;
}

function descendants(db: DatabaseSync, root: SpanRow, max: number): SpanRow[] {
  return db
    .prepare(
      `WITH RECURSIVE tree(span_id, depth) AS (
         SELECT ?, 0
         UNION ALL
         SELECT s.span_id, tree.depth + 1 FROM spans s JOIN tree ON s.parent_id = tree.span_id
         WHERE s.trace_id = ? AND tree.depth < 64
       )
       SELECT s.trace_id, s.span_id, s.parent_id, s.name, s.start_ms, s.duration_ms, s.outcome, s.error, s.attributes, tree.depth
       FROM tree JOIN spans s ON s.trace_id = ? AND s.span_id = tree.span_id
       WHERE tree.depth > 0
       ORDER BY s.start_ms ASC, tree.depth ASC
       LIMIT ?`,
    )
    .all(root.span_id, root.trace_id, root.trace_id, max + 1) as SpanRow[];
}

function readLogs(db: DatabaseSync, traceId: string, spanIds: string[], opts: Required<Omit<ReadTurnsOptions, 'instanceName' | 'conversationId'>>) {
  const rows = db
    .prepare(
      `SELECT level, message, ts_ms FROM logs
       WHERE trace_id = ? AND span_id IN (SELECT value FROM json_each(?))
       ORDER BY ts_ms ASC, seq ASC LIMIT ?`,
    )
    .all(traceId, JSON.stringify(spanIds), opts.maxLogs + 1) as { level: string | null; message: string | null; ts_ms: number | null }[];
  return {
    logs: rows.slice(0, opts.maxLogs).map((row) => ({ level: row.level, message: cap(row.message ?? '', opts.maxErrorChars), at: toIso(row.ts_ms) })),
    truncated: rows.length > opts.maxLogs,
  };
}

function buildTurn(
  db: DatabaseSync,
  root: SpanRow,
  rootAttrs: Attributes,
  hasLogs: boolean,
  opts: Required<Omit<ReadTurnsOptions, 'instanceName' | 'conversationId'>>,
): Turn {
  let decodeErrors = 0;
  const startMs = root.start_ms ?? 0;
  const capError = (error: string | null) => (error === null ? null : cap(error, opts.maxErrorChars).text);
  const fetched = descendants(db, root, opts.maxSpansPerTurn);
  const spans = fetched.slice(0, opts.maxSpansPerTurn);
  const entry = (row: SpanRow): TimelineEntry => ({
    spanId: row.span_id,
    parentId: row.parent_id,
    name: row.name ?? '',
    depth: row.depth ?? 0,
    offsetMs: (row.start_ms ?? startMs) - startMs,
    durationMs: row.duration_ms,
    outcome: row.outcome,
    error: capError(row.error),
  });

  const modelCalls: ModelCall[] = [];
  const toolCalls: ToolExecution[] = [];
  const persistSteps: TimelineEntry[] = [];
  const timeline: TimelineEntry[] = [];
  let invokeAttrs: Attributes | null = null;
  let storageOps = 0;
  let toolTotal = 0;
  let modelTotal = 0;
  let persistTotal = 0;

  for (const row of spans) {
    const name = row.name ?? '';
    if (STORAGE_SPAN.test(name)) {
      storageOps++;
      continue;
    }
    timeline.push(entry(row));
    const isModel = name.startsWith('chat ');
    const isTool = name.startsWith('execute_tool ');
    const isInvoke = name.startsWith('invoke_agent ');
    if (name.startsWith('persist_') && persistTotal++ < opts.maxPersistSteps) persistSteps.push(entry(row));
    if (!isModel && !isTool && !isInvoke) continue;
    const attrs = safeDecode(row, () => decodeErrors++);
    if (isInvoke) invokeAttrs ??= attrs;
    if (isModel && modelTotal++ < opts.maxModelCalls) {
      modelCalls.push({
        spanId: row.span_id,
        model: str(attrs, 'gen_ai.request.model') ?? (name.slice(5) || null),
        provider: str(attrs, 'gen_ai.provider.name'),
        finishReason: str(attrs, 'cloudflare.agents.response.finish_reason'),
        inputTokens: num(attrs, 'gen_ai.usage.input_tokens'),
        outputTokens: num(attrs, 'gen_ai.usage.output_tokens'),
        totalTokens: num(attrs, 'cloudflare.agents.usage.total_tokens'),
        timeToFirstChunkMs: num(attrs, 'gen_ai.response.time_to_first_chunk'),
        offsetMs: (row.start_ms ?? startMs) - startMs,
        durationMs: row.duration_ms,
        outcome: row.outcome,
        error: capError(row.error),
      });
    }
    if (isTool) {
      toolTotal++;
      if (toolCalls.length < opts.maxToolCalls) {
        toolCalls.push({
          spanId: row.span_id,
          name: str(attrs, 'gen_ai.tool.name') ?? name.slice('execute_tool '.length),
          callId: str(attrs, 'gen_ai.tool.call.id'),
          offsetMs: (row.start_ms ?? startMs) - startMs,
          durationMs: row.duration_ms,
          outcome: row.outcome,
          error: capError(row.error),
        });
      }
    }
  }

  const logResult = hasLogs
    ? readLogs(db, root.trace_id, [root.span_id, ...spans.map((row) => row.span_id)], opts)
    : { logs: [], truncated: false };
  const invoke = invokeAttrs ?? {};
  return {
    traceId: root.trace_id,
    spanId: root.span_id,
    startedAt: toIso(root.start_ms),
    startMs,
    durationMs: root.duration_ms,
    status: root.duration_ms === null ? 'running' : (root.outcome ?? 'ok'),
    error: capError(root.error),
    agentName: str(rootAttrs, 'gen_ai.agent.name'),
    instanceName: str(rootAttrs, 'cloudflare.agents.session.name'),
    sessionId: str(rootAttrs, 'cloudflare.agents.session.id'),
    requestId: str(rootAttrs, 'cloudflare.agents.turn.request_id'),
    trigger: str(rootAttrs, 'cloudflare.agents.turn.trigger'),
    channel: str(rootAttrs, 'cloudflare.agents.turn.channel'),
    provider: str(invoke, 'gen_ai.provider.name'),
    model: str(invoke, 'gen_ai.request.model'),
    finishReason: str(invoke, 'cloudflare.agents.response.finish_reason'),
    usage: usageOf(invoke),
    modelCalls,
    toolCalls,
    persistSteps,
    timeline: timeline.slice(0, opts.maxTimeline),
    storageOps,
    spanCount: spans.length,
    logs: logResult.logs,
    truncated: {
      spans: fetched.length > opts.maxSpansPerTurn,
      timeline: timeline.length > opts.maxTimeline,
      modelCalls: modelTotal > modelCalls.length,
      toolCalls: toolTotal > toolCalls.length,
      persistSteps: persistTotal > persistSteps.length,
      logs: logResult.truncated,
    },
    decodeErrors,
  };
}

const DEFAULT_OPTIONS = {
  limit: 20,
  maxSpansPerTurn: 500,
  maxTimeline: 60,
  maxModelCalls: 50,
  maxToolCalls: 50,
  maxPersistSteps: 30,
  maxLogs: 20,
  maxErrorChars: 1000,
};

/**
 * Turns are `chat_turn` spans. `conversationId` matches the Durable Object id
 * (`cloudflare.agents.session.id`), which Think also emits as `gen_ai.conversation.id`.
 * The newest `limit` matching turns are returned, oldest first.
 */
export function readTurns(traceDbFile: string, options: ReadTurnsOptions = {}, read: DbReadOptions = {}): TurnsResult {
  const opts = { ...DEFAULT_OPTIONS, ...options };
  return withReadOnlyDb(traceDbFile, (db) => {
    const tables = new Set(tableNames(db));
    const missingTables = ['spans', 'logs'].filter((table) => !tables.has(table));
    if (!tables.has('spans')) return { file: traceDbFile, missingTables, turns: [], totalTurns: 0, truncated: false, rootDecodeErrors: 0 };
    const roots = db
      .prepare(
        `SELECT trace_id, span_id, parent_id, name, start_ms, duration_ms, outcome, error, attributes
         FROM spans WHERE name = 'chat_turn' ORDER BY start_ms ASC`,
      )
      .all() as SpanRow[];
    let rootDecodeErrors = 0;
    const matching = roots
      .map((row) => ({ row, attrs: safeDecode(row, () => rootDecodeErrors++) }))
      .filter(({ attrs }) => matchesFilter(attrs, opts));
    const selected = matching.slice(Math.max(0, matching.length - opts.limit));
    const turns = selected.map(({ row, attrs }) => buildTurn(db, row, attrs, tables.has('logs'), opts));
    return {
      file: traceDbFile,
      missingTables,
      turns,
      totalTurns: matching.length,
      truncated: matching.length > selected.length,
      rootDecodeErrors,
    };
  }, read);
}
