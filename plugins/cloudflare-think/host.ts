import { closeSync, openSync, readSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { experimental_defineHostEntry } from '@get-bb/plugin-sdk';
import { hostContract } from './contract.js';
import type { HostErrorCode } from './host-codes.js';
import { nodeProjectFs, runDoctor } from './doctor.js';
import { listAgents, readAgent, stateCandidates, stateDirIn, within, type StateCandidate, type StateTool } from './state.js';
import { listTraceStores, readTurns, type Turn } from './trace.js';

const MAX_STORES = 50;
const AGENT_SCAN_LIMIT = 500;
const PACKAGE_JSON_MAX_BYTES = 1024 * 1024;


type RefusalCode = 'conflict' | 'forbidden' | 'invalid' | 'not_found';

const REFUSAL_CODES: Record<HostErrorCode, RefusalCode> = {
  not_found: 'not_found',
  not_directory: 'invalid',
  outside_root: 'forbidden',
  no_state: 'not_found',
  agent_not_found: 'not_found',
  agent_ambiguous: 'conflict',
  invalid_path: 'invalid',
};

// The host SDK runtime does not export experimental_PluginRpcRefusal; this brand is how the RPC layer recognizes an expected refusal.
const REFUSAL_BRAND = Symbol.for('@get-bb/plugin-sdk/rpc-refusal');

export class TargetError extends Error {
  readonly [REFUSAL_BRAND] = true;
  readonly code: RefusalCode;
  readonly hostCode: HostErrorCode;
  constructor(code: HostErrorCode, message: string) {
    super(`think:${code}: ${message}`);
    this.code = REFUSAL_CODES[code];
    this.hostCode = code;
  }
}

function real(path: string, label: string): string {
  try {
    return realpathSync(path);
  } catch {
    throw new TargetError('not_found', `${label} does not exist: ${path}`);
  }
}

export function resolveTarget(path: string, root: string): string {
  if (!isAbsolute(path) || !isAbsolute(root)) throw new TargetError('invalid_path', 'path and root must be absolute');
  const realRoot = real(root, 'root');
  const realPath = real(path, 'path');
  if (!within(realPath, realRoot)) throw new TargetError('outside_root', `path ${path} is outside the allowed root ${root}`);
  if (!statSync(realPath).isDirectory()) throw new TargetError('not_directory', `path is not a directory: ${path}`);
  return realPath;
}

export type StateCandidateResult = { tool: StateTool; dir: string; found: boolean };
export type StateLookup = { stateDir: string | null; searched: string; stateTool: StateTool | null; candidates: StateCandidateResult[] };

function locateState(candidate: StateCandidate, realRoot: string, root: string): string | null {
  const outside = () => new TargetError('outside_root', `${candidate.tool === 'persist-to' ? 'persist-to directory' : `${candidate.tool} state`} ${candidate.base} resolves outside the allowed root ${root}`);
  if (candidate.tool === 'persist-to' && !within(candidate.base, realRoot)) throw outside();
  let realBase: string;
  try {
    realBase = realpathSync(candidate.base);
  } catch {
    return null;
  }
  if (!within(realBase, realRoot)) throw outside();
  const found = stateDirIn(realBase);
  if (found === null) return null;
  const stateDir = real(found, 'local state');
  if (!within(stateDir, realRoot)) throw outside();
  return stateDir;
}

/** cf-first: `.cloudflare/state` (cf dev) wins over legacy `.wrangler/state`; every candidate is reported. */
export function resolveStateDir(project: string, root: string, persistTo: string | undefined): StateLookup {
  const realRoot = real(root, 'root');
  const located = stateCandidates(project, persistTo, realRoot).map((candidate) => ({ candidate, stateDir: locateState(candidate, realRoot, root) }));
  const hit = located.find((entry) => entry.stateDir !== null);
  return {
    stateDir: hit?.stateDir ?? null,
    searched: located[0]!.candidate.base,
    stateTool: hit?.candidate.tool ?? null,
    candidates: located.map(({ candidate, stateDir }) => ({ tool: candidate.tool, dir: stateDir ?? candidate.base, found: stateDir !== null })),
  };
}

function requireStateDir(project: string, root: string, persistTo: string | undefined): StateLookup & { stateDir: string } {
  const lookup = resolveStateDir(project, root, persistTo);
  if (!lookup.stateDir) throw new TargetError('no_state', `no local dev state under ${lookup.candidates.map((entry) => entry.dir).join(' or ')}`);
  return { ...lookup, stateDir: lookup.stateDir };
}

export function matchAgent(stateDir: string, agent: string, tempDir?: string): string {
  const listed = listAgents(stateDir, { limit: AGENT_SCAN_LIMIT, tempDir }).agents;
  const wanted = isAbsolute(agent) ? resolve(agent) : null;
  const byFile = listed.filter((entry) => entry.file === wanted || basename(entry.file) === agent || basename(entry.file) === `${agent}.sqlite`);
  if (byFile.length === 1) return byFile[0]!.file;
  const byInstance = listed.filter((entry) => entry.instanceName === agent);
  if (byInstance.length === 1) return byInstance[0]!.file;
  if (byInstance.length > 1) {
    const choices = byInstance.slice(0, 10).map((entry) => `${entry.className}: ${entry.file}`).join('; ');
    throw new TargetError('agent_ambiguous', `instance "${agent}" exists in ${byInstance.length} classes; pass the file path instead (${choices})`);
  }
  throw new TargetError('agent_not_found', `no agent "${agent}" in ${join(stateDir, 'do')}`);
}

// The host RPC output limit is 8 MiB; leave room for the envelope and JSON escaping.
const TURNS_OUTPUT_BUDGET_BYTES = 4 * 1024 * 1024;

export function readTurnsAcrossStores(stateDir: string, instance: string | undefined, limit: number, maxBytes = TURNS_OUTPUT_BUDGET_BYTES, tempDir?: string) {
  const files = listTraceStores(stateDir);
  const stores = files.slice(0, MAX_STORES).map((file) => {
    try {
      const result = readTurns(file, { instanceName: instance, limit }, { tempDir });
      return { summary: { file, missingTables: result.missingTables, totalTurns: result.totalTurns, rootDecodeErrors: result.rootDecodeErrors, error: null }, turns: result.turns, truncated: result.truncated };
    } catch (error) {
      return { summary: { file, missingTables: [], totalTurns: 0, rootDecodeErrors: 0, error: String((error as Error).message ?? error).slice(0, 500) }, turns: [] as Turn[], truncated: false };
    }
  });
  const merged = stores.flatMap((store) => store.turns).sort((a, b) => a.startMs - b.startMs);
  const newest = merged.slice(Math.max(0, merged.length - limit));
  const summaries = stores.map((store) => store.summary);
  let used = Buffer.byteLength(JSON.stringify(summaries));
  let kept = 0;
  for (let i = newest.length - 1; i >= 0; i--) {
    const size = Buffer.byteLength(JSON.stringify(newest[i])) + 1;
    if (used + size > maxBytes) break;
    used += size;
    kept++;
  }
  const turns = newest.slice(newest.length - kept);
  const totalTurns = stores.reduce((sum, store) => sum + store.summary.totalTurns, 0);
  return {
    stores: summaries,
    turns,
    totalTurns,
    truncated: files.length > MAX_STORES || totalTurns > turns.length || stores.some((store) => store.truncated),
    budgetExhausted: kept < newest.length,
  };
}

function readSmallJson(file: string): Record<string, unknown> | null {
  let fd: number | null = null;
  try {
    if (statSync(file).size > PACKAGE_JSON_MAX_BYTES) return null;
    fd = openSync(file, 'r');
    const buffer = Buffer.alloc(PACKAGE_JSON_MAX_BYTES);
    const length = readSync(fd, buffer, 0, buffer.length, 0);
    const value: unknown = JSON.parse(buffer.subarray(0, length).toString('utf8'));
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

function declaredThink(pkg: Record<string, unknown> | null): string | null {
  for (const field of ['dependencies', 'devDependencies', 'peerDependencies']) {
    const deps = pkg?.[field];
    if (deps && typeof deps === 'object') {
      const value = (deps as Record<string, unknown>)['@cloudflare/think'];
      if (typeof value === 'string') return value;
    }
  }
  return null;
}

function installedThink(dir: string, realRoot: string): string | null | undefined {
  let resolved: string;
  try {
    resolved = realpathSync(join(dir, 'node_modules', '@cloudflare', 'think', 'package.json'));
  } catch {
    return undefined;
  }
  if (!within(resolved, realRoot)) return null;
  const version = readSmallJson(resolved)?.version;
  return typeof version === 'string' ? version : null;
}

function projectPackageJson(project: string, realRoot: string): Record<string, unknown> | null {
  let resolved: string;
  try {
    resolved = realpathSync(join(project, 'package.json'));
  } catch {
    return null;
  }
  return within(resolved, realRoot) ? readSmallJson(resolved) : null;
}

export function thinkVersions(project: string, root: string) {
  const realRoot = realpathSync(root);
  const declaredVersion = declaredThink(projectPackageJson(project, realRoot));
  for (let dir = project; ; dir = dirname(dir)) {
    const installed = installedThink(dir, realRoot);
    if (installed !== undefined) return { declaredVersion, installedVersion: installed };
    if (dir === realRoot || dir === dirname(dir) || !within(dirname(dir), realRoot)) return { declaredVersion, installedVersion: null };
  }
}

// bb deletes this directory with the worker process, so a read killed mid-copy leaves nothing behind.
// Hand-built test hosts may omit the context; state.ts then falls back to os.tmpdir().
function workerTempDir(context: { experimental_paths?: { tempDir?: string } } | undefined): string | undefined {
  return context?.experimental_paths?.tempDir;
}

export default experimental_defineHostEntry({
  contract: hostContract,
  handlers: {
    async doctor({ path, root }) {
      const project = resolveTarget(path, root);
      return { path: project, ...(await runDoctor(nodeProjectFs(project, { boundary: root }))) };
    },
    async listAgents({ path, root, persistTo, limit }, context) {
      const project = resolveTarget(path, root);
      const { stateDir, ...lookup } = resolveStateDir(project, root, persistTo);
      if (!stateDir) return { path: project, ...lookup, stateDir: null, agents: [], total: 0, truncated: false };
      return { path: project, ...lookup, ...listAgents(stateDir, { limit: limit ?? 50, tempDir: workerTempDir(context) }) };
    },
    async readAgent({ path, root, persistTo, agent, limits }, context) {
      const project = resolveTarget(path, root);
      const { stateDir, stateTool, candidates } = requireStateDir(project, root, persistTo);
      const tempDir = workerTempDir(context);
      return { path: project, stateDir, stateTool, candidates, snapshot: readAgent(matchAgent(stateDir, agent, tempDir), limits ?? {}, { tempDir }) };
    },
    async readTurns({ path, root, persistTo, instance, limit }, context) {
      const project = resolveTarget(path, root);
      const { stateDir, ...lookup } = resolveStateDir(project, root, persistTo);
      if (!stateDir) return { path: project, ...lookup, stateDir: null, stores: [], turns: [], totalTurns: 0, truncated: false, budgetExhausted: false };
      return { path: project, ...lookup, stateDir, ...readTurnsAcrossStores(stateDir, instance, limit ?? 10, undefined, workerTempDir(context)) };
    },
    async docsCheck({ path, root }) {
      const project = resolveTarget(path, root);
      return { path: project, ...thinkVersions(project, root) };
    },
  },
});
