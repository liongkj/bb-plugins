import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  checkDeclaredSchedule, minVersion, nodeProjectFs, parseJsonc, parseTomlSubset, runDoctor, satisfies, UNKNOWN_TZ,
  type DoctorReport, type ProjectFs,
} from './doctor.js';

const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const doctorOf = (name: string): Promise<DoctorReport> => runDoctor(nodeProjectFs(path.join(fixtures, name)));
const ids = (r: DoctorReport, severity?: string): string[] => r.findings.filter(f => !severity || f.severity === severity).map(f => f.id);
const find = (r: DoctorReport, id: string, text?: string) => r.findings.filter(f => f.id === id && (!text || f.message.includes(text)));

function memoryFs(files: Record<string, string>): ProjectFs {
  return {
    async readFile(rel) { return files[rel] ?? null; },
    async listFiles(dir, exts, limit) {
      return Object.keys(files).filter(f => f.startsWith(`${dir}/`) && exts.some(e => f.endsWith(e))).sort().slice(0, limit);
    },
  };
}

const goodServer = `import { Think } from "@cloudflare/think";
export class Bot extends Think<Env> {
  getModel() { return "@cf/deepseek-ai/deepseek-v4.1-flash-1017"; }
}`;
const goodWrangler = JSON.stringify({
  main: 'src/server.ts', compatibility_date: '2026-12-01', compatibility_flags: ['nodejs_compat'], ai: { binding: 'AI' },
  durable_objects: { bindings: [{ name: 'Bot', class_name: 'Bot' }] }, migrations: [{ tag: 'v1', new_sqlite_classes: ['Bot'] }],
  observability: { traces: { enabled: true } },
});
const pkgJson = (deps: Record<string, string>) => JSON.stringify({ name: 'x', dependencies: deps }, null, 2);
const baseDeps = { '@cloudflare/think': '^0.25.2', agents: '^0.36.0', ai: '^7.1.4', zod: '^4.6.7', '@cloudflare/computer': '^0.10.0' };

test('project-good has no errors or warnings', async () => {
  const r = await doctorOf('project-good');
  assert.equal(r.projectKind, 'think');
  assert.deepEqual(ids(r, 'error'), []);
  assert.deepEqual(ids(r, 'warn'), []);
  assert.equal(r.truncated, false);
  assert.equal(r.versions['@cloudflare/think']?.declared, '^0.25.2');
  assert.ok(ids(r).includes('wrangler.observability.traces'));
  assert.ok(ids(r).includes('source.decorators.toolchain'));
});

test('project-bad-framework flags removed framework layer, peers and deprecations', async () => {
  const r = await doctorOf('project-bad-framework');
  const errs = ids(r, 'error');
  for (const id of ['source.import.removed', 'source.import.unknown-subpath', 'package.think-cli-removed', 'deps.peer.mismatch', 'deps.peer.missing', 'source.decorators.vite-plugin']) {
    assert.ok(errs.includes(id), `missing ${id}: ${errs.join(',')}`);
  }
  const removed = find(r, 'source.import.removed').map(f => f.message);
  assert.equal(removed.length, 3);
  assert.ok(removed.some(m => m.includes('@cloudflare/think/vite')));
  assert.ok(removed.some(m => m.includes('virtual:think/entry')));
  assert.ok(removed.some(m => m.includes('tools/workspace')));
  assert.equal(find(r, 'source.import.removed', '@cloudflare/think/vite')[0]?.file, 'vite.config.ts');
  assert.equal(find(r, 'package.think-cli-removed').length, 2);
  assert.ok(find(r, 'deps.peer.mismatch', 'ai ')[0]?.message.includes('0.20.0 requires ai@^7'));
  assert.deepEqual(find(r, 'deps.peer.missing').map(f => f.message.split(' ')[0]).sort(), ['@cloudflare/think/react', '@cloudflare/think/react']);
  assert.ok(ids(r, 'warn').includes('think.version.unsupported'));
  assert.ok(ids(r, 'warn').includes('source.import.deprecated'));
  assert.ok(ids(r, 'info').includes('source.import.codemode-backed'));
  assert.ok(ids(r, 'info').includes('source.class.generated-name'));
  assert.equal(find(r, 'wrangler.ai.missing').length, 0, 'getAIBinding override suppresses the ai binding requirement');
});

test('project-bad-wrangler flags bindings, migrations, compat and memory', async () => {
  const r = await doctorOf('project-bad-wrangler');
  const errs = ids(r, 'error');
  for (const id of ['wrangler.compatibility-date.missing', 'wrangler.nodejs-compat.missing', 'wrangler.do.migration-missing', 'wrangler.do.non-sqlite-migration', 'wrangler.do.unknown-class', 'wrangler.ai.missing', 'source.model.invalid-id', 'source.decorators.experimental']) {
    assert.ok(errs.includes(id), `missing ${id}: ${errs.join(',')}`);
  }
  assert.match(find(r, 'wrangler.do.migration-missing')[0]?.message ?? '', /Unmigrated/);
  assert.match(find(r, 'wrangler.do.non-sqlite-migration')[0]?.message ?? '', /KvBacked/);
  assert.match(find(r, 'wrangler.do.unknown-class')[0]?.message ?? '', /Ghost/);
  assert.equal(find(r, 'wrangler.do.migration-missing', 'Renamed').length, 0, 'renamed_classes target counts as migrated');
  assert.equal(find(r, 'wrangler.ai.missing').length, 1);
  assert.deepEqual(find(r, 'wrangler.do.binding-missing').map(f => f.message.split(' ')[2]).sort(), ['BadModel', 'Orphan']);
  assert.ok(ids(r, 'warn').includes('wrangler.agent-memory.missing'));
  assert.equal(find(r, 'source.model.invalid-id')[0]?.line, 24);
});

test('project-bad-schedules mirrors the agents schedule parser', async () => {
  const r = await doctorOf('project-bad-schedules');
  const invalid = find(r, 'schedule.invalid').map(f => f.message);
  const has = (task: string, text: string) => assert.ok(invalid.some(m => m.includes(`"${task}"`) && m.includes(text)), `${task}: ${text}\n${invalid.join('\n')}`);
  has('pluralOne', 'Use singular unit');
  has('singularMany', 'Use plural unit');
  has('noTz', 'requires a timezone');
  has('badHour', 'Invalid schedule time "25:00"');
  has('badDay', 'Invalid schedule day "funday"');
  has('intervalTz', 'Interval schedules cannot specify a timezone');
  has('dayUnit', 'requires a timezone');
  has('badZone', 'Invalid timezone');
  has('mismatch', 'does not match task timezone');
  has('bad name', 'letters, numbers');
  for (const ok of ['okHourly', 'okWeekly', 'okTaskTz', 'daily', 'weekday']) assert.ok(!invalid.some(m => m.includes(`"${ok}"`)), ok);
  assert.ok(invalid.every(m => m.includes('continuing with degraded state')));
  assert.equal(find(r, 'schedule.not-string')[0]?.message.includes('"objectForm"'), true);
  assert.equal(find(r, 'schedule.prompt-handler').length, 1);
  assert.match(find(r, 'schedule.prompt-handler')[0]?.message ?? '', /"both"/);
  assert.match(find(r, 'schedule.dynamic')[0]?.message ?? '', /"computed"/);
  assert.equal(find(r, 'schedule.invalid', '"okHourly"').length, 0);
  assert.equal(r.findings.find(f => f.message.includes('"pluralOne"'))?.line, 13);
});

test('project-bad-toml parses the TOML subset and flags new_classes', async () => {
  const r = await doctorOf('project-bad-toml');
  assert.deepEqual(ids(r, 'error'), ['wrangler.do.non-sqlite-migration']);
  assert.equal(find(r, 'wrangler.observability.traces').length, 0);
});

test('installed packages override the pinned peer table and enable exact AI SDK checks', async () => {
  const fs = memoryFs({
    'package.json': pkgJson({ ...baseDeps, ai: '^7.0.0', '@ai-sdk/openai': '^3.0.0', 'workers-ai-provider': '^4.0.0' }),
    'wrangler.jsonc': goodWrangler,
    'src/server.ts': goodServer,
    'node_modules/@cloudflare/think/package.json': JSON.stringify({ version: '0.26.1', peerDependencies: { agents: '>=0.40.0 <1.0.0', ai: '^7.0.0', zod: '^4.0.0', '@cloudflare/computer': '^0.10.0' }, exports: { '.': {} } }),
    'node_modules/agents/package.json': JSON.stringify({ version: '0.36.0' }),
    'node_modules/ai/package.json': JSON.stringify({ version: '7.1.4', dependencies: { '@ai-sdk/provider': '4.0.40' } }),
    'node_modules/@ai-sdk/openai/package.json': JSON.stringify({ version: '3.0.50', dependencies: { '@ai-sdk/provider': '3.0.8' } }),
    'node_modules/workers-ai-provider/package.json': JSON.stringify({ version: '4.0.1', peerDependencies: { ai: '^7.0.0' }, dependencies: { '@ai-sdk/provider': '^4.0.0' } }),
  });
  const r = await runDoctor(fs);
  assert.equal(r.versions['@cloudflare/think']?.installed, '0.26.1');
  assert.ok(find(r, 'think.version.unsupported').length === 1);
  assert.match(find(r, 'deps.peer.mismatch')[0]?.message ?? '', /agents 0\.36\.0 \(installed\).*>=0\.40\.0/);
  const mm = find(r, 'deps.ai-sdk.major-mismatch');
  assert.equal(mm.length, 1);
  assert.equal(mm[0]?.severity, 'error');
  assert.match(mm[0]?.message ?? '', /@ai-sdk\/openai 3\.0\.50 implements @ai-sdk\/provider v3/);
});

test('without node_modules, AI SDK companions are checked against the ai@7 pinned majors', async () => {
  const r = await runDoctor(memoryFs({
    'package.json': pkgJson({ ...baseDeps, '@ai-sdk/openai': '^3.0.0', '@ai-sdk/react': '^4.0.0', '@ai-sdk/unknown': '^1.0.0' }),
    'wrangler.jsonc': goodWrangler,
    'src/server.ts': goodServer,
  }));
  const mm = find(r, 'deps.ai-sdk.major-mismatch');
  assert.deepEqual(mm.map(f => [f.severity, f.message.split(' ')[0]]), [['warn', '@ai-sdk/openai']]);
});

test('required peers missing are warnings; imported-but-missing optional peers are errors', async () => {
  const deps: Record<string, string> = { '@cloudflare/think': '^0.25.2', ai: '^7.1.4' };
  const r = await runDoctor(memoryFs({
    'package.json': pkgJson(deps),
    'wrangler.jsonc': goodWrangler,
    'src/server.ts': `${goodServer}\nimport telegramMessenger from "@cloudflare/think/messengers/telegram";`,
  }));
  const missing = find(r, 'deps.peer.missing');
  assert.deepEqual(missing.filter(f => f.severity === 'warn').map(f => f.message.split(' ')[0]).sort(), ['@cloudflare/computer', 'agents', 'zod']);
  assert.deepEqual(missing.filter(f => f.severity === 'error').map(f => f.message.split(' ')[0]), ['@cloudflare/think/messengers/telegram']);
});

test('ai binding with a different name and getModel gateway slug', async () => {
  const r = await runDoctor(memoryFs({
    'package.json': pkgJson(baseDeps),
    'wrangler.jsonc': goodWrangler.replace('"binding":"AI"', '"binding":"WORKERS_AI"'),
    'src/server.ts': goodServer.replace('@cf/deepseek-ai/deepseek-v4.1-flash-1017', 'openai/gpt-5.5'),
  }));
  assert.match(find(r, 'wrangler.ai.missing')[0]?.message ?? '', /named "WORKERS_AI"/);
});

test('class alias exports and sub-agent references', async () => {
  const r = await runDoctor(memoryFs({
    'package.json': pkgJson(baseDeps),
    'wrangler.jsonc': goodWrangler,
    'src/server.ts': `import { Think } from "@cloudflare/think";
class Inner extends Think<Env> {}
export { Inner as Bot };
export class Child extends Think<Env> {}
export class Parent extends Think<Env> {
  async go() { return this.subAgent(Child, "c1"); }
}`,
  }));
  assert.deepEqual(ids(r, 'error'), []);
  assert.equal(find(r, 'wrangler.do.binding-missing').length, 1);
  assert.match(find(r, 'wrangler.do.binding-missing')[0]?.message ?? '', /Parent/);
});

test('not-think projects return early', async () => {
  const r = await runDoctor(memoryFs({ 'package.json': pkgJson({ hono: '^4.0.0' }), 'src/index.ts': 'export default {};' }));
  assert.equal(r.projectKind, 'not-think');
  assert.deepEqual(ids(r), ['project.not-think']);
});

test('agents-only projects get wrangler checks but no Think peer checks', async () => {
  const r = await runDoctor(memoryFs({
    'package.json': pkgJson({ agents: '^0.36.0' }),
    'src/server.ts': 'import { Agent } from "agents";\nexport class Counter extends Agent<Env> {}',
  }));
  assert.equal(r.projectKind, 'agents');
  assert.deepEqual(ids(r, 'error'), ['wrangler.missing']);
});

test('findings and source listings are capped', async () => {
  const files: Record<string, string> = { 'package.json': pkgJson(baseDeps), 'wrangler.jsonc': goodWrangler };
  for (let i = 0; i < 30; i++) files[`src/a${String(i).padStart(2, '0')}.ts`] = `import { Think } from "@cloudflare/think";\nexport class A${i} extends Think<Env> {}`;
  const r = await runDoctor(memoryFs(files), { maxFindings: 5, maxSourceFiles: 10 });
  assert.equal(r.findings.length, 5);
  assert.equal(r.truncated, true);
});

test('schedule parser matches agents parseDeclaredScheduleUnchecked edge cases', () => {
  assert.deepEqual(checkDeclaredSchedule('every 1 hour'), { ok: true, kind: 'interval', normalized: 'every 1 hour' });
  assert.deepEqual(checkDeclaredSchedule('  Every   5   Minutes '), { ok: true, kind: 'interval', normalized: 'every 5 minutes' });
  assert.equal(checkDeclaredSchedule('every 0 minutes').ok, false);
  assert.equal(checkDeclaredSchedule('every 1 hour in UTC').ok, false);
  assert.equal(checkDeclaredSchedule('every day at 9:00', undefined, 'UTC').ok, false);
  assert.equal(checkDeclaredSchedule('every day at 23:59 in europe/london').ok, true);
  assert.equal(checkDeclaredSchedule('every day at 09:00', UNKNOWN_TZ).ok, true);
  assert.equal(checkDeclaredSchedule('every week on mon, mon at 09:00', 'UTC').ok, false);
  assert.deepEqual(checkDeclaredSchedule('every week on Mon, Fri at 09:00 in UTC'), { ok: true, kind: 'wall-clock', normalized: 'every week on mon,fri at 09:00' });
  assert.equal(checkDeclaredSchedule('every week on  at 09:00', 'UTC').ok, false);
});

test('semver subset, JSONC and TOML helpers', () => {
  assert.equal(satisfies('0.25.2', '^0.25.0'), true);
  assert.equal(satisfies('0.26.0', '^0.25.0'), false);
  assert.equal(satisfies('0.36.0', '>=0.35.2 <1.0.0'), true);
  assert.equal(satisfies('6.0.3', '^6 || ^7'), true);
  assert.equal(satisfies('7.0.0-beta.1', '^7.0.0'), false);
  assert.equal(satisfies('1.0.0', 'workspace:*'), null);
  assert.equal(minVersion('^0.25.2'), '0.25.2');
  assert.equal(minVersion('~4.1 || ^3.2.0'), '3.2.0');
  assert.deepEqual(parseJsonc('{ // c\n "a": "http://x", /* b */ "b": [1,2,], }'), { a: 'http://x', b: [1, 2] });
  assert.deepEqual(parseTomlSubset('a = "x # y" # z\n[[m]]\nt = "v1"\nn = [\n "A",\n]\n[[m]]\nr = [{ from = "A", to = "B" }]\n[o.traces]\nenabled = true'), {
    a: 'x # y', m: [{ t: 'v1', n: ['A'] }, { r: [{ from: 'A', to: 'B' }] }], o: { traces: { enabled: true } },
  });
  assert.throws(() => parseTomlSubset('a = """\nmulti\n"""'));
});

test('nodeProjectFs rejects traversal, absolute paths, symlink escapes and oversized files', async () => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'doctor-fs-'));
  const root = path.join(base, 'proj');
  try {
    await mkdir(path.join(root, 'src', 'node_modules'), { recursive: true });
    await writeFile(path.join(base, 'secret.txt'), 'secret');
    await writeFile(path.join(root, 'src', 'a.ts'), 'a');
    await writeFile(path.join(root, 'src', 'a.d.ts'), 'd');
    await writeFile(path.join(root, 'src', 'node_modules', 'b.ts'), 'b');
    await writeFile(path.join(root, 'big.json'), 'x'.repeat(2048));
    await symlink(path.join(base, 'secret.txt'), path.join(root, 'link.txt'));
    await symlink(base, path.join(root, 'src', 'outside'));
    const fs = nodeProjectFs(root, { maxFileBytes: 1024 });
    await assert.rejects(fs.readFile('../secret.txt'), /traversal/);
    await assert.rejects(fs.readFile('src/../../secret.txt'), /traversal/);
    await assert.rejects(fs.readFile(path.join(base, 'secret.txt')), /absolute/);
    await assert.rejects(fs.readFile('link.txt'), /escapes/);
    await assert.rejects(fs.readFile('big.json'), /limit/);
    await assert.rejects(fs.listFiles('..', ['.ts'], 10), /traversal/);
    assert.equal(await fs.readFile('missing.json'), null);
    assert.equal(await fs.readFile('src/a.ts'), 'a');
    assert.deepEqual(await fs.listFiles('src', ['.ts'], 10), ['src/a.ts']);
    assert.deepEqual(await fs.listFiles('nope', ['.ts'], 10), []);
    const r = await runDoctor(nodeProjectFs(root, { maxFileBytes: 1024 }));
    assert.equal(r.projectKind, 'not-think');
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

const sched = (tasks: string, extra = '') => `import { Think } from "@cloudflare/think";
export class Bot extends Think<Env> {
  getModel() { return "@cf/deepseek-ai/deepseek-v4.1-flash-1017"; }${extra}
  getScheduledTasks() {
    return {
${tasks}
    };
  }
}`;
const schedDoctor = (tasks: string, extra = '') => runDoctor(memoryFs({ 'package.json': pkgJson(baseDeps), 'wrangler.jsonc': goodWrangler, 'src/server.ts': sched(tasks, extra) }));

test('schedule checks ignore string contents and metadata/retry sub-objects', async () => {
  const r = await schedDoctor(`      digest: { schedule: "every 1 hour", prompt: "Write a short handler: summary of the day" },
      tagged: { schedule: "every 2 hours", handler: async () => {}, metadata: { schedule: "nightly-report" }, retry: { maxAttempts: 3 } },
      quoted: { schedule: "every 1 hour", prompt: \`schedule: every day at 09:00\` },`);
  assert.deepEqual(r.findings.filter(f => f.id.startsWith('schedule.')), []);
  const bad = await schedDoctor(`      broken: { schedule: "every 1 hour", prompt: "x", handler: async () => {} },`);
  assert.deepEqual(find(bad, 'schedule.prompt-handler').map(f => f.message.split('"')[1]), ['broken']);
});

test('an invalid getDefaultTimezone() is reported even when every task is an interval', async () => {
  const r = await schedDoctor(`      digest: { schedule: "every 1 hour", prompt: "Summarize." },`, `
  getDefaultTimezone() { return "Europe/Lndon"; }`);
  const f = find(r, 'schedule.invalid', 'Europe/Lndon');
  assert.equal(f.length, 1);
  assert.equal(f[0]?.line, 4);
});

test('empty-string task timezones follow the agents truthiness checks', () => {
  assert.equal(checkDeclaredSchedule('every 1 hour', '').ok, true);
  const wall = checkDeclaredSchedule('every day at 09:00', '', 'UTC');
  assert.equal(wall.ok, false);
  assert.match(wall.ok ? '' : wall.error, /requires a timezone/);
});

test('wrangler.json wins over wrangler.jsonc, matching Wrangler lookup order', async () => {
  const r = await runDoctor(memoryFs({
    'package.json': pkgJson(baseDeps),
    'wrangler.json': goodWrangler,
    'wrangler.jsonc': JSON.stringify({ name: 'x', main: 'src/server.ts', compatibility_date: '2026-12-01' }),
    'src/server.ts': goodServer,
  }));
  assert.deepEqual(ids(r, 'error'), []);
  assert.deepEqual(ids(r, 'warn'), ['wrangler.multiple']);
  assert.equal(find(r, 'wrangler.multiple')[0]?.file, 'wrangler.json');
});

test('transferred_classes count as creating the class', async () => {
  const wrangler = JSON.parse(goodWrangler) as Record<string, unknown>;
  wrangler.migrations = [{ tag: 'v1', transferred_classes: [{ from: 'Bot', from_script: 'old-worker', to: 'Bot' }] }];
  const r = await runDoctor(memoryFs({ 'package.json': pkgJson(baseDeps), 'wrangler.jsonc': JSON.stringify(wrangler), 'src/server.ts': goodServer }));
  assert.deepEqual(ids(r, 'error'), []);
});

test('getSubAgentByName(parent, Cls, name) counts as a sub-agent reference', async () => {
  const r = await runDoctor(memoryFs({
    'package.json': pkgJson(baseDeps),
    'wrangler.jsonc': goodWrangler,
    'src/server.ts': `${goodServer}
export class Helper extends Think<Env> {}
export async function go(self: Bot) { return getSubAgentByName(self, Helper, "h1"); }`,
  }));
  assert.equal(find(r, 'wrangler.do.binding-missing').length, 0);
});

test('a directory without package.json or Think code is info only', async () => {
  const r = await runDoctor(memoryFs({ 'README.md': 'x' }));
  assert.equal(r.projectKind, 'not-think');
  assert.deepEqual(ids(r, 'error'), []);
  assert.deepEqual(ids(r).sort(), ['package.missing', 'project.not-think']);
});

test('nodeProjectFs follows workspace node_modules links inside the allowed root', async () => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'doctor-mono-'));
  const project = path.join(base, 'apps', 'bot');
  const store = path.join(base, 'node_modules', '.pnpm', 'think', 'node_modules', '@cloudflare', 'think');
  try {
    await mkdir(store, { recursive: true });
    await mkdir(path.join(project, 'node_modules', '@cloudflare'), { recursive: true });
    await writeFile(path.join(store, 'package.json'), JSON.stringify({ name: '@cloudflare/think', version: '0.25.2' }));
    await symlink(path.relative(path.join(project, 'node_modules', '@cloudflare'), store), path.join(project, 'node_modules', '@cloudflare', 'think'));
    await writeFile(path.join(base, 'secret.txt'), 'secret');
    await symlink(path.join(base, 'secret.txt'), path.join(project, 'link.txt'));
    const scoped = nodeProjectFs(project, { boundary: base });
    assert.match((await scoped.readFile('node_modules/@cloudflare/think/package.json')) ?? '', /0\.25\.2/);
    await assert.rejects(scoped.readFile('link.txt'), /escapes/);
    await assert.rejects(nodeProjectFs(project).readFile('node_modules/@cloudflare/think/package.json'), /escapes/);
    await assert.rejects(nodeProjectFs(project, { boundary: project }).readFile('node_modules/@cloudflare/think/package.json'), /escapes/);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
