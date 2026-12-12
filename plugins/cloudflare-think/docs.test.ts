import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  checkDocs, cleanDocPage, diffApiRows, extractApiRows, listTopics, loadSnapshot, nextSources, parseSnapshot, readTopic,
  referenceFileName, selectPages, sha256, type DocsSnapshot,
} from './docs.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const rawDir = path.join(here, '.research', 'docs-raw');
const noRaw = !existsSync(rawDir) && 'needs .research/docs-raw';
const raw = (name: string): string => readFileSync(path.join(rawDir, name), 'utf8');

const snapshot = (thinkVersion: string): DocsSnapshot => ({
  thinkVersion, docsDescribe: '0.24.0', agentsVersion: '0.36.0', fetchedAt: '2026-12-12', sources: [],
});

test('cleanDocPage strips front matter, site chrome and footer from a real page', { skip: noRaw }, () => {
  const input = raw('harnesses_think_configuration_index.md');
  assert.ok(input.startsWith('---'));
  const cleaned = cleanDocPage(input);
  assert.ok(cleaned);
  assert.match(cleaned, /^# Configuration\n/);
  assert.ok(!cleaned.includes('Was this helpful?'));
  assert.ok(!cleaned.includes('schema.org'));
  assert.ok(!cleaned.includes('endpoint: "https://developers.cloudflare.com/.well-known/search'));
  assert.ok(cleaned.includes('| `getModel()` |'));
  assert.ok(cleaned.endsWith('\n') && !cleaned.endsWith('\n\n'));
});

test('cleanDocPage ignores headings inside code fences', { skip: noRaw }, () => {
  const input = raw('harnesses_think_index.md');
  const cleaned = cleanDocPage(input);
  assert.ok(cleaned);
  assert.ok(!cleaned.startsWith("# Set this to today's date"));
  assert.ok(cleaned.includes("# Set this to today's date"));
});

test('cleanDocPage handles synthetic edge cases', () => {
  assert.equal(cleanDocPage('---\ntitle: x\n---\nno heading here\n'), null);
  const fenced = ['```sh', '# not a title', '```', '# Real', 'body', '```', 'Was this helpful?', '```', 'tail', 'Was this helpful?', 'footer'].join('\n');
  assert.equal(cleanDocPage(fenced), '# Real\nbody\n```\nWas this helpful?\n```\ntail\n');
  assert.equal(cleanDocPage('# Title\r\nline\r\n\r\n'), '# Title\nline\n');
});

test('referenceFileName maps doc URLs to flat names', () => {
  const origin = 'https://developers.cloudflare.com/agents';
  assert.equal(referenceFileName(`${origin}/harnesses/think/index.md`), 'think.md');
  assert.equal(referenceFileName(`${origin}/harnesses/think/configuration/index.md`), 'think-configuration.md');
  assert.equal(referenceFileName(`${origin}/concepts/context/index.md`), 'concepts-context.md');
  assert.equal(referenceFileName(`${origin}/agent-class/agent-tools/index.md`), 'agent-class-agent-tools.md');
});

test('selectPages keeps Think pages and listed related pages only', () => {
  const origin = 'https://developers.cloudflare.com/agents';
  const llms = [
    `- [Think](${origin}/harnesses/think/index.md): harness`,
    `- [Hooks](${origin}/harnesses/think/lifecycle-hooks/index.md): hooks`,
    `- [Pi](${origin}/harnesses/pi/index.md): other harness`,
    `- [Context](${origin}/concepts/context/index.md): related`,
    `- [Hooks again](${origin}/harnesses/think/lifecycle-hooks/index.md)`,
  ].join('\n');
  assert.deepEqual(selectPages(llms, [`${origin}/concepts/context/index.md`]), [
    `${origin}/concepts/context/index.md`,
    `${origin}/harnesses/think/index.md`,
    `${origin}/harnesses/think/lifecycle-hooks/index.md`,
  ]);
});

test('extractApiRows and diffApiRows report added and removed table rows', () => {
  const before = ['# T', '| Name | Default |', '| --- | --- |', '| `maxSteps` | `10` |', '| `getScheduledTasksScope()` | `"root"` |', 'text | `x` |'].join('\n');
  const after = ['# T', '| Name | Default |', '| --- | --- |', '| `maxSteps` | `10` |', '  | `hookTimeout` | `5000` |'].join('\n');
  assert.deepEqual(extractApiRows(before), ['| `maxSteps` | `10` |', '| `getScheduledTasksScope()` | `"root"` |']);
  assert.deepEqual(diffApiRows(before, after), {
    added: ['| `hookTimeout` | `5000` |'],
    removed: ['| `getScheduledTasksScope()` | `"root"` |'],
  });
  assert.deepEqual(diffApiRows(after, after), { added: [], removed: [] });
});

test('listTopics and readTopic look up, prefix and bound reference pages', () => {
  const dir = mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'think-docs-'));
  try {
    writeFileSync(path.join(dir, 'think-lifecycle-hooks.md'), '# Hooks\n');
    writeFileSync(path.join(dir, 'memory.md'), '# Memory\n');
    writeFileSync(path.join(dir, 'long.md'), `${'line of text\n'.repeat(100)}`);
    writeFileSync(path.join(dir, 'notes.txt'), 'ignored');
    assert.deepEqual(listTopics(dir), ['long', 'memory', 'think-lifecycle-hooks']);
    assert.deepEqual(listTopics(path.join(dir, 'missing')), []);

    assert.equal(readTopic('memory', { dir }), '# Memory\n');
    assert.equal(readTopic('Memory.md', { dir }), '# Memory\n');
    assert.equal(readTopic('lifecycle-hooks', { dir }), '# Hooks\n');
    assert.equal(readTopic('nope', { dir }), null);
    assert.equal(readTopic('../memory', { dir }), null);
    assert.equal(readTopic('/etc/passwd', { dir }), null);
    assert.equal(readTopic('', { dir }), null);

    const cut = readTopic('long', { dir, maxChars: 50 });
    assert.ok(cut);
    const [kept, marker] = cut.split('\n\n[truncated: ');
    assert.ok(kept && kept.length <= 50 && kept.endsWith('text'));
    assert.match(marker ?? '', /^showing \d+ of 1300 characters of long\.md; read .*long\.md for the rest\]\n$/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('checkDocs compares the installed version with the snapshot', () => {
  const pinned = snapshot('0.25.2');
  const current = checkDocs('0.25.2', pinned);
  assert.equal(current.status, 'current');
  assert.equal(current.breaking, false);
  assert.match(current.message, /0\.24\.0/);

  assert.equal(checkDocs('^0.25.2', pinned).status, 'current');

  const patch = checkDocs('0.25.5', pinned);
  assert.deepEqual([patch.status, patch.breaking], ['installed-newer', false]);

  const minor = checkDocs('0.26.0', pinned);
  assert.deepEqual([minor.status, minor.breaking], ['installed-newer', true]);
  assert.match(minor.message, /0\.x minor change/);

  const major = checkDocs('1.0.0', pinned);
  assert.deepEqual([major.status, major.breaking], ['installed-newer', true]);
  assert.match(major.message, /major version change/);

  const older = checkDocs('0.24.0', pinned);
  assert.deepEqual([older.status, older.breaking], ['installed-older', true]);

  const missing = checkDocs(null, pinned);
  assert.deepEqual([missing.status, missing.breaking, missing.installedVersion], ['not-installed', false, null]);

  assert.equal(checkDocs('workspace:*', pinned).status, 'unparseable');
  assert.equal(checkDocs('0.25.2', snapshot('latest')).status, 'unparseable');
});

test('parseSnapshot rejects malformed snapshots', () => {
  assert.throws(() => parseSnapshot(null), /expected an object/);
  assert.throws(() => parseSnapshot({ ...snapshot('0.25.2'), sources: 'x' }), /sources must be an array/);
  assert.throws(() => parseSnapshot({ ...snapshot(''), sources: [] }), /thinkVersion/);
  assert.throws(() => parseSnapshot({ ...snapshot('0.25.2'), sources: [{ url: 'u', file: 'f' }] }), /sources\[0\]\.sha256/);
});

test('the bundled snapshot parses and matches the reference files', () => {
  const bundled = loadSnapshot();
  assert.equal(bundled.thinkVersion, '0.25.2');
  assert.equal(bundled.docsDescribe, '0.24.0');
  assert.equal(bundled.agentsVersion, '0.36.0');
  assert.ok(bundled.sources.length > 0);
  const topics = new Set(listTopics());
  for (const source of bundled.sources) {
    const name = source.file.replace(/\.md$/, '');
    assert.ok(topics.has(name), `${source.file} is missing`);
    const text = readFileSync(path.join(here, 'skills', 'cloudflare-think', 'references', source.file), 'utf8');
    assert.equal(sha256(text), source.sha256, `${source.file} hash`);
    assert.ok(text.startsWith(`<!-- source: ${source.url} -->`), `${source.file} source line`);
  }
  for (const handWritten of ['agent-base', 'api-inventory', 'memory', 'migration-0.16', 'testing']) assert.ok(topics.has(handWritten), handWritten);
});

test('nextSources keeps the previous entry of a page that failed to fetch or clean', () => {
  const previous = [
    { url: 'u/a', file: 'a.md', sha256: 'old-a' },
    { url: 'u/b', file: 'b.md', sha256: 'old-b' },
  ];
  const sources = nextSources([
    { url: 'u/c', file: 'c.md', rendered: 'C' },
    { url: 'u/b', file: 'b.md', rendered: null },
    { url: 'u/a', file: 'a.md', rendered: 'A' },
    { url: 'u/new', file: 'new.md', rendered: null },
  ], previous);
  assert.deepEqual(sources, [
    { url: 'u/a', file: 'a.md', sha256: sha256('A') },
    { url: 'u/b', file: 'b.md', sha256: 'old-b' },
    { url: 'u/c', file: 'c.md', sha256: sha256('C') },
  ]);
});
