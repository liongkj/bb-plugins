import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import {
  DEFAULT_RELATED_PAGES,
  DOCS_INDEX_URL,
  DOCS_ORIGIN,
  THINK_PAGE_PREFIX,
  cleanDocPage,
  defaultReferencesDir,
  defaultSnapshotPath,
  diffApiRows,
  nextSources,
  parseSnapshot,
  referenceFileName,
  renderReference,
  selectPages,
  type DocsSnapshot,
  type PageResult,
} from '../docs.js';

const USAGE = `Usage: tsx scripts/refresh-docs.ts [--dry-run] [--from-dir <raw-dir>] [--date YYYY-MM-DD]

Downloads the Think harness pages listed in ${DOCS_INDEX_URL} plus the related
pages already in docs-snapshot.json, cleans them, rewrites the generated files in
skills/cloudflare-think/references/, updates docs-snapshot.json, and prints which
pages changed with the API table rows ("| \`...") added and removed.

--from-dir reads pages already downloaded as <path with / as _>.md plus a "urls"
file listing their URLs, instead of fetching.

Behind an HTTP proxy, run with NODE_USE_ENV_PROXY=1 so fetch() honors HTTPS_PROXY.`;

const { values } = parseArgs({
  options: {
    'dry-run': { type: 'boolean', default: false },
    'from-dir': { type: 'string' },
    date: { type: 'string' },
    help: { type: 'boolean', default: false },
  },
});

if (values.help) {
  console.log(USAGE);
  process.exit(0);
}

const referencesDir = defaultReferencesDir();
const snapshotPath = defaultSnapshotPath();
const fetchedAt = values.date ?? new Date().toISOString().slice(0, 10);
const previous: DocsSnapshot | null = existsSync(snapshotPath) ? parseSnapshot(JSON.parse(readFileSync(snapshotPath, 'utf8'))) : null;

async function fetchText(url: string): Promise<string> {
  const response = await fetch(url, { headers: { accept: 'text/markdown, text/plain' } }).catch((error: unknown) => {
    const cause = error instanceof Error && error.cause instanceof Error ? `: ${error.cause.message}` : '';
    const hint = process.env.HTTPS_PROXY && process.env.NODE_USE_ENV_PROXY !== '1' ? ' (HTTPS_PROXY is set; rerun with NODE_USE_ENV_PROXY=1)' : '';
    throw new Error(`GET ${url} failed${cause}${hint}`);
  });
  if (!response.ok) throw new Error(`GET ${url} -> HTTP ${response.status}`);
  return response.text();
}

function rawFileName(url: string): string {
  return url.slice(`${DOCS_ORIGIN}/agents/`.length).replace(/\//g, '_');
}

async function pageList(): Promise<string[]> {
  const related = new Set([...DEFAULT_RELATED_PAGES, ...(previous?.sources ?? []).map((source) => source.url).filter((url) => !url.startsWith(THINK_PAGE_PREFIX))]);
  if (values['from-dir']) {
    const listed = readFileSync(join(values['from-dir'], 'urls'), 'utf8').split('\n').map((line) => line.trim()).filter(Boolean);
    return listed.filter((url) => existsSync(join(values['from-dir']!, rawFileName(url)))).sort();
  }
  return selectPages(await fetchText(DOCS_INDEX_URL), [...related]);
}

async function rawPage(url: string): Promise<string> {
  if (values['from-dir']) return readFileSync(join(values['from-dir'], rawFileName(url)), 'utf8');
  return fetchText(url);
}

type PageOutcome = { url: string; file: string; state: 'added' | 'changed' | 'unchanged' | 'failed'; detail?: string; added: string[]; removed: string[] };

async function main(): Promise<void> {
  const urls = await pageList();
  const outcomes: PageOutcome[] = [];
  const results: PageResult[] = [];

  for (const url of urls) {
    const file = referenceFileName(url);
    const target = join(referencesDir, file);
    const before = existsSync(target) ? readFileSync(target, 'utf8') : null;
    let cleaned: string | null;
    try {
      cleaned = cleanDocPage(await rawPage(url));
    } catch (error) {
      outcomes.push({ url, file, state: 'failed', detail: (error as Error).message, added: [], removed: [] });
      results.push({ url, file, rendered: null });
      continue;
    }
    if (cleaned === null) {
      outcomes.push({ url, file, state: 'failed', detail: 'no "# " page title found', added: [], removed: [] });
      results.push({ url, file, rendered: null });
      continue;
    }
    const after = renderReference(url, cleaned);
    const diff = diffApiRows(before ?? '', after);
    const state = before === null ? 'added' : before === after ? 'unchanged' : 'changed';
    outcomes.push({ url, file, state, ...diff });
    results.push({ url, file, rendered: after });
    if (!values['dry-run'] && state !== 'unchanged') writeFileSync(target, after);
  }

  const listed = new Set(urls);
  const dropped = (previous?.sources ?? []).filter((source) => !listed.has(source.url));

  const snapshot: DocsSnapshot = {
    thinkVersion: previous?.thinkVersion ?? '0.25.2',
    docsDescribe: previous?.docsDescribe ?? '0.24.0',
    agentsVersion: previous?.agentsVersion ?? '0.36.0',
    fetchedAt,
    sources: nextSources(results, previous?.sources ?? []),
  };
  if (!values['dry-run']) writeFileSync(snapshotPath, `${JSON.stringify(snapshot, null, 2)}\n`);

  const ROW_PREVIEW = 160;
  const ROW_LIMIT = 40;
  const preview = (row: string) => (row.length > ROW_PREVIEW ? `${row.slice(0, ROW_PREVIEW)}…` : row);

  for (const state of ['added', 'changed', 'failed', 'unchanged'] as const) {
    const group = outcomes.filter((outcome) => outcome.state === state);
    console.log(`${state}: ${group.length}${group.length ? ` (${group.map((outcome) => outcome.file).join(', ')})` : ''}`);
  }
  for (const outcome of outcomes.filter((entry) => entry.state === 'failed')) console.log(`  failed ${outcome.url}: ${outcome.detail}`);
  if (dropped.length) console.log(`no longer listed in ${DOCS_INDEX_URL} (files kept, review by hand): ${dropped.map((source) => source.file).join(', ')}`);

  for (const outcome of outcomes.filter((entry) => entry.state === 'changed')) {
    const rows = [...outcome.removed.map((row) => `  - ${preview(row)}`), ...outcome.added.map((row) => `  + ${preview(row)}`)];
    console.log(`\n${outcome.file}: API rows -${outcome.removed.length} +${outcome.added.length}`);
    for (const row of rows.slice(0, ROW_LIMIT)) console.log(row);
    if (rows.length > ROW_LIMIT) console.log(`  … ${rows.length - ROW_LIMIT} more rows not shown`);
  }

  const failed = outcomes.filter((outcome) => outcome.state === 'failed').length;
  if (failed > 0) {
    console.error(`\n${failed} page(s) failed; their previous snapshot entries and files were kept`);
    process.exitCode = 1;
  }
  console.log(`\n${values['dry-run'] ? 'dry run: nothing written' : `wrote ${snapshotPath}`} (fetchedAt ${fetchedAt}, thinkVersion ${snapshot.thinkVersion}; bump thinkVersion/docsDescribe/agentsVersion by hand after re-checking the .d.ts files)`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
