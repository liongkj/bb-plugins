import { defineRpcContract } from '@get-bb/plugin-sdk';
import { z } from 'zod';

const absolutePath = z.string().min(1).max(4096).refine(
  (value) => value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value),
  'must be an absolute path',
);

const target = {
  path: absolutePath,
  root: absolutePath,
};

const stateTarget = {
  ...target,
  persistTo: z.string().min(1).max(4096).optional(),
};

// Where local dev state was looked for, cf-first: `.cloudflare/state` (cf dev), then legacy `.wrangler/state`,
// or only the --persist-to directory. Optional so remote results and older hosts stay valid.
export const STATE_TOOLS = ['cf', 'wrangler', 'persist-to'] as const;
const stateLookup = {
  stateTool: z.enum(STATE_TOOLS).nullable().optional(),
  candidates: z.array(z.object({ tool: z.enum(STATE_TOOLS), dir: z.string(), found: z.boolean() })).max(4).optional(),
};

const capped = z.object({ text: z.string(), length: z.number(), truncated: z.boolean() });
const section = <T extends z.ZodType>(item: T) => z.object({ items: z.array(item).max(1000), total: z.number(), truncated: z.boolean() });
export const MAX_COUNT_KEYS = 50;
const countRecord = z.record(z.string(), z.number()).refine((value) => Object.keys(value).length <= MAX_COUNT_KEYS, `at most ${MAX_COUNT_KEYS} keys`);

const finding = z.object({
  id: z.string(),
  severity: z.enum(['error', 'warn', 'info']),
  message: z.string(),
  file: z.string().optional(),
  line: z.number().optional(),
  fix: z.string().optional(),
});

const doctorReport = z.object({
  path: z.string(),
  projectKind: z.enum(['think', 'agents', 'not-think']),
  versions: z.record(z.string(), z.object({ declared: z.string().optional(), installed: z.string().optional() })),
  findings: z.array(finding).max(1000),
  truncated: z.boolean(),
});

const agentFile = z.object({
  script: z.string(),
  className: z.string(),
  instanceName: z.string().nullable(),
  file: z.string(),
  sizeBytes: z.number(),
  modifiedAt: z.string(),
  tablesPresent: z.array(z.string()).max(200),
  isThink: z.boolean(),
  error: z.string().nullable(),
});

const agentList = z.object({
  path: z.string(),
  searched: z.string(),
  stateDir: z.string().nullable(),
  ...stateLookup,
  agents: z.array(agentFile).max(500),
  total: z.number(),
  truncated: z.boolean(),
});

const toolCall = z.object({
  name: z.string(),
  callId: z.string().nullable(),
  state: z.string().nullable(),
  input: capped.nullable(),
  output: capped.nullable(),
  errorText: capped.nullable(),
});

const message = z.object({
  sessionId: z.string(),
  id: z.string(),
  parentId: z.string().nullable(),
  seq: z.number(),
  role: z.string(),
  type: z.string(),
  createdAt: z.string().nullable(),
  tokenEstimate: z.number(),
  siblingCount: z.number(),
  childCount: z.number(),
  text: capped,
  partTypes: z.array(z.string()).max(50),
  toolCalls: z.array(toolCall).max(100),
  toolCallsTruncated: z.boolean(),
  chunking: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('inline') }),
    z.object({ kind: z.literal('reassembled'), chunks: z.number() }),
    z.object({ kind: z.literal('chunked, not reassembled'), chunks: z.number(), reason: z.string() }),
  ]),
  parseError: z.string().nullable(),
});

const scheduledJob = z.object({
  id: z.string(),
  capability: z.string(),
  fn: z.string(),
  declaredName: z.string().nullable(),
  group: z.string().nullable(),
  scheduleKind: z.string().nullable(),
  schedule: z.string().nullable(),
  nextRunAt: z.string().nullable(),
  attempts: z.number(),
  running: z.boolean(),
  executionStartedAt: z.string().nullable(),
  createdAt: z.string().nullable(),
  payload: capped.nullable(),
});

const agentSnapshot = z.object({
  file: z.string(),
  instanceName: z.string().nullable(),
  tablesPresent: z.array(z.string()).max(200),
  tablesTruncated: z.boolean(),
  missingTables: z.array(z.string()).max(50),
  sessions: section(z.object({ sessionId: z.string(), messages: z.number() })),
  outputBudget: z.object({ maxBytes: z.number(), usedBytes: z.number(), exhausted: z.boolean() }),
  contextBlocks: section(z.object({ label: z.string(), content: capped, updatedAt: z.string().nullable() })),
  messages: section(message),
  tree: z.object({ roots: z.number(), leaves: z.number(), branchPoints: z.number(), maxSiblings: z.number() }),
  compactions: section(z.object({
    sessionId: z.string(),
    id: z.string(),
    fromMessageId: z.string(),
    toMessageId: z.string(),
    summary: capped,
    createdAt: z.string().nullable(),
  })),
  scheduledJobs: section(scheduledJob),
  taskRuns: z.object({ total: z.number(), byStatus: countRecord, byDefinition: countRecord, keysTruncated: z.boolean() }).nullable(),
  submissions: z.object({ total: z.number(), legacyTable: z.number().nullable() }).nullable(),
  thinkConfig: section(z.object({ key: z.string(), value: capped })),
});

const timelineEntry = z.object({
  spanId: z.string(),
  parentId: z.string().nullable(),
  name: z.string(),
  depth: z.number(),
  offsetMs: z.number(),
  durationMs: z.number().nullable(),
  outcome: z.string().nullable(),
  error: z.string().nullable(),
});

const nullableNumber = z.number().nullable();

const turn = z.object({
  traceId: z.string(),
  spanId: z.string(),
  startedAt: z.string().nullable(),
  startMs: z.number(),
  durationMs: nullableNumber,
  status: z.string(),
  error: z.string().nullable(),
  agentName: z.string().nullable(),
  instanceName: z.string().nullable(),
  sessionId: z.string().nullable(),
  requestId: z.string().nullable(),
  trigger: z.string().nullable(),
  channel: z.string().nullable(),
  provider: z.string().nullable(),
  model: z.string().nullable(),
  finishReason: z.string().nullable(),
  usage: z.object({
    inputTokens: nullableNumber,
    outputTokens: nullableNumber,
    totalTokens: nullableNumber,
    cacheReadInputTokens: nullableNumber,
    reasoningOutputTokens: nullableNumber,
  }).nullable(),
  modelCalls: z.array(z.object({
    spanId: z.string(),
    model: z.string().nullable(),
    provider: z.string().nullable(),
    finishReason: z.string().nullable(),
    inputTokens: nullableNumber,
    outputTokens: nullableNumber,
    totalTokens: nullableNumber,
    timeToFirstChunkMs: nullableNumber,
    offsetMs: z.number(),
    durationMs: nullableNumber,
    outcome: z.string().nullable(),
    error: z.string().nullable(),
  })).max(200),
  toolCalls: z.array(z.object({
    spanId: z.string(),
    name: z.string(),
    callId: z.string().nullable(),
    offsetMs: z.number(),
    durationMs: nullableNumber,
    outcome: z.string().nullable(),
    error: z.string().nullable(),
  })).max(200),
  persistSteps: z.array(timelineEntry).max(200),
  timeline: z.array(timelineEntry).max(500),
  storageOps: z.number(),
  spanCount: z.number(),
  logs: z.array(z.object({ level: z.string().nullable(), message: capped, at: z.string().nullable() })).max(200),
  truncated: z.object({ spans: z.boolean(), timeline: z.boolean(), modelCalls: z.boolean(), toolCalls: z.boolean(), persistSteps: z.boolean(), logs: z.boolean() }),
  decodeErrors: z.number(),
});

const turnsResult = z.object({
  path: z.string(),
  searched: z.string(),
  stateDir: z.string().nullable(),
  ...stateLookup,
  stores: z.array(z.object({
    file: z.string(),
    missingTables: z.array(z.string()),
    totalTurns: z.number(),
    rootDecodeErrors: z.number(),
    error: z.string().nullable(),
  })).max(50),
  turns: z.array(turn).max(200),
  totalTurns: z.number(),
  truncated: z.boolean(),
  budgetExhausted: z.boolean(),
});

export const readAgentLimits = z.object({
  sessionId: z.string().min(1).max(500).optional(),
  maxMessages: z.number().int().min(1).max(200).optional(),
  maxTextChars: z.number().int().min(50).max(20_000).optional(),
  maxToolCalls: z.number().int().min(0).max(100).optional(),
  maxBlocks: z.number().int().min(1).max(200).optional(),
  maxJobs: z.number().int().min(1).max(200).optional(),
  maxCompactions: z.number().int().min(1).max(100).optional(),
  maxConfigRows: z.number().int().min(1).max(200).optional(),
}).strict();
export type ReadAgentLimits = z.infer<typeof readAgentLimits>;

export const hostContract = defineRpcContract({
  doctor: {
    experimental_retryable: true,
    input: z.object(target).strict(),
    output: doctorReport,
  },
  listAgents: {
    experimental_retryable: true,
    input: z.object({ ...stateTarget, limit: z.number().int().min(1).max(500).optional() }).strict(),
    output: agentList,
  },
  readAgent: {
    experimental_retryable: true,
    input: z.object({
      ...stateTarget,
      agent: z.string().min(1).max(4096),
      limits: readAgentLimits.optional(),
    }).strict(),
    output: z.object({ path: z.string(), stateDir: z.string(), ...stateLookup, snapshot: agentSnapshot }),
  },
  readTurns: {
    experimental_retryable: true,
    input: z.object({
      ...stateTarget,
      instance: z.string().min(1).max(500).optional(),
      limit: z.number().int().min(1).max(200).optional(),
    }).strict(),
    output: turnsResult,
  },
  docsCheck: {
    experimental_retryable: true,
    input: z.object(target).strict(),
    output: z.object({
      path: z.string(),
      declaredVersion: z.string().nullable(),
      installedVersion: z.string().nullable(),
    }),
  },
});

export type DoctorResult = z.infer<typeof doctorReport>;
export type AgentListResult = z.infer<typeof agentList>;
export type AgentSnapshotResult = z.infer<typeof agentSnapshot>;
export type TurnsResultOutput = z.infer<typeof turnsResult>;
export type StateLookupOutput = Pick<AgentListResult, 'searched' | 'stateTool' | 'candidates'>;
