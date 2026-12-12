import { lstat, readdir, readFile as readNodeFile, realpath } from 'node:fs/promises';
import path from 'node:path';

export type Severity = 'error' | 'warn' | 'info';
export type Finding = { id: string; severity: Severity; message: string; file?: string; line?: number; fix?: string };
export type ProjectKind = 'think' | 'agents' | 'not-think';
export type PackageVersion = { declared?: string; installed?: string };
export type DoctorReport = {
  projectKind: ProjectKind;
  versions: Record<string, PackageVersion>;
  findings: Finding[];
  truncated: boolean;
};
export type ProjectFs = {
  readFile(rel: string): Promise<string | null>;
  listFiles(relDir: string, exts: string[], limit: number): Promise<string[]>;
};
export type DoctorOptions = { maxFindings?: number; maxSourceFiles?: number };

export const SUPPORTED_THINK_RANGE = '>=0.25.0 <0.26.0';

// Peer ranges of @cloudflare/think 0.25.2 (package.json), used when node_modules is absent.
const PINNED_THINK_PEERS: Record<string, string> = {
  '@ai-sdk/react': '^4.0.0',
  '@chat-adapter/telegram': '^4.29.0',
  '@cloudflare/computer': '^0.10.0',
  agents: '>=0.35.2 <1.0.0',
  ai: '^7.0.0',
  react: '^19.0.0',
  zod: '^4.0.0',
};
const PINNED_OPTIONAL_PEERS = ['@ai-sdk/react', '@chat-adapter/telegram', 'react'];

// Exports map of @cloudflare/think 0.25.2, used when node_modules is absent.
const PINNED_THINK_SUBPATHS = [
  '.', './extensions', './workflows', './messengers', './messengers/telegram', './react',
  './tools/fetch', './tools/execute', './tools/extensions', './tools/browser', './tools/sandbox',
];

// Majors that ai@7.1.4 itself pins (its dependencies/devDependencies) or that Think 0.25 pins for ai@7.
const AI7_COMPANION_MAJORS: Record<string, number> = {
  '@ai-sdk/react': 4, 'workers-ai-provider': 4, '@ai-sdk/anthropic': 4, '@ai-sdk/openai': 4,
  '@ai-sdk/google': 4, '@ai-sdk/groq': 4, '@ai-sdk/gateway': 4, '@ai-sdk/provider': 4,
  '@ai-sdk/provider-utils': 5, '@ai-sdk/amazon-bedrock': 5, '@ai-sdk/deepseek': 3,
  '@ai-sdk/huggingface': 2, '@ai-sdk/moonshotai': 3, '@ai-sdk/xai': 5,
};

const REMOVED_IMPORTS: Record<string, string> = {
  '@cloudflare/think/vite': 'Removed in 0.16.0. Use `agents/vite` (decorators, agents:skills) alongside `@cloudflare/vite-plugin`.',
  '@cloudflare/think/framework': 'Removed in 0.16.0. Move generated configuration and class exports into application code.',
  '@cloudflare/think/server-entry': 'Removed in 0.16.0. Route with `routeAgentRequest()` / `routeSubAgentRequest()` from `agents` in your own fetch handler.',
  'virtual:think/entry': 'Removed in 0.16.0. Add a real Worker entry (e.g. src/server.ts) that explicitly exports each Think class.',
  '@cloudflare/think/tools/workspace': 'Removed in 0.21.0. Workspace tools now come from `@cloudflare/computer` (`createAITools`).',
};

const THINK_CLI_FIX: Record<string, string> = {
  init: 'Use `npx create-cloudflare@latest --template cloudflare/agents-starter`, or configure a Think Worker manually.',
  types: 'Use `wrangler types`.',
  studio: 'No direct replacement since 0.16.0.',
  state: 'No direct replacement since 0.16.0.',
  inspect: 'No direct replacement since 0.16.0.',
  dev: 'Use `wrangler dev` (or `vite dev` with `@cloudflare/vite-plugin`).',
  build: 'Use `wrangler deploy --dry-run` or your Vite build.',
};

const SOURCE_EXTS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];
const MAX_MESSAGE = 600;
const SUB_AGENT_CALLS = ['subAgent', 'listSubAgents', 'runAgentTool', 'agentTool', 'parentAgent', 'deleteSubAgent', 'abortSubAgent', 'getSubAgentByName'];

// ---------- small utilities ----------

function clip(text: string, max = MAX_MESSAGE): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringRecord(value: unknown): Record<string, string> {
  if (!isRecord(value)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) if (typeof v === 'string') out[k] = v;
  return out;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

function lineAt(text: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i++) if (text.charCodeAt(i) === 10) line++;
  return line;
}

function lineOf(text: string, needle: string): number | undefined {
  const idx = text.indexOf(needle);
  return idx < 0 ? undefined : lineAt(text, idx);
}

// ---------- semver (subset: ^ ~ >= > <= < = x-ranges ||) ----------

type Version = [number, number, number, string];
type Comparator = { op: '>=' | '>' | '<' | '<=' | '='; v: Version };

export function parseVersion(text: string): Version | null {
  const m = /^\s*v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?\s*$/.exec(text);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3]), m[4] ?? ''] : null;
}

function cmp(a: Version, b: Version): number {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return (a[i] as number) - (b[i] as number);
  if (a[3] === b[3]) return 0;
  if (!a[3]) return 1;
  if (!b[3]) return -1;
  return a[3] < b[3] ? -1 : 1;
}

function parsePartial(text: string): { parts: number[]; pre: string } | null {
  const m = /^v?(\d+|[xX*])(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?(?:-([0-9A-Za-z.-]+))?$/.exec(text);
  if (!m) return null;
  const parts: number[] = [];
  for (const p of [m[1], m[2], m[3]]) {
    if (p === undefined || /[xX*]/.test(p)) break;
    parts.push(Number(p));
  }
  return { parts, pre: m[4] ?? '' };
}

function v(a: number, b = 0, c = 0, pre = ''): Version {
  return [a, b, c, pre];
}

function expandComparator(token: string): Comparator[] | null {
  const m = /^(\^|~|>=|<=|>|<|=)?\s*(.*)$/.exec(token);
  if (!m) return null;
  const op = m[1] ?? '';
  const rest = m[2] ?? '';
  if (rest === '' || rest === '*' || /^[xX]$/.test(rest)) return [];
  const p = parsePartial(rest);
  if (!p) return null;
  const [a, b, c] = p.parts;
  if (a === undefined) return [];
  const low = v(a, b ?? 0, c ?? 0, p.pre);
  if (op === '^') {
    const high = a > 0 || b === undefined ? v(a + 1) : b > 0 || c === undefined ? v(0, b + 1) : v(0, 0, c + 1);
    return [{ op: '>=', v: low }, { op: '<', v: high }];
  }
  if (op === '~') return [{ op: '>=', v: low }, { op: '<', v: b === undefined ? v(a + 1) : v(a, b + 1) }];
  if (op === '' || op === '=') {
    if (c !== undefined) return [{ op: '=', v: low }];
    return [{ op: '>=', v: low }, { op: '<', v: b === undefined ? v(a + 1) : v(a, b + 1) }];
  }
  return [{ op: op as Comparator['op'], v: low }];
}

function parseRange(range: string): Comparator[][] | null {
  const sets: Comparator[][] = [];
  for (const raw of range.split('||')) {
    const tokens = raw.trim().replace(/(\^|~|>=|<=|>|<|=)\s+/g, '$1').split(/\s+/).filter(Boolean);
    if (tokens.includes('-')) return null;
    const set: Comparator[] = [];
    for (const t of tokens) {
      const c = expandComparator(t);
      if (!c) return null;
      set.push(...c);
    }
    sets.push(set);
  }
  return sets;
}

export function satisfies(version: string, range: string): boolean | null {
  const ver = parseVersion(version);
  const sets = parseRange(range);
  if (!ver || !sets) return null;
  return sets.some(set => set.every(({ op, v: target }) => {
    const d = cmp(ver, target);
    return op === '>=' ? d >= 0 : op === '>' ? d > 0 : op === '<' ? d < 0 : op === '<=' ? d <= 0 : d === 0;
  }));
}

export function minVersion(range: string): string | null {
  const sets = parseRange(range);
  if (!sets) return null;
  let best: Version | null = null;
  for (const set of sets) {
    const low = set.find(c => c.op === '>=' || c.op === '=')?.v ?? (set.length === 0 ? v(0) : null);
    if (low && (!best || cmp(low, best) < 0)) best = low;
  }
  return best ? `${best[0]}.${best[1]}.${best[2]}${best[3] ? `-${best[3]}` : ''}` : null;
}

function majorOf(rangeOrVersion: string): number | null {
  const exact = parseVersion(rangeOrVersion);
  if (exact) return exact[0];
  const min = minVersion(rangeOrVersion);
  return min ? (parseVersion(min)?.[0] ?? null) : null;
}

// ---------- JSONC / TOML ----------

function stripJsonc(text: string): string {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const ch = text[i] as string;
    if (ch === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
    } else if (ch === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
    } else if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      const block = text.slice(i, end < 0 ? text.length : end + 2);
      out += block.replace(/[^\n]/g, ' ');
      i = end < 0 ? text.length : end + 2;
    } else if (ch === ',') {
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j] as string)) j++;
      if (text[j] !== '}' && text[j] !== ']') out += ch;
      i++;
    } else {
      out += ch;
      i++;
    }
  }
  return out;
}

export function parseJsonc(text: string): unknown {
  return JSON.parse(stripJsonc(text.replace(/^﻿/, '')));
}

class TomlError extends Error {}

export function parseTomlSubset(text: string): Record<string, unknown> {
  const root: Record<string, unknown> = {};
  let current = root;
  const lines = text.split(/\r?\n/);
  const descend = (keys: string[], asArray: boolean): Record<string, unknown> => {
    let node = root;
    keys.forEach((key, idx) => {
      const last = idx === keys.length - 1;
      const existing = node[key];
      if (last && asArray) {
        const arr = Array.isArray(existing) ? existing : [];
        if (existing !== undefined && !Array.isArray(existing)) throw new TomlError(`key ${key} redefined`);
        const fresh: Record<string, unknown> = {};
        arr.push(fresh);
        node[key] = arr;
        node = fresh;
        return;
      }
      if (Array.isArray(existing)) {
        const tail = existing[existing.length - 1];
        if (!isRecord(tail)) throw new TomlError(`key ${key} is not a table`);
        node = tail;
      } else if (isRecord(existing)) {
        node = existing;
      } else if (existing === undefined) {
        const fresh: Record<string, unknown> = {};
        node[key] = fresh;
        node = fresh;
      } else throw new TomlError(`key ${key} is not a table`);
    });
    return node;
  };
  for (let n = 0; n < lines.length; n++) {
    let line = stripTomlComment(lines[n] as string).trim();
    if (!line) continue;
    const table = /^\[\[\s*([^\]]+?)\s*\]\]$/.exec(line) ?? /^\[\s*([^\]]+?)\s*\]$/.exec(line);
    if (table) {
      current = descend(splitTomlKey(table[1] as string), line.startsWith('[['));
      continue;
    }
    const eq = line.indexOf('=');
    if (eq < 0) throw new TomlError(`line ${n + 1}: expected key = value`);
    while (!tomlBalanced(line.slice(eq + 1)) && n + 1 < lines.length) line += `\n${stripTomlComment(lines[++n] as string)}`;
    const keys = splitTomlKey(line.slice(0, eq).trim());
    const parser = { s: line.slice(eq + 1), i: 0 };
    const value = parseTomlValue(parser);
    skipWs(parser);
    if (parser.i < parser.s.length) throw new TomlError(`line ${n + 1}: trailing content`);
    const target = keys.length > 1 ? descendFrom(current, keys.slice(0, -1)) : current;
    target[keys[keys.length - 1] as string] = value;
  }
  return root;
}

function descendFrom(node: Record<string, unknown>, keys: string[]): Record<string, unknown> {
  let cur = node;
  for (const key of keys) {
    const next = cur[key];
    if (next === undefined) cur[key] = {};
    else if (!isRecord(next)) throw new TomlError(`key ${key} is not a table`);
    cur = cur[key] as Record<string, unknown>;
  }
  return cur;
}

function stripTomlComment(line: string): string {
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === '\\' && quote === '"') i++;
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '#') return line.slice(0, i);
  }
  return line;
}

function tomlBalanced(text: string): boolean {
  let depth = 0;
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\' && quote === '"') i++;
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '[' || ch === '{') depth++;
    else if (ch === ']' || ch === '}') depth--;
  }
  return depth <= 0;
}

function splitTomlKey(text: string): string[] {
  const keys: string[] = [];
  const re = /\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|([A-Za-z0-9_-]+))\s*(\.|$)/y;
  let m: RegExpExecArray | null;
  re.lastIndex = 0;
  while (re.lastIndex < text.length && (m = re.exec(text))) {
    keys.push(m[1] ?? m[2] ?? (m[3] as string));
    if (m[4] === '') break;
  }
  if (keys.length === 0 || re.lastIndex < text.length) throw new TomlError(`unsupported key "${text}"`);
  return keys;
}

function skipWs(p: { s: string; i: number }): void {
  while (p.i < p.s.length && /\s/.test(p.s[p.i] as string)) p.i++;
}

function parseTomlValue(p: { s: string; i: number }): unknown {
  skipWs(p);
  const ch = p.s[p.i];
  if (ch === '"' || ch === "'") {
    if (p.s.startsWith(ch.repeat(3), p.i)) throw new TomlError('multi-line strings are not supported');
    let j = p.i + 1;
    let out = '';
    while (j < p.s.length && p.s[j] !== ch) {
      if (ch === '"' && p.s[j] === '\\') {
        const esc = p.s[j + 1];
        out += esc === 'n' ? '\n' : esc === 't' ? '\t' : (esc ?? '');
        j += 2;
      } else out += p.s[j++];
    }
    if (j >= p.s.length) throw new TomlError('unterminated string');
    p.i = j + 1;
    return out;
  }
  if (ch === '[') {
    p.i++;
    const arr: unknown[] = [];
    for (;;) {
      skipWs(p);
      if (p.s[p.i] === ']') { p.i++; return arr; }
      arr.push(parseTomlValue(p));
      skipWs(p);
      if (p.s[p.i] === ',') p.i++;
      else if (p.s[p.i] !== ']') throw new TomlError('expected , or ] in array');
    }
  }
  if (ch === '{') {
    p.i++;
    const obj: Record<string, unknown> = {};
    for (;;) {
      skipWs(p);
      if (p.s[p.i] === '}') { p.i++; return obj; }
      const eq = p.s.indexOf('=', p.i);
      if (eq < 0) throw new TomlError('expected = in inline table');
      const keys = splitTomlKey(p.s.slice(p.i, eq).trim());
      p.i = eq + 1;
      const value = parseTomlValue(p);
      const target = keys.length > 1 ? descendFrom(obj, keys.slice(0, -1)) : obj;
      target[keys[keys.length - 1] as string] = value;
      skipWs(p);
      if (p.s[p.i] === ',') p.i++;
      else if (p.s[p.i] !== '}') throw new TomlError('expected , or } in inline table');
    }
  }
  const m = /^(true|false|[+-]?\d[\d_]*(?:\.\d+)?(?:[eE][+-]?\d+)?|\d{4}-\d{2}-\d{2}(?:[T ][\d:.Z+-]+)?)/.exec(p.s.slice(p.i));
  if (!m) throw new TomlError(`unsupported value near "${p.s.slice(p.i, p.i + 20)}"`);
  p.i += m[0].length;
  const raw = m[0];
  if (raw === 'true' || raw === 'false') return raw === 'true';
  if (/^\d{4}-\d{2}-\d{2}/.test(raw)) return raw;
  return Number(raw.replace(/_/g, ''));
}

// ---------- wrangler config (typed at the boundary) ----------

type DoBinding = { name: string; className: string; scriptName?: string };
type Migration = { tag?: string; newSqlite: string[]; newClasses: string[]; renamed: Array<{ from: string; to: string }>; transferred: string[]; deleted: string[] };
export type WranglerConfig = {
  file: string;
  text: string;
  main?: string;
  compatibilityDate?: string;
  compatibilityFlags: string[];
  doBindings: DoBinding[];
  migrations: Migration[];
  aiBinding?: string;
  agentMemoryBindings: string[];
  tracesEnabled?: boolean;
};

export function toWranglerConfig(file: string, text: string, raw: unknown): WranglerConfig {
  const cfg = isRecord(raw) ? raw : {};
  const durable = isRecord(cfg.durable_objects) ? cfg.durable_objects : {};
  const bindings = Array.isArray(durable.bindings) ? durable.bindings : [];
  const doBindings: DoBinding[] = [];
  for (const b of bindings) {
    if (!isRecord(b) || typeof b.class_name !== 'string') continue;
    doBindings.push({
      name: typeof b.name === 'string' ? b.name : b.class_name,
      className: b.class_name,
      ...(typeof b.script_name === 'string' ? { scriptName: b.script_name } : {}),
    });
  }
  const migrations: Migration[] = (Array.isArray(cfg.migrations) ? cfg.migrations : []).filter(isRecord).map(m => ({
    ...(typeof m.tag === 'string' ? { tag: m.tag } : {}),
    newSqlite: stringArray(m.new_sqlite_classes),
    newClasses: stringArray(m.new_classes),
    renamed: (Array.isArray(m.renamed_classes) ? m.renamed_classes : []).filter(isRecord)
      .filter(r => typeof r.from === 'string' && typeof r.to === 'string')
      .map(r => ({ from: r.from as string, to: r.to as string })),
    transferred: (Array.isArray(m.transferred_classes) ? m.transferred_classes : []).filter(isRecord)
      .map(t => t.to).filter((to): to is string => typeof to === 'string'),
    deleted: stringArray(m.deleted_classes),
  }));
  const ai = isRecord(cfg.ai) && typeof cfg.ai.binding === 'string' ? cfg.ai.binding : undefined;
  const memory = (Array.isArray(cfg.agent_memory) ? cfg.agent_memory : isRecord(cfg.agent_memory) ? [cfg.agent_memory] : [])
    .filter(isRecord).map(m => m.binding).filter((b): b is string => typeof b === 'string');
  const obs = isRecord(cfg.observability) ? cfg.observability : undefined;
  const traces = obs && isRecord(obs.traces) && typeof obs.traces.enabled === 'boolean' ? obs.traces.enabled : undefined;
  return {
    file,
    text,
    ...(typeof cfg.main === 'string' ? { main: cfg.main } : {}),
    ...(typeof cfg.compatibility_date === 'string' ? { compatibilityDate: cfg.compatibility_date } : {}),
    compatibilityFlags: stringArray(cfg.compatibility_flags),
    doBindings,
    migrations,
    ...(ai ? { aiBinding: ai } : {}),
    agentMemoryBindings: memory,
    ...(traces !== undefined ? { tracesEnabled: traces } : {}),
  };
}

type StorageKind = 'sqlite' | 'kv' | 'unknown';

function migratedClasses(migrations: Migration[]): Map<string, StorageKind> {
  const kinds = new Map<string, StorageKind>();
  for (const m of migrations) {
    for (const c of m.newSqlite) kinds.set(c, 'sqlite');
    for (const c of m.newClasses) kinds.set(c, 'kv');
    for (const r of m.renamed) {
      kinds.set(r.to, kinds.get(r.from) ?? 'unknown');
      kinds.delete(r.from);
    }
    for (const c of m.transferred) kinds.set(c, 'unknown');
    for (const c of m.deleted) kinds.delete(c);
  }
  return kinds;
}

// ---------- source scanning ----------

export function maskComments(src: string): string {
  let out = '';
  let i = 0;
  while (i < src.length) {
    const ch = src[i] as string;
    if (ch === '"' || ch === "'" || ch === '`') {
      const end = skipString(src, i);
      out += src.slice(i, end);
      i = end;
    } else if (ch === '/' && src[i + 1] === '/') {
      while (i < src.length && src[i] !== '\n') { out += ' '; i++; }
    } else if (ch === '/' && src[i + 1] === '*') {
      const close = src.indexOf('*/', i + 2);
      const end = close < 0 ? src.length : close + 2;
      out += src.slice(i, end).replace(/[^\n]/g, ' ');
      i = end;
    } else {
      out += ch;
      i++;
    }
  }
  return out;
}

export function maskStrings(src: string): string {
  let out = '';
  let i = 0;
  while (i < src.length) {
    const ch = src[i] as string;
    if (ch === '"' || ch === "'" || ch === '`') {
      const end = skipString(src, i);
      const body = src.slice(i + 1, end).replace(/[^\n]/g, ' ');
      out += ch + body.slice(0, -1) + (end > i + 1 ? src[end - 1] : '');
      i = end;
    } else {
      out += ch;
      i++;
    }
  }
  return out;
}

function skipString(src: string, start: number): number {
  const quote = src[start];
  let i = start + 1;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '\\') { i += 2; continue; }
    if (quote === '`' && ch === '$' && src[i + 1] === '{') { i = matchBrace(src, i + 1) + 1; continue; }
    if (ch === quote) return i + 1;
    if (ch === '\n' && quote !== '`') return i;
    i++;
  }
  return src.length;
}

function matchBrace(src: string, open: number): number {
  let depth = 0;
  let i = open;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '"' || ch === "'" || ch === '`') { i = skipString(src, i); continue; }
    if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) return i;
    i++;
  }
  return src.length - 1;
}

function braceSpans(src: string, from: number, to: number): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  const stack: number[] = [];
  let i = from;
  while (i < to) {
    const ch = src[i];
    if (ch === '"' || ch === "'" || ch === '`') { i = skipString(src, i); continue; }
    if (ch === '{') stack.push(i);
    else if (ch === '}') { const o = stack.pop(); if (o !== undefined) spans.push([o, i]); }
    i++;
  }
  return spans;
}

function innermostSpan(spans: Array<[number, number]>, offset: number): [number, number] | undefined {
  let best: [number, number] | undefined;
  for (const s of spans) if (s[0] < offset && s[1] > offset && (!best || s[0] > best[0])) best = s;
  return best;
}

type ImportBinding = { module: string; imported: string };
type ClassDecl = {
  name: string;
  base: string;
  file: string;
  offset: number;
  bodyStart: number;
  bodyEnd: number;
  exported: boolean;
  abstract: boolean;
};
type SourceFile = {
  rel: string;
  text: string;
  code: string;
  imports: Array<{ module: string; offset: number }>;
  bindings: Map<string, ImportBinding>;
  classes: ClassDecl[];
  exportedNames: Set<string>;
  exportAliases: Map<string, string>;
  starExport: boolean;
};

export function parseSource(rel: string, text: string): SourceFile {
  const code = maskComments(text);
  const imports: SourceFile['imports'] = [];
  const bindings = new Map<string, ImportBinding>();
  const moduleRe = /\b(?:import|export)\s*(?:type\s+)?([\w$*{}\s,]*?)\s*from\s*(['"])([^'"\n]+)\2|\bimport\s*(['"])([^'"\n]+)\4|\b(?:import|require)\s*\(\s*(['"])([^'"\n]+)\6\s*\)/g;
  for (const m of code.matchAll(moduleRe)) {
    const module = m[3] ?? m[5] ?? m[7];
    if (!module) continue;
    imports.push({ module, offset: m.index ?? 0 });
    const clause = m[1];
    if (!clause || !/^\s*import/.test(m[0])) continue;
    const named = /\{([^}]*)\}/.exec(clause);
    if (named) {
      for (const spec of (named[1] as string).split(',')) {
        const parts = spec.trim().replace(/^type\s+/, '').split(/\s+as\s+/);
        const imported = parts[0]?.trim();
        const local = (parts[1] ?? parts[0])?.trim();
        if (imported && local) bindings.set(local, { module, imported });
      }
    }
    const def = /^\s*([A-Za-z_$][\w$]*)\s*(?:,|$)/.exec(clause);
    if (def?.[1] && def[1] !== 'type') bindings.set(def[1], { module, imported: 'default' });
  }
  const classes: ClassDecl[] = [];
  const classRe = /(\bexport\s+(?:default\s+)?)?(\babstract\s+)?\bclass\s+([A-Za-z_$][\w$]*)\s*(?:<[^{]*?>)?\s*extends\s+([A-Za-z_$][\w$.]*)/g;
  for (const m of code.matchAll(classRe)) {
    const offset = m.index ?? 0;
    const bodyStart = code.indexOf('{', offset + m[0].length);
    if (bodyStart < 0) continue;
    classes.push({
      name: m[3] as string,
      base: m[4] as string,
      file: rel,
      offset: offset + (m[1]?.length ?? 0),
      bodyStart,
      bodyEnd: matchBrace(code, bodyStart),
      exported: Boolean(m[1]) && !/default/.test(m[1] ?? ''),
      abstract: Boolean(m[2]),
    });
  }
  const exportedNames = new Set<string>(classes.filter(c => c.exported).map(c => c.name));
  const exportAliases = new Map<string, string>();
  for (const m of code.matchAll(/\bexport\s+(?:type\s+)?\{([^}]*)\}/g)) {
    for (const spec of (m[1] as string).split(',')) {
      const parts = spec.trim().replace(/^type\s+/, '').split(/\s+as\s+/);
      const local = parts[0]?.trim();
      const exported = (parts[1] ?? parts[0])?.trim();
      if (!local || !exported) continue;
      exportedNames.add(exported);
      exportAliases.set(exported, local);
    }
  }
  for (const m of code.matchAll(/\bexport\s+(?:const|let|var|function\*?|async\s+function)\s+([A-Za-z_$][\w$]*)/g)) exportedNames.add(m[1] as string);
  const starExport = /\bexport\s*\*\s*(?:as\s+\w+\s*)?from\b/.test(code);
  return { rel, text, code, imports, bindings, classes, exportedNames, exportAliases, starExport };
}

type AgentKind = 'think' | 'agent';

function baseKind(binding: ImportBinding | undefined): AgentKind | null {
  if (!binding) return null;
  if (binding.module === '@cloudflare/think' && binding.imported === 'Think') return 'think';
  if ((binding.module === 'agents' || binding.module.startsWith('agents/')) && /^(Agent|AIChatAgent)$/.test(binding.imported)) return 'agent';
  if (binding.module.startsWith('@cloudflare/ai-chat') && binding.imported === 'AIChatAgent') return 'agent';
  return null;
}

type ClassIndex = { all: ClassDecl[]; byName: Map<string, ClassDecl>; files: Map<string, SourceFile> };

function classChain(index: ClassIndex, decl: ClassDecl): { kind: AgentKind | null; chain: ClassDecl[] } {
  const chain: ClassDecl[] = [];
  let cur: ClassDecl | undefined = decl;
  while (cur && chain.length < 16 && !chain.includes(cur)) {
    chain.push(cur);
    const file = index.files.get(cur.file);
    const binding = file?.bindings.get(cur.base);
    const kind = baseKind(binding);
    if (kind) return { kind, chain };
    const next = binding ? binding.imported : cur.base;
    cur = index.byName.get(next);
  }
  return { kind: null, chain };
}

type MethodHit = { decl: ClassDecl; start: number; bodyStart: number; bodyEnd: number };

function findMethod(index: ClassIndex, chain: ClassDecl[], name: string): MethodHit | undefined {
  const re = new RegExp(`(?:^|[\\s;{}])(?:(?:public|protected|private|override|async|static)\\s+)*${name}\\s*\\(\\s*\\)\\s*(?::[^{;]*)?\\{`, 'g');
  for (const decl of chain) {
    const code = index.files.get(decl.file)?.code;
    if (!code) continue;
    re.lastIndex = decl.bodyStart + 1;
    for (let m = re.exec(code); m && m.index < decl.bodyEnd; m = re.exec(code)) {
      const bodyStart = m.index + m[0].length - 1;
      if (innermostSpan(braceSpans(code, decl.bodyStart, decl.bodyEnd + 1), m.index + 1)?.[0] !== decl.bodyStart) continue;
      return { decl, start: m.index, bodyStart, bodyEnd: matchBrace(code, bodyStart) };
    }
  }
  return undefined;
}

// ---------- scheduled task DSL: mirror of agents parseDeclaredScheduleUnchecked ----------

const UNKNOWN_TZ = Symbol('unknown timezone');
export type TzInput = string | typeof UNKNOWN_TZ | undefined;
export { UNKNOWN_TZ };

function validateTimezone(tz: string | typeof UNKNOWN_TZ): string | typeof UNKNOWN_TZ {
  if (tz === UNKNOWN_TZ) return tz;
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: tz }).resolvedOptions().timeZone;
  } catch {
    throw new Error(`Invalid timezone "${tz}"`);
  }
}

function parseTime(value: string): void {
  if (!/^([01]\d|2[0-3]):([0-5]\d)$/.test(value)) throw new Error(`Invalid schedule time "${value}"; expected HH:mm`);
}

const DAY_NUMBERS: Record<string, number> = {
  sun: 0, sunday: 0, mon: 1, monday: 1, tue: 2, tuesday: 2, wed: 3, wednesday: 3,
  thu: 4, thursday: 4, fri: 5, friday: 5, sat: 6, saturday: 6,
};

export type ScheduleCheck = { ok: true; kind: 'interval' | 'wall-clock'; normalized: string } | { ok: false; error: string };

export function checkDeclaredSchedule(raw: string, taskTimezone?: TzInput, defaultTimezone?: TzInput): ScheduleCheck {
  try {
    return { ok: true, ...parseDeclaredScheduleUnchecked(raw, taskTimezone, defaultTimezone) };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

function parseDeclaredScheduleUnchecked(raw: string, taskTimezone: TzInput, defaultTimezone: TzInput): { kind: 'interval' | 'wall-clock'; normalized: string } {
  const trimmed = raw.trim().replace(/\s+/g, ' ').toLowerCase();
  const inline = /^(.*) in ([A-Za-z_][A-Za-z0-9_+\-/]*)$/.exec(trimmed);
  const schedule = inline?.[1] ?? trimmed;
  const inlineTimezone = inline?.[2];
  if (inlineTimezone && taskTimezone) {
    const a = validateTimezone(inlineTimezone);
    const b = validateTimezone(taskTimezone);
    if (a !== UNKNOWN_TZ && b !== UNKNOWN_TZ && a !== b) throw new Error(`Schedule timezone "${inlineTimezone}" does not match task timezone "${String(taskTimezone)}"`);
  }
  const interval = /^every ([1-9]\d*) (minute|minutes|hour|hours)$/.exec(schedule);
  if (interval) {
    if (inlineTimezone || taskTimezone) throw new Error('Interval schedules cannot specify a timezone');
    const count = Number(interval[1]);
    const unit = interval[2] as string;
    if (count === 1 && unit.endsWith('s')) throw new Error(`Use singular unit for "${raw}"`);
    if (count !== 1 && !unit.endsWith('s')) throw new Error(`Use plural unit for "${raw}"`);
    return { kind: 'interval', normalized: `every ${count} ${unit}` };
  }
  const timezone = inlineTimezone ?? taskTimezone ?? defaultTimezone;
  if (!timezone) throw new Error(`Wall-clock schedule "${raw}" requires a timezone`);
  validateTimezone(timezone);
  const daily = /^every day at ([0-2]\d:[0-5]\d)$/.exec(schedule);
  if (daily) { parseTime(daily[1] as string); return { kind: 'wall-clock', normalized: `every day at ${daily[1]}` }; }
  const weekday = /^every weekday at ([0-2]\d:[0-5]\d)$/.exec(schedule);
  if (weekday) { parseTime(weekday[1] as string); return { kind: 'wall-clock', normalized: `every weekday at ${weekday[1]}` }; }
  const weekly = /^every week on ([a-z,\s]+) at ([0-2]\d:[0-5]\d)$/.exec(schedule);
  if (weekly) {
    const seen = new Set<number>();
    const days = (weekly[1] as string).split(',').map(day => {
      const normalized = day.trim();
      const n = DAY_NUMBERS[normalized];
      if (n === undefined) throw new Error(`Invalid schedule day "${normalized}"`);
      if (seen.has(n)) throw new Error(`Duplicate schedule day "${normalized}"`);
      seen.add(n);
      return n;
    });
    if (days.length === 0) throw new Error('Weekly schedule requires at least one day');
    parseTime(weekly[2] as string);
    return { kind: 'wall-clock', normalized: `every week on ${(weekly[1] as string).split(',').map(d => d.trim()).join(',')} at ${weekly[2]}` };
  }
  throw new Error(`Unsupported schedule DSL "${raw}"`);
}

type LiteralValue = { kind: 'string'; value: string } | { kind: 'object' } | { kind: 'dynamic'; text: string };

function readValue(code: string, at: number): LiteralValue {
  let i = at;
  while (/\s/.test(code[i] ?? '')) i++;
  const ch = code[i];
  if (ch === '"' || ch === "'" || ch === '`') {
    const end = skipString(code, i);
    const body = code.slice(i + 1, end - 1);
    if (ch === '`' && body.includes('${')) return { kind: 'dynamic', text: code.slice(i, end) };
    const next = code.slice(end).trimStart()[0];
    if (next && !/[,}\n)]/.test(next) && !code.slice(end).trimStart().startsWith('as ')) return { kind: 'dynamic', text: code.slice(i, end + 20) };
    return { kind: 'string', value: body.replace(/\\(.)/g, '$1') };
  }
  if (ch === '{') return { kind: 'object' };
  return { kind: 'dynamic', text: code.slice(i, i + 40).split(/[,\n}]/)[0] ?? '' };
}

// ---------- doctor ----------

type Ctx = {
  fs: ProjectFs;
  findings: Finding[];
  versions: Record<string, PackageVersion>;
  truncated: boolean;
};

function add(ctx: Ctx, f: Finding): void {
  ctx.findings.push({ ...f, message: clip(f.message), ...(f.fix ? { fix: clip(f.fix) } : {}) });
}

async function safeRead(ctx: Ctx, rel: string): Promise<string | null> {
  try {
    return await ctx.fs.readFile(rel);
  } catch (error) {
    add(ctx, { id: 'io.read-failed', severity: 'info', file: rel, message: `Could not read ${rel}: ${error instanceof Error ? error.message : String(error)}` });
    return null;
  }
}

async function safeList(ctx: Ctx, dir: string, limit: number): Promise<string[]> {
  try {
    return await ctx.fs.listFiles(dir, SOURCE_EXTS, limit);
  } catch (error) {
    add(ctx, { id: 'io.read-failed', severity: 'info', file: dir, message: `Could not list ${dir}: ${error instanceof Error ? error.message : String(error)}` });
    return [];
  }
}

type Pkg = { text: string; deps: Record<string, string>; scripts: Record<string, string> };

async function installedPackage(ctx: Ctx, name: string): Promise<Record<string, unknown> | null> {
  const text = await safeRead(ctx, `node_modules/${name}/package.json`);
  if (!text) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

type Resolved = { version: string | null; source: 'installed' | 'declared' | 'none'; spec?: string };

function resolvedVersion(ctx: Ctx, name: string, pkg: Pkg, installed: Record<string, unknown> | null): Resolved {
  const declared = pkg.deps[name];
  const inst = installed && typeof installed.version === 'string' ? installed.version : undefined;
  if (declared !== undefined || inst !== undefined) {
    ctx.versions[name] = { ...(declared !== undefined ? { declared } : {}), ...(inst !== undefined ? { installed: inst } : {}) };
  }
  if (inst) return { version: inst, source: 'installed', ...(declared !== undefined ? { spec: declared } : {}) };
  if (declared === undefined) return { version: null, source: 'none' };
  return { version: minVersion(declared), source: 'declared', spec: declared };
}

async function checkPackages(ctx: Ctx, pkg: Pkg, kind: ProjectKind, imports: Set<string>): Promise<void> {
  for (const [script, command] of Object.entries(pkg.scripts)) {
    const m = /(?:^|[\s;&|])(?:npx\s+|pnpm\s+(?:exec\s+)?|bunx\s+)?think\s+(init|types|studio|state|inspect|dev|build)\b/.exec(command);
    if (!m) continue;
    add(ctx, {
      id: 'package.think-cli-removed', severity: 'error', file: 'package.json', line: lineOf(pkg.text, `"${script}"`),
      message: `Script "${script}" runs \`think ${m[1]}\`; the think CLI was removed in @cloudflare/think 0.16.0.`,
      fix: THINK_CLI_FIX[m[1] as string],
    });
  }
  if ('create-think' in pkg.deps) {
    add(ctx, { id: 'package.think-cli-removed', severity: 'error', file: 'package.json', line: lineOf(pkg.text, '"create-think"'), message: '`create-think` was removed in @cloudflare/think 0.16.0.', fix: THINK_CLI_FIX.init });
  }
  if (kind !== 'think') return;

  const thinkPkg = await installedPackage(ctx, '@cloudflare/think');
  const think = resolvedVersion(ctx, '@cloudflare/think', pkg, thinkPkg);
  if (think.source === 'none') {
    add(ctx, { id: 'deps.think.missing', severity: 'error', file: 'package.json', message: 'Source extends Think but @cloudflare/think is not in dependencies.', fix: 'npm install @cloudflare/think agents ai zod @cloudflare/computer' });
  } else if (!think.version) {
    add(ctx, { id: 'deps.version.unresolved', severity: 'info', file: 'package.json', line: lineOf(pkg.text, '"@cloudflare/think"'), message: `Cannot resolve @cloudflare/think version from "${think.spec}"; version checks use the pinned 0.25.2 table.` });
  } else if (satisfies(think.version, SUPPORTED_THINK_RANGE) === false) {
    add(ctx, {
      id: 'think.version.unsupported', severity: 'warn', file: 'package.json', line: lineOf(pkg.text, '"@cloudflare/think"'),
      message: `@cloudflare/think ${think.version} (${think.source}) is outside the range this doctor was built against (${SUPPORTED_THINK_RANGE}); rules may be stale.`,
      fix: 'npm install @cloudflare/think@^0.25.2',
    });
  }

  const peersFromInstall = thinkPkg ? stringRecord(thinkPkg.peerDependencies) : null;
  const peers = peersFromInstall && Object.keys(peersFromInstall).length ? peersFromInstall : PINNED_THINK_PEERS;
  const peerSource = peers === PINNED_THINK_PEERS ? 'pinned @cloudflare/think 0.25.2 peers' : 'installed @cloudflare/think peerDependencies';
  const meta = thinkPkg && isRecord(thinkPkg.peerDependenciesMeta) ? thinkPkg.peerDependenciesMeta : null;
  const optional = new Set(meta ? Object.entries(meta).filter(([, m]) => isRecord(m) && m.optional === true).map(([k]) => k) : PINNED_OPTIONAL_PEERS);
  const importedBy = (pkgName: string): boolean => [...imports].some(i => i === pkgName || i.startsWith(`${pkgName}/`));
  const neededOptional = new Map<string, string>();
  if (imports.has('@cloudflare/think/react')) { neededOptional.set('react', '@cloudflare/think/react'); neededOptional.set('@ai-sdk/react', '@cloudflare/think/react'); }
  if (imports.has('@cloudflare/think/messengers/telegram')) neededOptional.set('@chat-adapter/telegram', '@cloudflare/think/messengers/telegram');

  const resolvedCache = new Map<string, Resolved>();
  for (const [peer, range] of Object.entries(peers)) {
    const isOptional = optional.has(peer);
    const trigger = neededOptional.get(peer);
    if (isOptional && !trigger && !(peer in pkg.deps)) continue;
    const installed = await installedPackage(ctx, peer);
    const r = resolvedVersion(ctx, peer, pkg, installed);
    resolvedCache.set(peer, r);
    if (r.source === 'none') {
      const direct = importedBy(peer);
      add(ctx, {
        id: 'deps.peer.missing', severity: trigger || direct ? 'error' : 'warn', file: 'package.json',
        message: trigger
          ? `${trigger} is imported but its peer ${peer} (${range}) is not installed.`
          : `${peer} is a required peer of @cloudflare/think (${range}) but is not declared in package.json${direct ? ' and is imported by source' : ''}.`,
        fix: `npm install ${peer}@"${range}"`,
      });
      continue;
    }
    if (!r.version) {
      add(ctx, { id: 'deps.version.unresolved', severity: 'info', file: 'package.json', line: lineOf(pkg.text, `"${peer}"`), message: `Cannot resolve a version for ${peer} from "${r.spec}"; skipped the peer range check (${range}).` });
      continue;
    }
    if (satisfies(r.version, range) === false) {
      const aiNote = peer === 'ai' && majorOf(r.version) === 6
        ? ' AI SDK v6 was accepted by Think 0.15-0.19 (peer ai@^6 || ^7), but Think 0.20.0 requires ai@^7 because its bundled providers return v7 models; the docs pages mentioning v6 describe tracing setup, not Think peers.'
        : '';
      add(ctx, {
        id: 'deps.peer.mismatch', severity: 'error', file: 'package.json', line: lineOf(pkg.text, `"${peer}"`),
        message: `${peer} ${r.version} (${r.source}) does not satisfy @cloudflare/think's peer range ${range} (${peerSource}).${aiNote}`,
        fix: `npm install ${peer}@"${range}"`,
      });
    }
  }

  await checkAiSdkMajors(ctx, pkg, resolvedCache.get('ai'));
}

async function checkAiSdkMajors(ctx: Ctx, pkg: Pkg, ai: Resolved | undefined): Promise<void> {
  if (!ai?.version) return;
  const aiMajor = majorOf(ai.version);
  const aiPkg = ai.source === 'installed' ? await installedPackage(ctx, 'ai') : null;
  const aiProvider = aiPkg ? stringRecord(aiPkg.dependencies)['@ai-sdk/provider'] : undefined;
  const aiProviderMajor = aiProvider ? majorOf(aiProvider) : null;
  for (const name of Object.keys(pkg.deps).filter(n => n.startsWith('@ai-sdk/') || n === 'workers-ai-provider')) {
    const installed = await installedPackage(ctx, name);
    if (installed && ai.source === 'installed') {
      const deps = { ...stringRecord(installed.dependencies), ...stringRecord(installed.peerDependencies) };
      const version = typeof installed.version === 'string' ? installed.version : '?';
      if (deps.ai && satisfies(ai.version, deps.ai) === false) {
        add(ctx, { id: 'deps.ai-sdk.major-mismatch', severity: 'error', file: 'package.json', line: lineOf(pkg.text, `"${name}"`), message: `${name} ${version} requires ai ${deps.ai}, but ai ${ai.version} is installed.`, fix: `Install the ${name} major built for ai@${aiMajor}.` });
        continue;
      }
      const provider = deps['@ai-sdk/provider'];
      const providerMajor = provider ? majorOf(provider) : null;
      if (providerMajor !== null && aiProviderMajor !== null && providerMajor !== aiProviderMajor) {
        add(ctx, { id: 'deps.ai-sdk.major-mismatch', severity: 'error', file: 'package.json', line: lineOf(pkg.text, `"${name}"`), message: `${name} ${version} implements @ai-sdk/provider v${providerMajor}, but ai ${ai.version} uses provider v${aiProviderMajor}; its models will not load.`, fix: `Install the ${name} major built for ai@${aiMajor}.` });
      }
      continue;
    }
    const expected = aiMajor === 7 ? AI7_COMPANION_MAJORS[name] : undefined;
    const spec = pkg.deps[name] as string;
    const declaredMajor = majorOf(spec);
    if (expected === undefined || declaredMajor === null || declaredMajor === expected) continue;
    add(ctx, { id: 'deps.ai-sdk.major-mismatch', severity: 'warn', file: 'package.json', line: lineOf(pkg.text, `"${name}"`), message: `${name} "${spec}" is major ${declaredMajor}; the release paired with ai@7 is major ${expected} (pinned table; install packages for an exact check).`, fix: `npm install ${name}@^${expected}` });
  }
}

type WranglerLoad = { config: WranglerConfig | null };

async function loadWrangler(ctx: Ctx): Promise<WranglerLoad> {
  const names = ['wrangler.json', 'wrangler.jsonc', 'wrangler.toml'];
  const present: Array<{ name: string; text: string }> = [];
  for (const name of names) {
    const text = await safeRead(ctx, name);
    if (text !== null) present.push({ name, text });
  }
  const chosen = present[0];
  if (!chosen) return { config: null };
  if (present.length > 1) {
    add(ctx, { id: 'wrangler.multiple', severity: 'warn', file: chosen.name, message: `Found ${present.map(p => p.name).join(', ')}; Wrangler uses ${chosen.name} (lookup order wrangler.json, wrangler.jsonc, wrangler.toml), so only it was checked.`, fix: 'Keep one Wrangler config file.' });
  }
  try {
    const raw = chosen.name.endsWith('.toml') ? parseTomlSubset(chosen.text) : parseJsonc(chosen.text);
    return { config: toWranglerConfig(chosen.name, chosen.text, raw) };
  } catch (error) {
    const toml = chosen.name.endsWith('.toml');
    add(ctx, {
      id: toml ? 'wrangler.toml-unparsed' : 'wrangler.parse-failed', severity: toml ? 'info' : 'error', file: chosen.name,
      message: toml
        ? `Cannot parse ${chosen.name} with the minimal TOML reader (${error instanceof Error ? error.message : String(error)}); Wrangler checks skipped.`
        : `${chosen.name} is not valid JSONC: ${error instanceof Error ? error.message : String(error)}`,
      ...(toml ? { fix: 'Convert to wrangler.jsonc for full checks.' } : {}),
    });
    return { config: null };
  }
}

type AgentClass = { decl: ClassDecl; exportName: string; kind: AgentKind; chain: ClassDecl[] };

function checkWrangler(ctx: Ctx, cfg: WranglerConfig, agents: AgentClass[], index: ClassIndex, exportedNames: Set<string>, exportsComplete: boolean): void {
  const file = cfg.file;
  if (!cfg.compatibilityDate) {
    add(ctx, { id: 'wrangler.compatibility-date.missing', severity: 'error', file, message: 'compatibility_date is not set.', fix: 'Add "compatibility_date": "<today, YYYY-MM-DD>".' });
  }
  if (!cfg.compatibilityFlags.some(f => f === 'nodejs_compat' || f === 'nodejs_compat_v2')) {
    add(ctx, { id: 'wrangler.nodejs-compat.missing', severity: 'error', file, line: lineOf(cfg.text, 'compatibility_flags'), message: 'compatibility_flags does not include "nodejs_compat"; the Agents SDK and Think need Node.js APIs.', fix: 'Add "compatibility_flags": ["nodejs_compat"].' });
  }
  const kinds = migratedClasses(cfg.migrations);
  const bound = new Map(cfg.doBindings.filter(b => !b.scriptName).map(b => [b.className, b]));
  for (const a of agents) {
    const label = `${a.kind === 'think' ? 'Think' : 'Agent'} class ${a.exportName}`;
    const line = lineAt(index.files.get(a.decl.file)?.text ?? '', a.decl.offset);
    const storage = kinds.get(a.exportName);
    if (storage === 'kv') {
      add(ctx, { id: 'wrangler.do.non-sqlite-migration', severity: 'error', file, line: lineOf(cfg.text, `"${a.exportName}"`), message: `${label} is created by a "new_classes" migration (key-value storage). Agents store state in SQLite and need "new_sqlite_classes".`, fix: 'A class cannot switch storage backends in place: for an undeployed class, change new_classes to new_sqlite_classes; otherwise add a new SQLite-backed class and migrate data.' });
    }
    if (!bound.has(a.exportName)) {
      const subAgentRef = new RegExp(`\\b(?:${SUB_AGENT_CALLS.join('|')})\\s*\\((?:[^(),]*,\\s*)*${a.decl.name}\\b`);
      const referenced = [...index.files.values()].some(f => subAgentRef.test(f.code));
      if (!referenced) {
        add(ctx, { id: 'wrangler.do.binding-missing', severity: 'warn', file: a.decl.file, line, message: `${label} has no durable_objects binding in ${file}; it is unreachable as a top-level agent (sub-agents/facets do not need one).`, fix: `Add { "name": "${a.exportName}", "class_name": "${a.exportName}" } to durable_objects.bindings.` });
      }
      continue;
    }
    if (storage === undefined) {
      add(ctx, { id: 'wrangler.do.migration-missing', severity: 'error', file, line: lineOf(cfg.text, `"${a.exportName}"`), message: `${label} is bound but no migration creates it via new_sqlite_classes (or renamed_classes / transferred_classes).`, fix: `Add { "tag": "v<next>", "new_sqlite_classes": ["${a.exportName}"] } to migrations.` });
    }
  }
  if (exportsComplete) {
    for (const b of bound.values()) {
      if (exportedNames.has(b.className)) continue;
      add(ctx, { id: 'wrangler.do.unknown-class', severity: 'error', file, line: lineOf(cfg.text, `"${b.className}"`), message: `durable_objects binding "${b.name}" names class ${b.className}, which no scanned source file exports.`, fix: `Export ${b.className} from the Worker entry, or fix class_name.` });
    }
  }
  if (cfg.tracesEnabled !== true) {
    add(ctx, { id: 'wrangler.observability.traces', severity: 'info', file, message: cfg.tracesEnabled === false ? 'observability.traces.enabled is false; Think turn traces will not appear in the dashboard Agents view.' : 'observability.traces is not enabled; Think emits chat_turn / execute_tool spans that show up in the dashboard Agents view when tracing is on.', fix: 'Add "observability": { "traces": { "enabled": true } }.' });
  }
}

function checkClassSource(ctx: Ctx, cfg: WranglerConfig | null, agents: AgentClass[], index: ClassIndex): void {
  const needsAi: string[] = [];
  for (const a of agents) {
    const src = index.files.get(a.decl.file);
    if (!src) continue;
    const line = lineAt(src.text, a.decl.offset);
    if (/^Think(?:Sub)?Agent_/.test(a.exportName)) {
      add(ctx, { id: 'source.class.generated-name', severity: 'info', file: a.decl.file, line, message: `${a.exportName} looks like a name generated by the removed Think framework. Deployed Durable Objects and sub-agent registries key on Class.name, so keep this exact class name (an export alias is not enough).`, fix: 'To rename, use a data-preserving renamed_classes migration.' });
    }
    if (a.kind !== 'think') continue;
    const prompt = findMethod(index, [a.decl], 'getSystemPrompt');
    const context = findMethod(index, [a.decl], 'configureContext');
    if (prompt && context) {
      add(ctx, { id: 'source.prompt.both', severity: 'info', file: a.decl.file, line: lineAt(src.text, prompt.start), message: `${a.exportName} overrides both getSystemPrompt() and configureContext(): the system prompt is the getSystemPrompt() text first, then each context block below it.` });
    }
    const model = checkModel(ctx, a, index);
    if (model && !findMethod(index, a.chain, 'getAIBinding')) needsAi.push(`${a.exportName} ("${model}")`);
    checkSchedules(ctx, a, index);
  }
  if (!cfg || needsAi.length === 0 || cfg.aiBinding === 'AI') return;
  add(ctx, {
    id: 'wrangler.ai.missing', severity: 'error', file: cfg.file,
    message: `getModel() returns a model id string in ${clip(needsAi.join(', '), 200)}; Think resolves string ids through the Workers AI binding env.AI, but ${cfg.aiBinding ? `the ai binding is named "${cfg.aiBinding}"` : `${cfg.file} has no "ai" binding`}.`,
    fix: cfg.aiBinding ? 'Rename the binding to "AI" or override getAIBinding() to return it.' : 'Add "ai": { "binding": "AI" }.',
  });
}

function checkModel(ctx: Ctx, a: AgentClass, index: ClassIndex): string | null {
  const method = findMethod(index, a.chain, 'getModel');
  if (!method) return null;
  const src = index.files.get(method.decl.file) as SourceFile;
  const body = src.code.slice(method.bodyStart, method.bodyEnd);
  const ret = /\breturn\s+(["'`])([^"'`\n$]*)\1/.exec(body);
  if (!ret) return null;
  const model = ret[2] as string;
  const workersAi = ['@cf/', '@hf/'].some(p => model.startsWith(p) && model.length > p.length);
  const slash = model.indexOf('/');
  if (workersAi || (!model.startsWith('@') && slash > 0 && slash < model.length - 1)) return model;
  const line = lineAt(src.text, method.bodyStart + ret.index);
  if (!ctx.findings.some(f => f.id === 'source.model.invalid-id' && f.file === method.decl.file && f.line === line)) {
    add(ctx, { id: 'source.model.invalid-id', severity: 'error', file: method.decl.file, line, message: `getModel() returns "${model}", which Think rejects at turn time: use a Workers AI id ("@cf/...") or a "<provider>/<model>" AI Gateway slug, or return a LanguageModel.` });
  }
  return null;
}

function checkSchedules(ctx: Ctx, a: AgentClass, index: ClassIndex): void {
  const method = findMethod(index, [a.decl], 'getScheduledTasks');
  if (!method) return;
  const src = index.files.get(method.decl.file) as SourceFile;
  const code = src.code;
  const degraded = 'Think does not fail startup: it logs "[Think] onStart step \\"scheduled-task-reconcile\\" failed; continuing with degraded state" and none of this agent\'s declared tasks are reconciled, so they silently never run.';
  const tzMethod = findMethod(index, a.chain, 'getDefaultTimezone');
  let defaultTz: TzInput;
  if (tzMethod) {
    const tzFile = index.files.get(tzMethod.decl.file);
    const tzBody = (tzFile?.code ?? '').slice(tzMethod.bodyStart + 1, tzMethod.bodyEnd);
    const returns = tzBody.match(/\breturn\b/g)?.length ?? 0;
    const lit = /^\s*return\s+(["'])([^"'\n]+)\1\s*;?\s*$/.exec(tzBody);
    defaultTz = lit ? (lit[2] as string) : returns > 0 ? UNKNOWN_TZ : undefined;
    if (typeof defaultTz === 'string') {
      try {
        validateTimezone(defaultTz);
      } catch (error) {
        add(ctx, { id: 'schedule.invalid', severity: 'error', file: tzMethod.decl.file, line: lineAt(tzFile?.text ?? '', tzMethod.start + 1), message: `getDefaultTimezone() in ${a.exportName} returns "${defaultTz}": ${error instanceof Error ? error.message : String(error)}. The scheduler validates the default zone before any task. ${degraded}`, fix: 'Return an IANA zone name such as "Europe/London".' });
        defaultTz = UNKNOWN_TZ;
      }
    }
  }
  const spans = braceSpans(code, method.bodyStart, method.bodyEnd + 1);
  const parentOf = (span: [number, number]) => innermostSpan(spans, span[0]);
  const containers = new Set(spans
    .filter(span => parentOf(span)?.[0] === method.bodyStart && /(?:\breturn|=)\s*$/.test(code.slice(Math.max(0, span[0] - 40), span[0])))
    .map(span => span[0]));
  const masked = maskStrings(code);
  const propRe = /(?:^|[\s,{])["']?(schedule|timezone|prompt|handler)["']?\s*(:|\()/g;
  type Task = { span: [number, number]; schedule?: { value: LiteralValue; offset: number }; timezone?: LiteralValue; prompt: number; handler: number; dynamic: boolean };
  const tasks = new Map<number, Task>();
  propRe.lastIndex = method.bodyStart + 1;
  for (let m = propRe.exec(masked); m && m.index < method.bodyEnd; m = propRe.exec(masked)) {
    const key = m[1] as string;
    const offset = m.index + m[0].indexOf(key);
    const span = innermostSpan(spans, offset);
    const container = span && parentOf(span);
    if (!span || !container || !containers.has(container[0])) continue;
    const task = tasks.get(span[0]) ?? { span, prompt: 0, handler: 0, dynamic: /\.\.\./.test(masked.slice(span[0], span[1])) };
    tasks.set(span[0], task);
    if (key === 'prompt') task.prompt++;
    else if (key === 'handler') task.handler++;
    else if (m[2] === ':') {
      const value = readValue(code, m.index + m[0].length);
      if (key === 'schedule') task.schedule = { value, offset };
      else task.timezone = value;
    }
  }
  for (const task of tasks.values()) {
    if (!task.schedule) continue;
    const before = code.slice(Math.max(method.bodyStart, task.span[0] - 120), task.span[0]);
    const nameMatch = /(?:["']([^"'\n]+)["']|([A-Za-z_$][\w$]*))\s*:\s*$/.exec(before);
    const name = nameMatch?.[1] ?? nameMatch?.[2] ?? '?';
    const line = lineAt(src.text, task.schedule.offset);
    const where = { file: method.decl.file, line };
    if (nameMatch && !/^[A-Za-z0-9_-]+$/.test(name)) {
      add(ctx, { id: 'schedule.invalid', severity: 'error', ...where, message: `Scheduled task name "${name}" in ${a.exportName} must use letters, numbers, "_" or "-". ${degraded}` });
    }
    if (!task.dynamic && task.prompt + task.handler !== 1) {
      add(ctx, { id: 'schedule.prompt-handler', severity: 'error', ...where, message: `Scheduled task "${name}" in ${a.exportName} must define exactly one of prompt or handler. ${degraded}` });
    }
    const value = task.schedule.value;
    if (value.kind === 'object') {
      add(ctx, { id: 'schedule.not-string', severity: 'error', ...where, message: `Scheduled task "${name}" in ${a.exportName} has a non-string schedule (object literal). The schedule must be a DSL string such as "every 1 hour". ${degraded}`, fix: 'Use "every <n> minute(s)|hour(s)", "every day at HH:mm", "every weekday at HH:mm" or "every week on <days> at HH:mm" (wall-clock forms need a timezone).' });
      continue;
    }
    if (value.kind === 'dynamic') {
      add(ctx, { id: 'schedule.dynamic', severity: 'info', ...where, message: `Scheduled task "${name}" in ${a.exportName} computes its schedule (${clip(value.text.trim(), 60)}); it cannot be checked statically.` });
      continue;
    }
    const taskTz: TzInput = task.timezone === undefined ? undefined : task.timezone.kind === 'string' ? task.timezone.value : UNKNOWN_TZ;
    const result = checkDeclaredSchedule(value.value, taskTz, defaultTz);
    if (!result.ok) {
      add(ctx, {
        id: 'schedule.invalid', severity: 'error', ...where,
        message: `Scheduled task "${name}" in ${a.exportName}: ${result.error}. ${degraded}`,
        fix: /requires a timezone/.test(result.error)
          ? 'Append " in <IANA zone>", set the task "timezone", or override getDefaultTimezone().'
          : 'Valid forms: "every 1 minute", "every 5 minutes", "every 1 hour", "every 2 hours" (no timezone), "every day at 09:00", "every weekday at 09:00", "every week on mon,wed at 09:00" (+ timezone).',
      });
    }
  }
}

async function checkDecorators(ctx: Ctx, files: SourceFile[]): Promise<void> {
  const users = files.filter(f => /^[ \t]*@[A-Za-z_$][\w$.]*\s*(?:\(|$)/m.test(f.code));
  const first = users[0];
  if (!first) return;
  const line = lineAt(first.text, first.code.search(/^[ \t]*@[A-Za-z_$]/m));
  const tsText = await safeRead(ctx, 'tsconfig.json');
  let tsconfig: Record<string, unknown> = {};
  if (tsText) {
    try {
      const parsed = parseJsonc(tsText);
      if (isRecord(parsed)) tsconfig = parsed;
    } catch {
      add(ctx, { id: 'io.read-failed', severity: 'info', file: 'tsconfig.json', message: 'tsconfig.json is not valid JSONC; decorator settings not checked.' });
    }
  }
  const options = isRecord(tsconfig.compilerOptions) ? tsconfig.compilerOptions : {};
  if (options.experimentalDecorators === true) {
    add(ctx, { id: 'source.decorators.experimental', severity: 'error', file: 'tsconfig.json', line: tsText ? lineOf(tsText, 'experimentalDecorators') : undefined, message: 'tsconfig sets "experimentalDecorators": true. The Agents SDK uses TC39 standard decorators; the legacy transform silently breaks @callable() at runtime.', fix: 'Remove experimentalDecorators (extend "agents/tsconfig").' });
  }
  let viteFile: string | null = null;
  let viteText = '';
  for (const name of ['vite.config.ts', 'vite.config.mts', 'vite.config.js', 'vite.config.mjs']) {
    const text = await safeRead(ctx, name);
    if (text !== null) { viteFile = name; viteText = text; break; }
  }
  if (viteFile && !/["']agents\/vite["']/.test(viteText)) {
    add(ctx, { id: 'source.decorators.vite-plugin', severity: 'error', file: viteFile, message: `Decorators are used (${first.rel}:${line}) but ${viteFile} does not load the agents() plugin from "agents/vite". Vite 8 (Oxc) does not transform TC39 decorators, so @callable() fails at runtime.`, fix: 'import agents from "agents/vite"; plugins: [agents(), cloudflare()]' });
  }
  const extendsAgents = stringArray(Array.isArray(tsconfig.extends) ? tsconfig.extends : [tsconfig.extends]).some(e => e.startsWith('agents/tsconfig'));
  if (!viteFile && !extendsAgents && options.experimentalDecorators !== true) {
    add(ctx, { id: 'source.decorators.toolchain', severity: 'info', file: first.rel, line, message: `Decorators are used but ${tsText ? 'tsconfig.json does not extend "agents/tsconfig"' : 'there is no tsconfig.json'}. Wrangler's esbuild handles TC39 decorators; other bundlers must support the 2023-11 decorators proposal (target ES2021+).`, fix: 'Add { "extends": "agents/tsconfig" } to tsconfig.json.' });
  }
}

function checkImports(ctx: Ctx, files: SourceFile[], thinkSubpaths: string[], subpathSource: string): void {
  const reported = new Set<string>();
  for (const f of files) {
    for (const imp of f.imports) {
      const key = `${f.rel}:${imp.module}`;
      if (reported.has(key)) continue;
      const line = lineAt(f.text, imp.offset);
      const removed = REMOVED_IMPORTS[imp.module] ?? (imp.module.startsWith('virtual:think/') ? REMOVED_IMPORTS['virtual:think/entry'] : undefined);
      if (removed) {
        reported.add(key);
        add(ctx, { id: 'source.import.removed', severity: 'error', file: f.rel, line, message: `Imports "${imp.module}", which no longer exists.`, fix: removed });
        continue;
      }
      if (imp.module === '@cloudflare/think/tools/execute') {
        reported.add(key);
        add(ctx, { id: 'source.import.deprecated', severity: 'warn', file: f.rel, line, message: 'createExecuteTool / createExecuteRuntime from "@cloudflare/think/tools/execute" are deprecated and will be removed along with @cloudflare/codemode.', fix: 'Give the Workspace a codemode backend with a `codemode:tools` module (createToolBindings(forAISDKTools(() => this.getTools())) from @cloudflare/computer) and let the model use exec.' });
        continue;
      }
      if (imp.module === '@cloudflare/think/tools/browser') {
        reported.add(key);
        add(ctx, { id: 'source.import.codemode-backed', severity: 'info', file: f.rel, line, message: '"@cloudflare/think/tools/browser" is not deprecated, but its browser_execute tool runs on the codemode runtime that is slated for removal with @cloudflare/codemode; the quick-action tools (createQuickActionTools) do not depend on it.' });
        continue;
      }
      if (imp.module.startsWith('@cloudflare/think/')) {
        const sub = `.${imp.module.slice('@cloudflare/think'.length)}`;
        if (!thinkSubpaths.includes(sub)) {
          reported.add(key);
          add(ctx, { id: 'source.import.unknown-subpath', severity: 'error', file: f.rel, line, message: `"${imp.module}" is not exported by @cloudflare/think (${subpathSource}).`, fix: `Available subpaths: ${thinkSubpaths.map(s => s === '.' ? '@cloudflare/think' : `@cloudflare/think${s.slice(1)}`).join(', ')}.` });
        }
      }
    }
  }
}

function checkAgentMemory(ctx: Ctx, cfg: WranglerConfig | null, files: SourceFile[]): void {
  const seen = new Set<string>();
  for (const f of files) {
    for (const m of f.code.matchAll(/\benv\.([A-Za-z_$][\w$]*)\.getProfile\s*\(/g)) {
      const binding = m[1] as string;
      if (seen.has(binding)) continue;
      seen.add(binding);
      if (cfg && cfg.agentMemoryBindings.includes(binding)) continue;
      add(ctx, { id: 'wrangler.agent-memory.missing', severity: 'warn', file: f.rel, line: lineAt(f.text, m.index ?? 0), message: `env.${binding}.getProfile() looks like Agent Memory, but ${cfg ? cfg.file : 'the Wrangler config'} has no agent_memory binding named "${binding}". Agent Memory is in private beta and needs a namespace created first.`, fix: `Add "agent_memory": [{ "binding": "${binding}", "namespace": "<namespace>" }].` });
    }
  }
}

async function collectSources(ctx: Ctx, cfg: WranglerConfig | null, maxFiles: number): Promise<{ files: SourceFile[]; complete: boolean }> {
  const rels = new Set<string>();
  let complete = true;
  const listed = await safeList(ctx, 'src', maxFiles + 1);
  if (listed.length > maxFiles) complete = false;
  for (const r of listed.slice(0, maxFiles)) rels.add(r);
  const main = cfg?.main?.replace(/^\.\//, '');
  if (main && !main.startsWith('src/') && !main.split(/[\\/]/).includes('..')) {
    const dir = path.posix.dirname(main);
    if (dir === '.') rels.add(main);
    else {
      const extra = await safeList(ctx, dir, maxFiles + 1);
      if (extra.length > maxFiles) complete = false;
      for (const r of extra.slice(0, maxFiles)) rels.add(r);
    }
  }
  for (const name of ['vite.config.ts', 'vite.config.mts', 'vite.config.js', 'vite.config.mjs']) rels.add(name);
  const files: SourceFile[] = [];
  for (const rel of [...rels].slice(0, maxFiles + 4)) {
    const text = await safeRead(ctx, rel);
    if (text !== null) files.push(parseSource(rel, text));
  }
  if (!complete) {
    ctx.truncated = true;
    add(ctx, { id: 'source.scan-truncated', severity: 'info', message: `Scanned the first ${maxFiles} source files only; class, binding and schedule checks may be incomplete.` });
  }
  return { files, complete };
}

function buildIndex(files: SourceFile[]): ClassIndex {
  const all = files.flatMap(f => f.classes);
  return { all, byName: new Map(all.map(c => [c.name, c])), files: new Map(files.map(f => [f.rel, f])) };
}

function agentClasses(index: ClassIndex, files: SourceFile[]): AgentClass[] {
  const out: AgentClass[] = [];
  const seen = new Set<string>();
  const push = (decl: ClassDecl, exportName: string): void => {
    if (decl.abstract || seen.has(exportName)) return;
    const { kind, chain } = classChain(index, decl);
    if (!kind) return;
    seen.add(exportName);
    out.push({ decl, exportName, kind, chain });
  };
  for (const decl of index.all) if (decl.exported) push(decl, decl.name);
  for (const f of files) {
    for (const [exported, local] of f.exportAliases) {
      const decl = f.classes.find(c => c.name === local) ?? index.byName.get(f.bindings.get(local)?.imported ?? local);
      if (decl) push(decl, exported);
    }
  }
  return out;
}

export async function runDoctor(fs: ProjectFs, opts: DoctorOptions = {}): Promise<DoctorReport> {
  const maxFindings = Math.max(1, opts.maxFindings ?? 200);
  const maxFiles = Math.max(1, opts.maxSourceFiles ?? 300);
  const ctx: Ctx = { fs, findings: [], versions: {}, truncated: false };

  const pkgText = await safeRead(ctx, 'package.json');
  let pkg: Pkg | null = null;
  if (pkgText !== null) {
    try {
      const raw: unknown = JSON.parse(pkgText);
      const rec = isRecord(raw) ? raw : {};
      pkg = { text: pkgText, deps: { ...stringRecord(rec.devDependencies), ...stringRecord(rec.dependencies) }, scripts: stringRecord(rec.scripts) };
    } catch (error) {
      add(ctx, { id: 'package.invalid-json', severity: 'error', file: 'package.json', message: `package.json is not valid JSON: ${error instanceof Error ? error.message : String(error)}` });
    }
  }

  const { config } = await loadWrangler(ctx);
  const { files, complete } = await collectSources(ctx, config, maxFiles);
  const index = buildIndex(files);
  const agents = agentClasses(index, files);
  const imports = new Set(files.flatMap(f => f.imports.map(i => i.module)));
  const deps = pkg?.deps ?? {};
  const thinkUsed = '@cloudflare/think' in deps || agents.some(a => a.kind === 'think') || [...imports].some(i => i === '@cloudflare/think' || i.startsWith('@cloudflare/think/'));
  const agentsUsed = 'agents' in deps || '@cloudflare/ai-chat' in deps || agents.length > 0;
  const projectKind: ProjectKind = thinkUsed ? 'think' : agentsUsed ? 'agents' : 'not-think';

  if (pkgText === null) {
    const notThink = projectKind === 'not-think';
    add(ctx, { id: 'package.missing', severity: notThink ? 'info' : 'error', message: notThink ? 'No package.json here; this does not look like a project root.' : 'No package.json at the project root.', ...(notThink ? { fix: 'Run the doctor on the directory that holds the Think project\'s package.json and wrangler config.' } : {}) });
  }
  if (projectKind === 'not-think') {
    add(ctx, { id: 'project.not-think', severity: 'info', message: 'No @cloudflare/think or agents dependency and no class extending Think/Agent was found; nothing to check.' });
  } else {
    if (pkg) await checkPackages(ctx, pkg, projectKind, imports);
    if (config) {
      const exported = new Set(files.flatMap(f => [...f.exportedNames]));
      const exportsComplete = complete && !files.some(f => f.starExport);
      checkWrangler(ctx, config, agents, index, exported, exportsComplete);
    } else if (!ctx.findings.some(f => f.id === 'wrangler.parse-failed' || f.id === 'wrangler.toml-unparsed')) {
      add(ctx, { id: 'wrangler.missing', severity: 'error', message: 'No wrangler.json, wrangler.jsonc or wrangler.toml at the project root.', fix: 'Create wrangler.jsonc with main, compatibility_date, compatibility_flags ["nodejs_compat"], durable_objects bindings and new_sqlite_classes migrations.' });
    }
    const thinkPkg = await installedPackage(ctx, '@cloudflare/think');
    const exportsMap = thinkPkg && isRecord(thinkPkg.exports) ? Object.keys(thinkPkg.exports) : null;
    checkImports(ctx, files, exportsMap ?? PINNED_THINK_SUBPATHS, exportsMap ? 'installed package exports' : 'pinned 0.25.2 exports');
    checkClassSource(ctx, config, agents, index);
    checkAgentMemory(ctx, config, files);
    await checkDecorators(ctx, files.filter(f => !f.rel.startsWith('vite.config.')));
  }

  const order: Record<Severity, number> = { error: 0, warn: 1, info: 2 };
  const sorted = ctx.findings.map((f, i) => ({ f, i })).sort((a, b) => order[a.f.severity] - order[b.f.severity] || a.i - b.i).map(x => x.f);
  const truncated = ctx.truncated || sorted.length > maxFindings;
  return { projectKind, versions: ctx.versions, findings: sorted.slice(0, maxFindings), truncated };
}

// ---------- Node adapter ----------

// boundary: an ancestor of rootDir that installed packages under node_modules/ may resolve into
// (pnpm and other workspaces link node_modules/<pkg> to a store above the project).
export type NodeFsLimits = { maxFileBytes?: number; maxDepth?: number; boundary?: string };
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', 'coverage', '.wrangler', '.git']);

function checkRel(rel: string): string {
  if (typeof rel !== 'string' || rel.includes('\0')) throw new Error('invalid path');
  if (path.isAbsolute(rel) || /^[A-Za-z]:/.test(rel) || rel.startsWith('\\')) throw new Error(`absolute path rejected: ${rel}`);
  const parts = rel.split(/[\\/]+/).filter(p => p && p !== '.');
  if (parts.includes('..')) throw new Error(`path traversal rejected: ${rel}`);
  return parts.join('/');
}

function inside(root: string, target: string): boolean {
  return target === root || target.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
}

function isMissing(error: unknown): boolean {
  const code = (error as { code?: string } | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

export function nodeProjectFs(rootDir: string, limits: NodeFsLimits = {}): ProjectFs {
  const maxBytes = limits.maxFileBytes ?? 1024 * 1024;
  const maxDepth = limits.maxDepth ?? 12;
  let realRoot: Promise<string> | null = null;
  const root = (): Promise<string> => (realRoot ??= realpath(path.resolve(rootDir)));
  let realBoundary: Promise<string> | null = null;
  const boundary = async (): Promise<string> => {
    const base = await root();
    if (limits.boundary === undefined) return base;
    const outer = await (realBoundary ??= realpath(path.resolve(limits.boundary)));
    return inside(outer, base) ? outer : base;
  };

  async function resolveInside(rel: string): Promise<string | null> {
    const clean = checkRel(rel);
    const base = await root();
    let real: string;
    try {
      real = await realpath(path.join(base, clean));
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
    const limit = clean.split('/')[0] === 'node_modules' ? await boundary() : base;
    if (!inside(limit, real)) throw new Error(`path escapes project root: ${rel}`);
    return real;
  }

  return {
    async readFile(rel) {
      const target = await resolveInside(rel);
      if (!target) return null;
      const info = await lstat(target);
      if (!info.isFile()) return null;
      if (info.size > maxBytes) throw new Error(`file is ${info.size} bytes, over the ${maxBytes}-byte limit`);
      return readNodeFile(target, 'utf8');
    },
    async listFiles(relDir, exts, limit) {
      const start = await resolveInside(relDir);
      if (!start || limit <= 0) return [];
      const base = await root();
      const out: string[] = [];
      const walk = async (dir: string, depth: number): Promise<void> => {
        if (depth > maxDepth || out.length >= limit) return;
        let entries;
        try {
          entries = await readdir(dir, { withFileTypes: true });
        } catch (error) {
          if (isMissing(error)) return;
          throw error;
        }
        entries.sort((a, b) => a.name.localeCompare(b.name));
        for (const entry of entries) {
          if (out.length >= limit) return;
          if (entry.isSymbolicLink()) continue;
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            if (!entry.name.startsWith('.') && !SKIP_DIRS.has(entry.name)) await walk(full, depth + 1);
          } else if (entry.isFile() && exts.some(e => entry.name.endsWith(e)) && !entry.name.endsWith('.d.ts')) {
            out.push(path.relative(base, full).split(path.sep).join('/'));
          }
        }
      };
      const info = await lstat(start);
      if (info.isDirectory()) await walk(start, 0);
      return out;
    },
  };
}
