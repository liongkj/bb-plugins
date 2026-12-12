import { z } from 'zod';
import {
  assertAccountId,
  CloudflareApiError,
  collectCursor,
  collectPages,
  type CloudflareClient,
  TOKEN_DASHBOARD_URL,
} from './cloudflare.js';
import type { TurnsResultOutput } from './contract.js';
import type { AttrValue, Attributes, ModelCall, TimelineEntry, ToolExecution, Turn, TurnLog, Usage } from './trace.js';

/**
 * Read-only Cloudflare operations behind `bb think connect|trace --remote|deployed|memory`.
 * Every contract here comes from Cloudflare's OpenAPI schema (github.com/cloudflare/api-schemas) and the
 * developers.cloudflare.com pages cited in skills/cloudflare-think/references/cloudflare-account.md, and is
 * UNVERIFIED-LIVE: no Cloudflare account was available while writing it. Paths, query keys and
 * request bodies were cross-checked against the cf CLI 1.1.0 command schemas (agent-memory,
 * durable-objects, agents traces) on 2026-12-12; cf ships no response schemas, so the response
 * shapes below still come from the docs.
 */

// ---------------------------------------------------------------------------------------------
// Permissions (one of each list suffices). Printed by `connect` and documented in the skill.

export const PERMISSIONS = {
  connect: 'none beyond a valid, active token',
  trace: 'Account › Workers Observability › Read (or Workers Metadata Read-Only)',
  deployed: 'Account › Workers Scripts › Read (or Workers Metadata Read-Only)',
  memory: 'Account › Agent Memory › Write (Cloudflare defines no read-only Agent Memory permission)',
} as const;

const MEMORY_ACCESS_HINT =
  'Agent Memory is a private beta: the account must be enrolled, and the token needs Account › Agent Memory › Write.';
/**
 * cf's typed config (cf 1.1.0) has `worker.observability.traces` but no `agents` key, while Cloudflare's
 * tracing docs require `observability.agents.enabled` (shown in Wrangler form). How cf sets that flag is
 * UNVERIFIED, so the hint names both forms instead of guessing a cf key.
 */
export const TRACE_OPT_IN =
  'deploy the Worker with traces on (cloudflare.config.ts: `worker.observability: { traces: { enabled: true } }`, then `cf deploy`) '
  + 'and with the agent-traces opt-in `observability.agents.enabled = true` (documented in Wrangler form; cf\'s typed config has no `agents` key yet, so this is UNVERIFIED under cf)';
const TRACE_ACCESS_HINT = `The agent traces API is beta: ${TRACE_OPT_IN}.`;

// ---------------------------------------------------------------------------------------------
// Tokens and accounts

const tokenVerify = z.object({
  id: z.string(),
  status: z.enum(['active', 'disabled', 'expired']),
  expires_on: z.string().optional(),
  not_before: z.string().optional(),
}).passthrough();

export type TokenCheck = {
  kind: 'user' | 'account';
  id: string;
  status: 'active' | 'disabled' | 'expired';
  active: boolean;
  expiresOn: string | null;
  notBefore: string | null;
};

/**
 * `/user/tokens/verify` only verifies user tokens; account tokens (`cfat_`) need
 * `/accounts/{id}/tokens/verify`. An unprefixed token is tried as a user token first and,
 * on 401 with an account id at hand, as an account token.
 */
export async function verifyToken(client: CloudflareClient, options: { accountId?: string; signal?: AbortSignal } = {}): Promise<TokenCheck> {
  const accountId = options.accountId ? assertAccountId(options.accountId) : undefined;
  const viaAccount = async (id: string) => toCheck('account', (await client.request(`/accounts/${id}/tokens/verify`, { schema: tokenVerify, signal: options.signal })).result);
  if (client.tokenKind === 'account') {
    if (!accountId) {
      throw new CloudflareApiError({
        kind: 'bad_request',
        message: 'an account API token (cfat_…) can only be verified against its account',
        hint: 'Pass --account <account id> (32 hex characters from the dashboard URL).',
      });
    }
    return viaAccount(accountId);
  }
  try {
    return toCheck('user', (await client.request('/user/tokens/verify', { schema: tokenVerify, signal: options.signal })).result);
  } catch (error) {
    if (!(error instanceof CloudflareApiError) || error.status !== 401 || client.tokenKind !== 'unknown') throw error;
    if (accountId) return viaAccount(accountId);
    if (error.codes.includes(1000)) {
      throw new CloudflareApiError({
        kind: error.kind,
        status: error.status,
        errors: error.errors,
        endpoint: error.endpoint,
        message: error.message,
        hint: 'Cloudflare rejected this as a user API token (code 1000). If it is an account-owned API token (legacy unprefixed tokens can be), '
          + 're-run with --account <account id> (32 hex characters from the dashboard URL) so it is verified against its account. '
          + `Otherwise it is expired or revoked: create a new token at ${TOKEN_DASHBOARD_URL}.`,
      });
    }
    throw error;
  }
}

function toCheck(kind: TokenCheck['kind'], result: z.infer<typeof tokenVerify>): TokenCheck {
  return {
    kind,
    id: result.id,
    status: result.status,
    active: result.status === 'active',
    expiresOn: result.expires_on ?? null,
    notBefore: result.not_before ?? null,
  };
}

const account = z.object({ id: z.string(), name: z.string(), type: z.string().optional() }).passthrough();
export type Account = { id: string; name: string; type: string | null };

export async function listAccounts(client: CloudflareClient, options: { signal?: AbortSignal; max?: number } = {}) {
  const page = await collectPages(client, '/accounts', { schema: z.array(account), signal: options.signal, perPage: 50, maxItems: options.max ?? 200 });
  return { accounts: page.items.map((a): Account => ({ id: a.id, name: a.name, type: a.type ?? null })), truncated: page.truncated };
}

export type ProbeState = 'granted' | 'denied' | 'unavailable' | 'error';
export type Probe = { capability: 'trace' | 'deployed' | 'memory'; state: ProbeState; detail: string; permission: string };

/** No API reports a token's permissions, so `connect status` probes one cheap read per capability. */
export async function probeCapabilities(client: CloudflareClient, options: { accountId: string; signal?: AbortSignal }): Promise<Probe[]> {
  const id = assertAccountId(options.accountId);
  const probes: [Probe['capability'], string, Record<string, number>][] = [
    ['trace', `/accounts/${id}/workers/observability/agents/traces`, { per_page: 1 }],
    ['deployed', `/accounts/${id}/workers/durable_objects/namespaces`, { per_page: 1 }],
    ['memory', `/accounts/${id}/agent-memory/namespaces`, { per_page: 1 }],
  ];
  return Promise.all(
    probes.map(async ([capability, path, query]): Promise<Probe> => {
      const permission = PERMISSIONS[capability];
      try {
        await client.request(path, { query, schema: z.unknown(), signal: options.signal });
        return { capability, state: 'granted', detail: 'ok', permission };
      } catch (error) {
        if (!(error instanceof CloudflareApiError)) throw error;
        if (error.kind === 'aborted') throw error;
        if (error.status === 401 || error.status === 403) return { capability, state: 'denied', detail: `HTTP ${error.status}`, permission };
        if (error.status === 404) return { capability, state: 'unavailable', detail: 'HTTP 404 (not enabled for this account?)', permission };
        return { capability, state: 'error', detail: error.message, permission };
      }
    }),
  );
}

// ---------------------------------------------------------------------------------------------
// Remote turns: agent traces API → the local `Turn` shape

const traceSummary = z.object({
  traceId: z.string(),
  rootSpanName: z.string().optional(),
  rootTransactionName: z.string().optional(),
  services: z.array(z.string()).optional().default([]),
  agents: z.array(z.string()).optional().default([]),
  conversationIds: z.array(z.string()).optional().default([]),
  spans: z.number().optional(),
  traceStartMs: z.number(),
  traceEndMs: z.number().optional(),
  traceDurationMs: z.number().optional(),
  lastActivityMs: z.number().optional(),
  llmCallCount: z.number().optional(),
  llmErrorCount: z.number().optional(),
  toolCallCount: z.number().optional(),
  toolErrorCount: z.number().optional(),
  errorCount: z.number().optional(),
  errors: z.array(z.string()).optional(),
  inputTokens: z.number().nullable().optional(),
  outputTokens: z.number().nullable().optional(),
  totalTokens: z.number().nullable().optional(),
  models: z.array(z.string()).optional().default([]),
  providers: z.array(z.string()).optional().default([]),
}).passthrough();
type TraceSummary = z.infer<typeof traceSummary>;

const telemetryEvent = z.object({
  dataset: z.string().optional(),
  timestamp: z.number(),
  source: z.union([z.string(), z.record(z.string(), z.unknown())]).optional(),
  $metadata: z.object({
    id: z.string(),
    traceId: z.string().optional(),
    spanId: z.string().optional(),
    parentSpanId: z.string().optional(),
    spanName: z.string().optional(),
    spanStatus: z.enum(['unset', 'ok', 'error']).optional(),
    spanStatusMessage: z.string().optional(),
    startTime: z.number().optional(),
    endTime: z.number().optional(),
    duration: z.number().optional(),
    service: z.string().optional(),
    requestId: z.string().optional(),
    level: z.string().optional(),
    message: z.string().optional(),
    error: z.string().optional(),
    trigger: z.string().optional(),
  }).passthrough(),
  $workers: z.object({
    scriptName: z.string().optional(),
    durableObjectId: z.string().optional(),
    entrypoint: z.string().optional(),
  }).passthrough().optional(),
}).passthrough();
type TelemetryEvent = z.infer<typeof telemetryEvent>;

const cursorsInfo = z.object({ cursors: z.object({ after: z.string().nullable() }).optional() }).passthrough();
function afterCursor(info: unknown): string | null {
  const parsed = cursorsInfo.safeParse(info ?? {});
  return parsed.success ? parsed.data.cursors?.after ?? null : null;
}

export type RemoteTraceOptions = {
  accountId: string;
  /** Worker script name (`service` filter). */
  worker?: string;
  /** `Class` or `Class/instance`; the class filters server-side (gen_ai.agent.name), the instance client-side. */
  agent?: string;
  sinceMs: number;
  limit: number;
  now?: number;
  signal?: AbortSignal;
  maxEventsPerTrace?: number;
  maxErrorChars?: number;
};

export type RemoteTurnsResult = {
  source: 'agents-traces-api';
  accountId: string;
  window: { from: number; to: number };
  turns: Turn[];
  totalTraces: number;
  truncated: boolean;
  /** Fields the local trace has that this remote result could not fill (named precisely). */
  absent: string[];
  notes: string[];
};

type Span = {
  traceId: string;
  spanId: string;
  parentId: string | null;
  name: string;
  startMs: number;
  durationMs: number | null;
  outcome: string | null;
  error: string | null;
  attrs: Attributes;
  depth: number;
};

const MAX_TRACE_EVENTS = 2000;
const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

export function parseAgentFilter(agent: string | undefined): { className?: string; instance?: string } {
  if (!agent) return {};
  const slash = agent.indexOf('/');
  if (slash < 0) return { className: agent };
  const className = agent.slice(0, slash) || undefined;
  const instance = agent.slice(slash + 1) || undefined;
  return { className, instance };
}

/**
 * Remote Think turns from the beta agent traces API. That API returns only Agent spans
 * (invoke_agent, chat, execute_tool, tool_approval), so remote turns are rooted at
 * `invoke_agent` unless a `chat_turn` span shows up; persist and storage spans are absent.
 */
export async function queryThinkTurns(client: CloudflareClient, options: RemoteTraceOptions): Promise<RemoteTurnsResult> {
  const id = assertAccountId(options.accountId);
  const now = options.now ?? Date.now();
  const from = Math.max(now - Math.min(options.sinceMs, RETENTION_MS), now - RETENTION_MS);
  const limit = Math.max(1, Math.min(options.limit, 50));
  const { className, instance } = parseAgentFilter(options.agent);
  const maxErrorChars = options.maxErrorChars ?? 1000;
  const notes: string[] = [];

  const list = await collectCursor(client, `/accounts/${id}/workers/observability/agents/traces`, {
    schema: z.array(traceSummary),
    query: { service: options.worker, agent: className, from, to: now, per_page: Math.min(100, instance ? limit * 3 : limit) },
    signal: options.signal,
    permission: PERMISSIONS.trace,
    accessHint: TRACE_ACCESS_HINT,
    maxItems: instance ? Math.min(limit * 3, 150) : limit,
    maxPages: 5,
    nextCursor: afterCursor,
  });

  const turns: Turn[] = [];
  const seen = { chatTurn: false, persist: false, storage: false, logs: false, cfAttrs: false, sessionName: false, usage: false };
  for (const summary of list.items) {
    let events: TelemetryEvent[] = [];
    let eventsTruncated = false;
    if (isDotSegment(summary.traceId)) {
      notes.push(`trace "${summary.traceId}" is not a valid trace id; showing the trace summary only`);
      turns.push(...turnsFromEvents(summary, [], false, maxErrorChars, seen));
      continue;
    }
    try {
      const page = await collectCursor(client, `/accounts/${id}/workers/observability/agents/traces/${encodeURIComponent(summary.traceId)}/events`, {
        schema: z.array(telemetryEvent),
        query: { per_page: 500 },
        signal: options.signal,
        permission: PERMISSIONS.trace,
        maxItems: Math.min(options.maxEventsPerTrace ?? 1000, MAX_TRACE_EVENTS),
        maxPages: 5,
        nextCursor: afterCursor,
      });
      events = page.items;
      eventsTruncated = page.truncated;
    } catch (error) {
      if (!(error instanceof CloudflareApiError) || ['aborted', 'unauthorized', 'forbidden', 'rate_limited'].includes(error.kind)) throw error;
      notes.push(`trace ${summary.traceId}: spans unavailable (${error.message}); showing the trace summary only`);
    }
    const built = turnsFromEvents(summary, events, eventsTruncated, maxErrorChars, seen);
    turns.push(...built);
  }

  const filtered = instance
    ? turns.filter((turn) => [turn.instanceName, turn.sessionId].includes(instance))
    : turns;
  if (instance && turns.length > 0 && filtered.length === 0 && !seen.sessionName) {
    notes.push(`no turn carried gen_ai.agent.id or cloudflare.agents.session.name, so instance "${instance}" could only be matched against gen_ai.conversation.id`);
  }
  filtered.sort((a, b) => a.startMs - b.startMs);
  const selected = filtered.slice(Math.max(0, filtered.length - limit));

  const absent: string[] = [];
  if (!seen.chatTurn) absent.push('chat_turn spans (the agent traces API returns only invoke_agent/chat/execute_tool spans; turns are rooted at invoke_agent)');
  if (!seen.persist) absent.push('persist_* steps (not exported by the agent traces API)');
  if (!seen.storage) absent.push('durable_object_storage_* spans (storageOps is 0 because it was not measured)');
  if (!seen.logs) absent.push('console logs (not part of agent trace events)');
  if (!seen.sessionName) absent.push('instance names (neither gen_ai.agent.id nor cloudflare.agents.session.name was found on remote spans)');
  if (!seen.usage) absent.push('per-span token usage (gen_ai.usage.* not found; trace-level totals used where available)');
  if (!seen.cfAttrs) absent.push('cloudflare.agents.* attributes (trigger, channel, request id, finish reason)');
  if (list.items.length === 0) {
    notes.push(`No agent traces in the window. To record them, ${TRACE_OPT_IN}. Retention is 7 days. Console logs are not agent traces: \`cf observability tail --worker <name>\` streams them (needs Workers Logs).`);
  }

  return {
    source: 'agents-traces-api',
    accountId: id,
    window: { from, to: now },
    turns: selected,
    totalTraces: list.items.length,
    truncated: list.truncated || filtered.length > selected.length,
    absent: turns.length === 0 ? [] : absent,
    notes,
  };
}

/** Wrap remote turns in the local `TurnsResultOutput` so `formatTurns` renders them unchanged. */
export function asTurnsResultOutput(result: RemoteTurnsResult, label = `cloudflare account ${result.accountId}`): TurnsResultOutput {
  return {
    path: label,
    searched: label,
    stateDir: label,
    stores: [{ file: 'Workers Observability agent traces API', missingTables: [], totalTurns: result.turns.length, rootDecodeErrors: 0, error: null }],
    turns: result.turns,
    totalTurns: result.turns.length,
    truncated: result.truncated,
    budgetExhausted: false,
  };
}

function toAttr(value: unknown, depth = 0): AttrValue | undefined {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (depth > 8) return undefined;
  if (Array.isArray(value)) return value.map((v) => toAttr(v, depth + 1)).filter((v): v is AttrValue => v !== undefined);
  if (typeof value === 'object') {
    const out: Record<string, AttrValue> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const attr = toAttr(v, depth + 1);
      if (attr !== undefined) out[k] = attr;
    }
    return out;
  }
  return undefined;
}

/**
 * Where span attributes sit in a TelemetryEvent is not documented (UNVERIFIED-LIVE): look in
 * `source` (flat), `source.attributes`, then top-level dotted keys.
 */
function attributesOf(event: TelemetryEvent): Attributes {
  const out: Attributes = {};
  const merge = (record: unknown) => {
    if (record === null || typeof record !== 'object' || Array.isArray(record)) return;
    for (const [key, value] of Object.entries(record as Record<string, unknown>)) {
      if (!key.includes('.') || key in out) continue;
      const attr = toAttr(value);
      if (attr !== undefined) out[key] = attr;
    }
  };
  const source = typeof event.source === 'object' ? event.source : undefined;
  merge(source);
  merge(source?.attributes);
  merge(event);
  return out;
}

function str(attrs: Attributes, key: string): string | null {
  const value = attrs[key];
  return typeof value === 'string' ? value : null;
}

function num(attrs: Attributes, key: string): number | null {
  const value = attrs[key];
  if (typeof value === 'number') return value;
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value);
  return null;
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

function capText(text: string, max: number) {
  return text.length <= max ? { text, length: text.length, truncated: false } : { text: text.slice(0, max), length: text.length, truncated: true };
}

function iso(ms: number | null): string | null {
  return ms === null || !Number.isFinite(ms) || ms <= 0 ? null : new Date(ms).toISOString();
}

const ROOT_LIMITS = { maxSpansPerTurn: 500, maxTimeline: 60, maxModelCalls: 50, maxToolCalls: 50, maxLogs: 20 };

function turnsFromEvents(
  summary: TraceSummary,
  events: TelemetryEvent[],
  eventsTruncated: boolean,
  maxErrorChars: number,
  seen: Record<'chatTurn' | 'persist' | 'storage' | 'logs' | 'cfAttrs' | 'sessionName' | 'usage', boolean>,
): Turn[] {
  const capError = (error: string | null) => (error === null ? null : capText(error, maxErrorChars).text);
  const spans = new Map<string, Span>();
  const logs: { spanId: string | null; log: TurnLog; ms: number }[] = [];
  const byId = new Set<string>();
  for (const event of events) {
    const meta = event.$metadata;
    if (byId.has(meta.id)) continue;
    byId.add(meta.id);
    if (meta.spanName && meta.spanId) {
      const startMs = meta.startTime ?? event.timestamp;
      const durationMs = meta.duration ?? (meta.endTime !== undefined && meta.startTime !== undefined ? meta.endTime - meta.startTime : null);
      const attrs = attributesOf(event);
      if (Object.keys(attrs).some((key) => key.startsWith('cloudflare.agents.'))) seen.cfAttrs = true;
      if (str(attrs, 'gen_ai.agent.id') !== null || str(attrs, 'cloudflare.agents.session.name') !== null) seen.sessionName = true;
      if (usageOf(attrs) !== null) seen.usage = true;
      spans.set(meta.spanId, {
        traceId: meta.traceId ?? summary.traceId,
        spanId: meta.spanId,
        parentId: meta.parentSpanId ?? null,
        name: meta.spanName,
        startMs,
        durationMs,
        outcome: meta.spanStatus === 'error' ? 'error' : meta.spanStatus === 'ok' ? 'ok' : meta.spanStatus === 'unset' ? 'ok' : null,
        error: capError(meta.spanStatusMessage ?? meta.error ?? null),
        attrs,
        depth: 0,
      });
    } else if (meta.message || meta.error) {
      seen.logs = true;
      logs.push({
        spanId: meta.spanId ?? null,
        ms: event.timestamp,
        log: { level: meta.level ?? null, message: capText(meta.message ?? meta.error ?? '', maxErrorChars), at: iso(event.timestamp) },
      });
    }
  }

  const all = [...spans.values()];
  const isTurnRoot = (span: Span) => span.name === 'chat_turn';
  const isInvoke = (span: Span) => span.name.startsWith('invoke_agent');
  if (all.some(isTurnRoot)) seen.chatTurn = true;
  if (all.some((s) => s.name.startsWith('persist_'))) seen.persist = true;
  if (all.some((s) => s.name.startsWith('durable_object_storage_'))) seen.storage = true;

  const hasAncestor = (span: Span, test: (s: Span) => boolean) => {
    let cursor = span.parentId ? spans.get(span.parentId) : undefined;
    for (let hops = 0; cursor && hops < 64; hops++) {
      if (test(cursor)) return true;
      cursor = cursor.parentId ? spans.get(cursor.parentId) : undefined;
    }
    return false;
  };
  const roots = all.some(isTurnRoot)
    ? all.filter(isTurnRoot)
    : all.filter((span) => isInvoke(span) && !hasAncestor(span, isInvoke));

  if (roots.length === 0) return [summaryTurn(summary, eventsTruncated, capError)];
  const children = new Map<string, Span[]>();
  for (const span of all) {
    if (!span.parentId) continue;
    const list = children.get(span.parentId) ?? [];
    list.push(span);
    children.set(span.parentId, list);
  }
  roots.sort((a, b) => a.startMs - b.startMs);
  return roots.map((root) => buildRemoteTurn(root, children, logs, summary, roots.length === 1, eventsTruncated, capError));
}

function buildRemoteTurn(
  root: Span,
  children: Map<string, Span[]>,
  logs: { spanId: string | null; log: TurnLog; ms: number }[],
  summary: TraceSummary,
  onlyTurnInTrace: boolean,
  eventsTruncated: boolean,
  capError: (error: string | null) => string | null,
): Turn {
  const descendants: Span[] = [];
  const stack: [Span, number][] = (children.get(root.spanId) ?? []).map((s) => [s, 1]);
  const visited = new Set<string>([root.spanId]);
  let overflow = false;
  while (stack.length > 0) {
    const [span, depth] = stack.pop()!;
    if (visited.has(span.spanId) || depth > 64) continue;
    visited.add(span.spanId);
    if (descendants.length >= ROOT_LIMITS.maxSpansPerTurn) {
      overflow = true;
      break;
    }
    descendants.push({ ...span, depth });
    for (const child of children.get(span.spanId) ?? []) stack.push([child, depth + 1]);
  }
  descendants.sort((a, b) => a.startMs - b.startMs || a.depth - b.depth);

  const startMs = root.startMs;
  const entry = (span: Span): TimelineEntry => ({
    spanId: span.spanId,
    parentId: span.parentId,
    name: span.name,
    depth: span.depth,
    offsetMs: span.startMs - startMs,
    durationMs: span.durationMs,
    outcome: span.outcome,
    error: span.error,
  });

  const timeline: TimelineEntry[] = [];
  const modelCalls: ModelCall[] = [];
  const toolCalls: ToolExecution[] = [];
  const persistSteps: TimelineEntry[] = [];
  let storageOps = 0;
  let modelTotal = 0;
  let toolTotal = 0;
  let invokeAttrs: Attributes | null = root.name.startsWith('invoke_agent') ? root.attrs : null;
  for (const span of descendants) {
    if (span.name.startsWith('durable_object_storage_')) {
      storageOps++;
      continue;
    }
    timeline.push(entry(span));
    if (span.name.startsWith('persist_') && persistSteps.length < 30) persistSteps.push(entry(span));
    if (span.name.startsWith('invoke_agent')) invokeAttrs ??= span.attrs;
    if (span.name === 'chat' || span.name.startsWith('chat ')) {
      if (modelTotal++ < ROOT_LIMITS.maxModelCalls) {
        modelCalls.push({
          spanId: span.spanId,
          model: str(span.attrs, 'gen_ai.request.model') ?? (span.name.slice(5) || null),
          provider: str(span.attrs, 'gen_ai.provider.name'),
          finishReason: str(span.attrs, 'cloudflare.agents.response.finish_reason'),
          inputTokens: num(span.attrs, 'gen_ai.usage.input_tokens'),
          outputTokens: num(span.attrs, 'gen_ai.usage.output_tokens'),
          totalTokens: num(span.attrs, 'cloudflare.agents.usage.total_tokens'),
          timeToFirstChunkMs: num(span.attrs, 'gen_ai.response.time_to_first_chunk'),
          offsetMs: span.startMs - startMs,
          durationMs: span.durationMs,
          outcome: span.outcome,
          error: span.error,
        });
      }
    }
    if (span.name === 'execute_tool' || span.name.startsWith('execute_tool ')) {
      if (toolTotal++ < ROOT_LIMITS.maxToolCalls) {
        toolCalls.push({
          spanId: span.spanId,
          name: str(span.attrs, 'gen_ai.tool.name') ?? (span.name.slice('execute_tool '.length) || 'unknown'),
          callId: str(span.attrs, 'gen_ai.tool.call.id'),
          offsetMs: span.startMs - startMs,
          durationMs: span.durationMs,
          outcome: span.outcome,
          error: span.error,
        });
      }
    }
  }

  const invoke = invokeAttrs ?? {};
  const turnSpanIds = new Set([root.spanId, ...descendants.map((s) => s.spanId)]);
  const turnLogs = logs.filter((l) => l.spanId !== null && turnSpanIds.has(l.spanId)).sort((a, b) => a.ms - b.ms);
  const firstModel = modelCalls[0];
  const usage = usageOf(invoke) ?? sumUsage(modelCalls) ?? (onlyTurnInTrace ? summaryUsage(summary) : null);
  const attr = (key: string) => str(root.attrs, key) ?? str(invoke, key);

  return {
    traceId: root.traceId,
    spanId: root.spanId,
    startedAt: iso(startMs),
    startMs,
    durationMs: root.durationMs,
    status: root.durationMs === null ? 'running' : root.outcome ?? 'ok',
    error: root.error,
    agentName: attr('gen_ai.agent.name') ?? (onlyTurnInTrace ? summary.agents[0] ?? null : null) ?? (root.name.slice('invoke_agent '.length) || null),
    // Think sets gen_ai.agent.id to the Durable Object instance name on agent spans; session.name only rides lifecycle spans.
    instanceName: attr('cloudflare.agents.session.name') ?? attr('gen_ai.agent.id'),
    sessionId: attr('cloudflare.agents.session.id') ?? attr('gen_ai.conversation.id') ?? (onlyTurnInTrace ? summary.conversationIds[0] ?? null : null),
    requestId: attr('cloudflare.agents.turn.request_id'),
    trigger: attr('cloudflare.agents.turn.trigger'),
    channel: attr('cloudflare.agents.turn.channel'),
    provider: str(invoke, 'gen_ai.provider.name') ?? firstModel?.provider ?? (onlyTurnInTrace ? summary.providers[0] ?? null : null),
    model: str(invoke, 'gen_ai.request.model') ?? firstModel?.model ?? (onlyTurnInTrace ? summary.models[0] ?? null : null),
    finishReason: str(invoke, 'cloudflare.agents.response.finish_reason') ?? modelCalls.at(-1)?.finishReason ?? null,
    usage,
    modelCalls,
    toolCalls,
    persistSteps,
    timeline: timeline.slice(0, ROOT_LIMITS.maxTimeline),
    storageOps,
    spanCount: descendants.length,
    logs: turnLogs.slice(0, ROOT_LIMITS.maxLogs).map((l) => l.log),
    truncated: {
      spans: overflow || eventsTruncated,
      timeline: timeline.length > ROOT_LIMITS.maxTimeline,
      modelCalls: modelTotal > modelCalls.length,
      toolCalls: toolTotal > toolCalls.length,
      persistSteps: false,
      logs: turnLogs.length > ROOT_LIMITS.maxLogs,
    },
    decodeErrors: 0,
  };
}

function sumUsage(calls: ModelCall[]): Usage | null {
  const withTokens = calls.filter((c) => c.inputTokens !== null || c.outputTokens !== null);
  if (withTokens.length === 0) return null;
  const sum = (pick: (c: ModelCall) => number | null) => {
    const values = withTokens.map(pick).filter((v): v is number => v !== null);
    return values.length === 0 ? null : values.reduce((a, b) => a + b, 0);
  };
  return { inputTokens: sum((c) => c.inputTokens), outputTokens: sum((c) => c.outputTokens), totalTokens: sum((c) => c.totalTokens), cacheReadInputTokens: null, reasoningOutputTokens: null };
}

function summaryUsage(summary: TraceSummary): Usage | null {
  const usage = {
    inputTokens: summary.inputTokens ?? null,
    outputTokens: summary.outputTokens ?? null,
    totalTokens: summary.totalTokens ?? null,
    cacheReadInputTokens: null,
    reasoningOutputTokens: null,
  };
  return usage.inputTokens === null && usage.outputTokens === null && usage.totalTokens === null ? null : usage;
}

/** A trace whose spans could not be read still yields one turn built from the summary. */
function summaryTurn(summary: TraceSummary, eventsTruncated: boolean, capError: (error: string | null) => string | null): Turn {
  const failed = (summary.errorCount ?? 0) > 0;
  return {
    traceId: summary.traceId,
    spanId: '',
    startedAt: iso(summary.traceStartMs),
    startMs: summary.traceStartMs,
    durationMs: summary.traceDurationMs ?? (summary.traceEndMs !== undefined ? summary.traceEndMs - summary.traceStartMs : null),
    status: failed ? 'error' : 'ok',
    error: capError(summary.errors?.[0] ?? null),
    agentName: summary.agents[0] ?? null,
    instanceName: null,
    sessionId: summary.conversationIds[0] ?? null,
    requestId: null,
    trigger: null,
    channel: null,
    provider: summary.providers[0] ?? null,
    model: summary.models[0] ?? null,
    finishReason: null,
    usage: summaryUsage(summary),
    modelCalls: [],
    toolCalls: [],
    persistSteps: [],
    timeline: [],
    storageOps: 0,
    spanCount: summary.spans ?? 0,
    logs: [],
    truncated: { spans: true, timeline: false, modelCalls: false, toolCalls: false, persistSteps: false, logs: false },
    decodeErrors: 0,
  };
}

// ---------------------------------------------------------------------------------------------
// Deployed agents: Durable Object namespaces

const namespace = z.object({
  id: z.string().optional(),
  name: z.string().optional(),
  script: z.string().optional(),
  class: z.string().optional(),
  use_sqlite: z.boolean().optional(),
}).passthrough();

const objectItem = z.object({ id: z.string().optional(), hasStoredData: z.boolean().optional() }).passthrough();
const objectsInfo = z.object({ count: z.number().optional(), cursor: z.string().optional() }).passthrough();

export type DeployedNamespace = {
  id: string | null;
  name: string | null;
  script: string | null;
  className: string | null;
  useSqlite: boolean | null;
  looksLikeAgent: boolean;
  reason: string;
  objects: { sample: string[]; listed: number; withStoredData: number; truncated: boolean } | null;
  objectsError: string | null;
};

export type DeployedAgentsResult = {
  accountId: string;
  namespaces: DeployedNamespace[];
  totalNamespaces: number;
  agentNamespaces: number;
  truncated: boolean;
};

const AGENT_CLASS = /think|agent|chat|assistant|bot/i;

/** Agent and Think classes need SQLite-backed Durable Objects; the class name is a heuristic. */
export function classifyNamespace(ns: { class?: string; use_sqlite?: boolean }): { looksLikeAgent: boolean; reason: string } {
  if (!ns.class) return { looksLikeAgent: false, reason: 'no class name' };
  if (ns.use_sqlite === false) return { looksLikeAgent: false, reason: 'KV-backed storage (Agents need SQLite-backed Durable Objects)' };
  if (AGENT_CLASS.test(ns.class)) return { looksLikeAgent: true, reason: `class name ${ns.class} looks like an Agent/Think class${ns.use_sqlite ? ', SQLite-backed' : ''}` };
  return { looksLikeAgent: false, reason: 'class name does not look like an Agent/Think class' };
}

export async function listDeployedAgents(
  client: CloudflareClient,
  options: { accountId: string; signal?: AbortSignal; all?: boolean; worker?: string; objects?: boolean; maxNamespaces?: number; maxObjects?: number; maxNamespacesWithObjects?: number },
): Promise<DeployedAgentsResult> {
  const id = assertAccountId(options.accountId);
  const page = await collectPages(client, `/accounts/${id}/workers/durable_objects/namespaces`, {
    schema: z.array(namespace),
    signal: options.signal,
    permission: PERMISSIONS.deployed,
    perPage: 1000,
    maxItems: options.maxNamespaces ?? 500,
    maxPages: 5,
  });
  const classified = page.items
    .filter((ns) => !options.worker || ns.script === options.worker)
    .map((ns): DeployedNamespace => ({
      id: ns.id ?? null,
      name: ns.name ?? null,
      script: ns.script ?? null,
      className: ns.class ?? null,
      useSqlite: ns.use_sqlite ?? null,
      ...classifyNamespace(ns),
      objects: null,
      objectsError: null,
    }));
  const shown = options.all ? classified : classified.filter((ns) => ns.looksLikeAgent);
  if (options.objects) {
    const maxObjects = Math.max(10, Math.min(options.maxObjects ?? 100, 10_000));
    for (const ns of shown.filter((n) => n.id !== null).slice(0, options.maxNamespacesWithObjects ?? 20)) {
      try {
        const response = await client.request<z.infer<typeof objectItem>[]>(
          `/accounts/${id}/workers/durable_objects/namespaces/${encodeURIComponent(ns.id!)}/objects`,
          { schema: z.array(objectItem), query: { limit: maxObjects }, signal: options.signal, permission: PERMISSIONS.deployed },
        );
        const info = objectsInfo.safeParse(response.resultInfo ?? {});
        ns.objects = {
          sample: response.result.map((o) => o.id).filter((v): v is string => typeof v === 'string').slice(0, 20),
          listed: response.result.length,
          withStoredData: response.result.filter((o) => o.hasStoredData === true).length,
          truncated: info.success && typeof info.data.cursor === 'string' && info.data.cursor.length > 0,
        };
      } catch (error) {
        if (!(error instanceof CloudflareApiError) || error.kind === 'aborted' || error.kind === 'unauthorized') throw error;
        ns.objectsError = error.message;
      }
    }
  }
  return {
    accountId: id,
    namespaces: shown,
    totalNamespaces: classified.length,
    agentNamespaces: classified.filter((ns) => ns.looksLikeAgent).length,
    truncated: page.truncated,
  };
}

// ---------------------------------------------------------------------------------------------
// Agent Memory (private beta), read operations only

const memoryNamespace = z.object({ id: z.string(), name: z.string(), created_at: z.string().optional(), updated_at: z.string().optional() }).passthrough();
const memoryProfile = z.object({ name: z.string(), createdAt: z.string().optional() }).passthrough();
const memoryType = z.enum(['fact', 'event', 'instruction', 'task']);
const memoryListItem = z.object({
  id: z.string(),
  type: z.string(),
  summary: z.string(),
  sessionId: z.string().nullable().optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
}).passthrough();
const memoryItem = memoryListItem.extend({ content: z.string().optional() });
const recallResult = z.object({
  answer: z.string().optional(),
  count: z.number(),
  candidates: z.array(z.object({ id: z.string(), summary: z.string(), sessionId: z.string().nullable().optional(), score: z.number() }).passthrough()),
}).passthrough();
const summaryResult = z.object({ summary: z.string() }).passthrough();

const cursorInfo = z.object({ cursor: z.string().optional() }).passthrough();
function memoryCursor(info: unknown): string | null {
  const parsed = cursorInfo.safeParse(info ?? {});
  return parsed.success && parsed.data.cursor ? parsed.data.cursor : null;
}

export type MemoryNamespace = { id: string; name: string; createdAt: string | null; updatedAt: string | null };
export type MemoryProfile = { name: string; createdAt: string | null };
export type MemorySummaryItem = { id: string; type: string; summary: string; sessionId: string | null; createdAt: string | null; updatedAt: string | null };
export type MemoryDetail = MemorySummaryItem & { content: { text: string; length: number; truncated: boolean } | null };
export type MemoryRecall = { answer: string; count: number; candidates: { id: string; summary: string; sessionId: string | null; score: number }[]; truncated: boolean };

type MemoryBase = { accountId: string; signal?: AbortSignal };
const MEMORY_TEXT_MAX = 4000;
const RECALL_QUERY_MAX_BYTES = 1024;

function segment(value: string, what: string, max: number): string {
  if (value.length === 0 || value.length > max || /[\u0000-\u001f/]/.test(value) || isDotSegment(value)) {
    throw new CloudflareApiError({ kind: 'bad_request', message: `${what} must be 1-${max} characters without "/" or control characters, and not "." or ".."` });
  }
  return encodeURIComponent(value);
}

/** `.`/`..` survive encodeURIComponent and `new URL()` resolves them, retargeting the request. */
function isDotSegment(value: string): boolean {
  return value === '.' || value === '..';
}

function memoryRoot(options: MemoryBase): string {
  return `/accounts/${assertAccountId(options.accountId)}/agent-memory`;
}

const memoryRequest = { permission: PERMISSIONS.memory, accessHint: MEMORY_ACCESS_HINT };

export async function listMemoryNamespaces(client: CloudflareClient, options: MemoryBase & { max?: number }) {
  const page = await collectCursor(client, `${memoryRoot(options)}/namespaces`, {
    schema: z.array(memoryNamespace),
    query: { per_page: 100 },
    signal: options.signal,
    ...memoryRequest,
    maxItems: options.max ?? 100,
    maxPages: 10,
    nextCursor: memoryCursor,
  });
  return {
    namespaces: page.items.map((ns): MemoryNamespace => ({ id: ns.id, name: ns.name, createdAt: ns.created_at ?? null, updatedAt: ns.updated_at ?? null })),
    truncated: page.truncated,
  };
}

export async function getMemoryNamespace(client: CloudflareClient, options: MemoryBase & { namespace: string }): Promise<MemoryNamespace> {
  const { result } = await client.request(`${memoryRoot(options)}/namespaces/${segment(options.namespace, 'namespace', 32)}`, {
    schema: memoryNamespace,
    signal: options.signal,
    ...memoryRequest,
  });
  return { id: result.id, name: result.name, createdAt: result.created_at ?? null, updatedAt: result.updated_at ?? null };
}

/** Listed in the OpenAPI schema only, not on the HTTP API doc page. */
export async function listMemoryProfiles(client: CloudflareClient, options: MemoryBase & { namespace: string; max?: number }) {
  const page = await collectCursor(client, `${memoryRoot(options)}/namespaces/${segment(options.namespace, 'namespace', 32)}/profiles`, {
    schema: z.array(memoryProfile),
    query: { per_page: 100 },
    signal: options.signal,
    ...memoryRequest,
    maxItems: options.max ?? 100,
    maxPages: 10,
    nextCursor: memoryCursor,
  });
  return { profiles: page.items.map((p): MemoryProfile => ({ name: p.name, createdAt: p.createdAt ?? null })), truncated: page.truncated };
}

function profilePath(options: MemoryBase & { namespace: string; profile: string }): string {
  return `${memoryRoot(options)}/namespaces/${segment(options.namespace, 'namespace', 32)}/profiles/${segment(options.profile, 'profile', 100)}`;
}

function summaryItem(item: z.infer<typeof memoryListItem>): MemorySummaryItem {
  return {
    id: item.id,
    type: item.type,
    summary: capText(item.summary, MEMORY_TEXT_MAX).text,
    sessionId: item.sessionId ?? null,
    createdAt: item.createdAt ?? null,
    updatedAt: item.updatedAt ?? null,
  };
}

export async function listMemories(
  client: CloudflareClient,
  options: MemoryBase & { namespace: string; profile: string; sessionId?: string; type?: z.infer<typeof memoryType>; max?: number },
) {
  if (options.sessionId !== undefined && (options.sessionId.length === 0 || options.sessionId.length > 64)) {
    throw new CloudflareApiError({ kind: 'bad_request', message: 'session id must be 1-64 characters' });
  }
  const page = await collectCursor(client, `${profilePath(options)}/memories`, {
    schema: z.array(memoryListItem),
    query: { per_page: 100, session_id: options.sessionId, type: options.type },
    signal: options.signal,
    ...memoryRequest,
    maxItems: options.max ?? 50,
    maxPages: 10,
    nextCursor: memoryCursor,
  });
  return { memories: page.items.map(summaryItem), truncated: page.truncated };
}

export async function getMemory(client: CloudflareClient, options: MemoryBase & { namespace: string; profile: string; memoryId: string }): Promise<MemoryDetail> {
  const { result } = await client.request(`${profilePath(options)}/memories/${segment(options.memoryId, 'memory id', 26)}`, {
    schema: memoryItem,
    signal: options.signal,
    ...memoryRequest,
  });
  return { ...summaryItem(result), content: result.content === undefined ? null : capText(result.content, MEMORY_TEXT_MAX) };
}

/** Recall runs LLM synthesis server-side: a POST that is not retried on 5xx. */
export async function recallMemory(
  client: CloudflareClient,
  options: MemoryBase & { namespace: string; profile: string; query: string; thinkingLevel?: 'low' | 'medium' | 'high'; responseLength?: 'short' | 'medium' | 'long'; referenceDate?: string; maxCandidates?: number },
): Promise<MemoryRecall> {
  const bytes = Buffer.byteLength(options.query, 'utf8');
  if (options.query.trim() === '' || bytes > RECALL_QUERY_MAX_BYTES) {
    throw new CloudflareApiError({ kind: 'bad_request', message: `recall query must be 1-${RECALL_QUERY_MAX_BYTES} bytes (got ${bytes})` });
  }
  const { result } = await client.request(`${profilePath(options)}/recall`, {
    method: 'POST',
    body: { query: options.query, thinkingLevel: options.thinkingLevel, responseLength: options.responseLength, referenceDate: options.referenceDate },
    schema: recallResult,
    signal: options.signal,
    idempotent: false,
    ...memoryRequest,
  });
  const max = options.maxCandidates ?? 20;
  return {
    answer: capText(result.answer ?? '', MEMORY_TEXT_MAX).text,
    count: result.count,
    candidates: result.candidates.slice(0, max).map((c) => ({ id: c.id, summary: capText(c.summary, 1000).text, sessionId: c.sessionId ?? null, score: c.score })),
    truncated: result.candidates.length > max,
  };
}

export async function summarizeMemory(
  client: CloudflareClient,
  options: MemoryBase & { namespace: string; profile: string; sessionId?: string },
): Promise<{ summary: string; truncated: boolean }> {
  const { result } = await client.request(`${profilePath(options)}/summary`, {
    method: 'POST',
    body: options.sessionId === undefined ? {} : { sessionId: options.sessionId },
    schema: summaryResult,
    signal: options.signal,
    idempotent: false,
    ...memoryRequest,
  });
  const capped = capText(result.summary, MEMORY_TEXT_MAX * 2);
  return { summary: capped.text, truncated: capped.truncated };
}

export const MEMORY_TYPES = memoryType.options;
