import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DOCS_ORIGIN = 'https://developers.cloudflare.com';
export const DOCS_INDEX_URL = `${DOCS_ORIGIN}/agents/llms.txt`;
export const THINK_PAGE_PREFIX = `${DOCS_ORIGIN}/agents/harnesses/think/`;
export const DEFAULT_RELATED_PAGES: readonly string[] = [
  `${DOCS_ORIGIN}/agents/agent-class/agent-tools/index.md`,
  `${DOCS_ORIGIN}/agents/concepts/context/index.md`,
  `${DOCS_ORIGIN}/agents/concepts/sessions/index.md`,
  `${DOCS_ORIGIN}/agents/runtime/capabilities/sessions/index.md`,
  `${DOCS_ORIGIN}/agents/tools/skills/index.md`,
  `${DOCS_ORIGIN}/agents/getting-started/testing-your-agent/index.md`,
];

export const TOPIC_MAX_CHARS = 40_000;
export const TOPIC_LIST_MAX = 200;

const FENCE = /^\s*(```|~~~)/;
const PAGE_TITLE = /^# \S/;
const FOOTER = 'Was this helpful?';

export function cleanDocPage(raw: string): string | null {
  const lines = raw.replace(/\r\n?/g, '\n').split('\n');
  let index = 0;
  if (lines[0]?.trim() === '---') {
    const close = lines.indexOf('---', 1);
    if (close > 0) index = close + 1;
  }
  let start = -1;
  let inFence = false;
  for (; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    if (FENCE.test(line)) inFence = !inFence;
    else if (!inFence && PAGE_TITLE.test(line)) {
      start = index;
      break;
    }
  }
  if (start < 0) return null;
  let end = lines.length;
  inFence = false;
  for (let cursor = start; cursor < lines.length; cursor += 1) {
    const line = lines[cursor] ?? '';
    if (FENCE.test(line)) inFence = !inFence;
    else if (!inFence && line.trim() === FOOTER) {
      end = cursor;
      break;
    }
  }
  const body = lines.slice(start, end);
  while (body.length > 0 && body[body.length - 1]?.trim() === '') body.pop();
  return `${body.join('\n')}\n`;
}

export function referenceFileName(url: string): string {
  const path = new URL(url).pathname
    .replace(/^\/agents\//, '')
    .replace(/\/?index\.md$/, '')
    .replace(/\/$/, '')
    .replace(/^harnesses\//, '');
  const slug = path.split('/').filter(Boolean).join('-').toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]*$/.test(slug)) throw new Error(`Cannot derive a reference name from ${url}`);
  return `${slug}.md`;
}

export function renderReference(url: string, cleaned: string): string {
  return `<!-- source: ${url} -->\n\n${cleaned}`;
}

export function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

export function selectPages(llmsTxt: string, related: readonly string[]): string[] {
  const linked = new Set<string>();
  for (const match of llmsTxt.matchAll(/\]\((https:\/\/developers\.cloudflare\.com\/agents\/[^)\s]+\/index\.md)\)/g)) {
    if (match[1]) linked.add(match[1]);
  }
  const wanted = new Set(related);
  return [...linked].filter((url) => url.startsWith(THINK_PAGE_PREFIX) || wanted.has(url)).sort();
}

export function extractApiRows(markdown: string): string[] {
  return markdown
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('| `'));
}

export type ApiRowDiff = { added: string[]; removed: string[] };

export function diffApiRows(before: string, after: string): ApiRowDiff {
  const oldRows = extractApiRows(before);
  const newRows = extractApiRows(after);
  const oldSet = new Set(oldRows);
  const newSet = new Set(newRows);
  return {
    added: newRows.filter((row) => !oldSet.has(row)),
    removed: oldRows.filter((row) => !newSet.has(row)),
  };
}

export type DocsSource = { url: string; file: string; sha256: string };

export type PageResult = { url: string; file: string; rendered: string | null };

export function nextSources(results: readonly PageResult[], previous: readonly DocsSource[]): DocsSource[] {
  const sources: DocsSource[] = [];
  for (const result of results) {
    if (result.rendered !== null) sources.push({ url: result.url, file: result.file, sha256: sha256(result.rendered) });
    else {
      const kept = previous.find((source) => source.url === result.url);
      if (kept) sources.push(kept);
    }
  }
  return sources.sort((left, right) => left.file.localeCompare(right.file));
}

export type DocsSnapshot = {
  thinkVersion: string;
  docsDescribe: string;
  agentsVersion: string;
  fetchedAt: string;
  sources: DocsSource[];
};

function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0) throw new Error(`docs-snapshot.json: ${field} must be a non-empty string`);
  return value;
}

export function parseSnapshot(value: unknown): DocsSnapshot {
  if (typeof value !== 'object' || value === null) throw new Error('docs-snapshot.json: expected an object');
  const record = value as Record<string, unknown>;
  if (!Array.isArray(record.sources)) throw new Error('docs-snapshot.json: sources must be an array');
  return {
    thinkVersion: requireString(record.thinkVersion, 'thinkVersion'),
    docsDescribe: requireString(record.docsDescribe, 'docsDescribe'),
    agentsVersion: requireString(record.agentsVersion, 'agentsVersion'),
    fetchedAt: requireString(record.fetchedAt, 'fetchedAt'),
    sources: record.sources.map((entry: unknown, position: number) => {
      if (typeof entry !== 'object' || entry === null) throw new Error(`docs-snapshot.json: sources[${position}] must be an object`);
      const source = entry as Record<string, unknown>;
      return {
        url: requireString(source.url, `sources[${position}].url`),
        file: requireString(source.file, `sources[${position}].file`),
        sha256: requireString(source.sha256, `sources[${position}].sha256`),
      };
    }),
  };
}

function pluginFile(relative: string): string {
  const candidates = [new URL(`./${relative}`, import.meta.url), new URL(`../${relative}`, import.meta.url)].map((url) => fileURLToPath(url));
  return candidates.find((candidate) => existsSync(candidate)) ?? candidates[0]!;
}

export function defaultReferencesDir(): string {
  return pluginFile('skills/cloudflare-think/references');
}

export function defaultSnapshotPath(): string {
  return pluginFile('docs-snapshot.json');
}

export function loadSnapshot(path: string = defaultSnapshotPath()): DocsSnapshot {
  return parseSnapshot(JSON.parse(readFileSync(path, 'utf8')));
}

export function listTopics(dir: string = defaultReferencesDir()): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith('.md'))
    .map((name) => name.slice(0, -'.md'.length))
    .sort()
    .slice(0, TOPIC_LIST_MAX);
}

export type ReadTopicOptions = { dir?: string; maxChars?: number };

export function readTopic(name: string, options: ReadTopicOptions = {}): string | null {
  const dir = options.dir ?? defaultReferencesDir();
  const maxChars = options.maxChars ?? TOPIC_MAX_CHARS;
  const normalized = name.trim().toLowerCase().replace(/\.md$/, '');
  if (!/^[a-z0-9][a-z0-9.-]*$/.test(normalized)) return null;
  const topics = new Set(listTopics(dir));
  const match = [normalized, `think-${normalized}`].find((candidate) => topics.has(candidate));
  if (!match) return null;
  const text = readFileSync(join(dir, `${match}.md`), 'utf8');
  if (text.length <= maxChars) return text;
  const cut = text.lastIndexOf('\n', maxChars);
  const kept = text.slice(0, cut > 0 ? cut : maxChars);
  return `${kept}\n\n[truncated: showing ${kept.length} of ${text.length} characters of ${match}.md; read ${join(dir, `${match}.md`)} for the rest]\n`;
}

type Version = { major: number; minor: number; patch: number };

function parseVersion(text: string): Version | null {
  const match = /^[\^~=v\s]*(\d+)\.(\d+)\.(\d+)/.exec(text.trim());
  if (!match) return null;
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) };
}

function compareVersions(left: Version, right: Version): number {
  return left.major - right.major || left.minor - right.minor || left.patch - right.patch;
}

export type DocsCheckStatus = 'current' | 'installed-newer' | 'installed-older' | 'not-installed' | 'unparseable';

export type DocsCheck = {
  status: DocsCheckStatus;
  snapshotVersion: string;
  docsDescribe: string;
  installedVersion: string | null;
  breaking: boolean;
  message: string;
};

export function checkDocs(installedVersion: string | null, snapshot: DocsSnapshot = loadSnapshot()): DocsCheck {
  const base = { snapshotVersion: snapshot.thinkVersion, docsDescribe: snapshot.docsDescribe, installedVersion };
  const pinned = `the bundled references are pinned to @cloudflare/think ${snapshot.thinkVersion} (web docs describe ${snapshot.docsDescribe}, fetched ${snapshot.fetchedAt})`;
  if (installedVersion === null) {
    return { ...base, status: 'not-installed', breaking: false, message: `@cloudflare/think is not installed; ${pinned}.` };
  }
  const installed = parseVersion(installedVersion);
  const reference = parseVersion(snapshot.thinkVersion);
  if (!installed || !reference) {
    return { ...base, status: 'unparseable', breaking: false, message: `Cannot compare installed version "${installedVersion}"; ${pinned}.` };
  }
  const order = compareVersions(installed, reference);
  if (order === 0) return { ...base, status: 'current', breaking: false, message: `Installed @cloudflare/think ${installedVersion} matches; ${pinned}.` };
  const breaking = installed.major !== reference.major || (installed.major === 0 && installed.minor !== reference.minor);
  const status: DocsCheckStatus = order > 0 ? 'installed-newer' : 'installed-older';
  const direction = order > 0 ? 'newer than' : 'older than';
  const advice = breaking
    ? `${installed.major !== reference.major ? 'This is a major version change' : 'This is a 0.x minor change, which Think treats as breaking'}: read the docs the installed package ships in node_modules/@cloudflare/think/docs/ and the CHANGELOG at https://github.com/cloudflare/agents/blob/main/packages/think/CHANGELOG.md before trusting the references.`
    : 'Patch-level drift: the references should still hold; check the changelog for fixes.';
  return { ...base, status, breaking, message: `Installed @cloudflare/think ${installedVersion} is ${direction} ${snapshot.thinkVersion}; ${pinned}. ${advice}` };
}
