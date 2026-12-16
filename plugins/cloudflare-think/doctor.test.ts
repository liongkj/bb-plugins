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
  assert.deepEqual(ids(r), [], 'a cf project with traces, cf scripts and .cloudflare/types in tsconfig is clean');
});

test('project-wrangler-legacy stays on the legacy rule ids and is offered cf migrate', async () => {
  const r = await doctorOf('project-wrangler-legacy');
  assert.deepEqual(ids(r, 'error'), []);
  assert.deepEqual(ids(r, 'warn'), []);
  assert.ok(ids(r).includes('wrangler.observability.traces'));
  assert.ok(ids(r).includes('source.decorators.toolchain'));
  assert.equal(r.findings.filter(f => f.id.startsWith('cf.')).length, 0);
  const migrate = find(r, 'wrangler.migrate-to-cf');
  assert.equal(migrate.length, 1);
  assert.equal(migrate[0]?.severity, 'info');
  assert.match(migrate[0]?.fix ?? '', /cf migrate --dry-run.*cf migrate/);
});

test('project-cf-bad mirrors every Wrangler rule in cloudflare.config.ts syntax', async () => {
  const r = await doctorOf('project-cf-bad');
  const errs = ids(r, 'error');
  for (const id of ['cf.compatibility-date.missing', 'cf.nodejs-compat.missing', 'cf.do.export-missing', 'cf.do.legacy-kv-storage', 'cf.do.unknown-class', 'cf.ai.missing', 'cf.package.type-module', 'source.model.invalid-id']) {
    assert.ok(errs.includes(id), `missing ${id}: ${errs.join(',')}`);
  }
  assert.equal(r.findings.filter(f => f.id.startsWith('wrangler.')).length, 0, 'wrangler.jsonc is ignored when cloudflare.config.ts exists');
  assert.equal(find(r, 'cf.wrangler-ignored').length, 1);
  assert.equal(find(r, 'cf.wrangler-ignored')[0]?.severity, 'warn');
  assert.deepEqual(find(r, 'cf.do.export-missing').map(f => f.message.split(' ')[2]).sort(), ['Retired', 'Unmigrated']);
  assert.equal(find(r, 'cf.do.export-missing', 'Unmigrated')[0]?.line, 17, 'anchored on the exports key, not the import line');
  assert.match(find(r, 'cf.do.export-missing', 'Retired')[0]?.message ?? '', /state "deleted"/);
  assert.match(find(r, 'cf.do.legacy-kv-storage')[0]?.message ?? '', /KvBacked/);
  assert.deepEqual(find(r, 'cf.do.unknown-class').map(f => f.message.match(/class (\w+)/)?.[1]).sort(), ['Ghost', 'Phantom']);
  assert.equal(find(r, 'cf.do.unknown-class', 'Elsewhere').length, 0, 'bindings to another Worker are not checked against local exports');
  assert.equal(find(r, 'cf.do.export-missing', 'Renamed').length, 0);
  assert.deepEqual(find(r, 'cf.do.binding-missing').map(f => f.message.split(' ')[2]).sort(), ['BadModel', 'Orphan']);
  assert.match(find(r, 'cf.do.binding-missing')[0]?.fix ?? '', /bindings\.durableObject\(\{ worker: "bad-cf"/);
  assert.match(find(r, 'cf.ai.missing')[0]?.fix ?? '', /bindings\.ai\(\)/);
  assert.match(find(r, 'cf.agent-memory.missing')[0]?.fix ?? '', /bindings\.agentMemory/);
  assert.equal(find(r, 'cf.package.cf-missing').length, 1);
  assert.deepEqual(find(r, 'cf.package.wrangler-script').map(f => f.fix), ['Use `cf dev`.', 'Use `cf workers versions create`.']);
  assert.equal(find(r, 'cf.observability.traces').length, 1);
  assert.equal(find(r, 'cf.types.tsconfig').length, 1);
  for (const f of r.findings) assert.doesNotMatch(`${f.message} ${f.fix ?? ''}`, /Create wrangler|"compatibility_date"|durable_objects\.bindings/, f.id);
});

test('a computed cloudflare.config.ts yields info, not false errors', async () => {
  const r = await doctorOf('project-cf-dynamic');
  assert.deepEqual(ids(r, 'error'), []);
  assert.match(find(r, 'cf.config.dynamic')[0]?.message ?? '', /name, env/);
  assert.equal(find(r, 'cf.do.binding-missing').length, 0);
  assert.equal(find(r, 'cf.ai.missing').length, 0);
});

test('project-cf-deprecated flags deprecated and removed APIs with their replacements', async () => {
  const r = await doctorOf('project-cf-deprecated');
  assert.deepEqual(ids(r, 'error'), []);
  const dep = find(r, 'source.api.deprecated');
  assert.ok(dep.every(f => f.severity === 'warn' && f.fix));
  const has = (text: string, fix: RegExp) => {
    const f = dep.find(d => d.message.includes(text));
    assert.ok(f, `${text}\n${dep.map(d => d.message).join('\n')}`);
    assert.match(f.fix ?? '', fix);
  };
  has('subAgent()', /dynamicAgents\.get/);
  has('getSchedules()', /listSchedules/);
  has('getSchedule(id)', /getScheduleById/);
  has('toUIMessageStreamResponse', /createUIMessageStreamResponse/);
  has('experimental_telemetry', /telemetry/);
  has('onStepFinish', /onStepEnd/);
  has('stableTimeoutMs', /Remove/);
  has('maxOomRetries', /maxInterruptedAttempts/);
  has('unstable_callable', /@callable/);
  has('AgentNamespace', /DurableObjectNamespace/);
  has('stepCountIs', /isStepCount/);
  has('TurnConfig.system', /instructions/);
  has('afterToolCall', /durationMs -> toolExecutionMs; success -> toolOutput\.type/);
  has('onStateUpdate', /onStateChanged/);
  assert.equal(find(r, 'source.api.removed', 'getScheduledTasksScope').length, 1);
  const imports = find(r, 'source.import.deprecated');
  assert.ok(imports.some(f => f.message.includes('agents/browser/ai') && /browserTool/.test(f.fix ?? '')));
  assert.ok(imports.some(f => f.message.includes('container-legacy') && /ContainerBackend/.test(f.fix ?? '')));
  assert.equal(find(r, 'cf.do.binding-missing').length, 0, 'Child is reached as a sub-agent');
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
  assert.ok(find(r, 'source.import.deprecated', '@cloudflare/think/tools/browser').length === 1);
  assert.ok(find(r, 'package.think-cli-removed').every(f => /`wrangler (dev|types)`.*cf migrate/.test(f.fix ?? '')), 'legacy projects keep wrangler commands');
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
  assert.deepEqual(ids(r, 'error'), ['cf.config.missing']);
  assert.match(find(r, 'cf.config.missing')[0]?.fix ?? '', /cf init \.[\s\S]*cloudflare\.config\.ts/);
  assert.doesNotMatch(find(r, 'cf.config.missing')[0]?.fix ?? '', /wrangler/i);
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

const cfConfig = (worker: string, head = 'import { bindings, defineConfig, exports } from "cf/config";') => `${head}
export default defineConfig({ worker: ${worker} });`;
const goodWorker = `{
  name: "bot", entrypoint: "src/server.ts", compatibilityDate: "2026-12-01", compatibilityFlags: ["nodejs_compat"],
  observability: { traces: { enabled: true } },
  env: { Bot: bindings.durableObject({ worker: "bot", exportName: "Bot" }), AI: bindings.ai() },
  exports: { Bot: exports.durableObject({ storage: "sqlite" }) },
}`;
const cfPkg = (extra: Record<string, unknown> = {}) => JSON.stringify({ name: 'x', type: 'module', dependencies: baseDeps, devDependencies: { cf: '^1.1.0' }, ...extra });
const cfDoctor = (files: Record<string, string>) => runDoctor(memoryFs({
  'package.json': cfPkg(), 'cloudflare.config.ts': cfConfig(goodWorker), 'src/server.ts': goodServer,
  'tsconfig.json': JSON.stringify({ extends: 'agents/tsconfig', include: ['src', '.cloudflare/types'] }), ...files,
}));

test('a minimal cf project is clean and cf.* rules pass', async () => {
  const r = await cfDoctor({});
  assert.deepEqual(r.findings.map(f => f.id), []);
});

test('cf: worker name, entrypoint and observability are required or suggested', async () => {
  const r = await cfDoctor({ 'cloudflare.config.ts': cfConfig(goodWorker.replace('name: "bot", entrypoint: "src/server.ts", ', '').replace('observability: { traces: { enabled: true } },', '')) });
  assert.ok(ids(r, 'error').includes('cf.worker-name.missing'));
  assert.ok(ids(r, 'error').includes('cf.entrypoint.missing'));
  assert.equal(find(r, 'cf.observability.traces').length, 1);
  assert.match(find(r, 'cf.observability.traces')[0]?.fix ?? '', /traces: \{ enabled: true \}/);
  const off = await cfDoctor({ 'cloudflare.config.ts': cfConfig(goodWorker.replace('enabled: true', 'enabled: false')) });
  assert.match(find(off, 'cf.observability.traces')[0]?.message ?? '', /false/);
});

test('cf: an unreadable config is info only; aliases, defineWorker and an omitted worker field are understood', async () => {
  const unparsed = await cfDoctor({ 'cloudflare.config.ts': 'import config from "./shared";\nexport default config;' });
  assert.deepEqual(ids(unparsed, 'error'), []);
  assert.equal(find(unparsed, 'cf.config.unparsed')[0]?.severity, 'info');
  assert.equal(find(unparsed, 'cf.ai.missing').length, 0);
  const aliased = await cfDoctor({
    'cloudflare.config.ts': `import { bindings as b, defineConfig, defineWorker, exports as x } from "cf/config";
export default defineConfig({ worker: defineWorker({
  name: "bot", entrypoint: "src/server.ts", compatibilityDate: "2026-12-01", compatibilityFlags: ["nodejs_compat"],
  observability: { traces: { enabled: true } },
  env: { Bot: b.durableObject({ worker: "bot", exportName: "Bot" }), AI: b.ai() },
  exports: { Bot: x.durableObject({ storage: "sqlite" }) },
}) });`,
  });
  assert.deepEqual(aliased.findings.map(f => f.id), []);
  const noWorker = await cfDoctor({ 'cloudflare.config.ts': cfConfig(goodWorker.replace('{ worker: "bot", exportName: "Bot" }', '{ exportName: "Bot" }')) });
  assert.deepEqual(noWorker.findings.map(f => f.id), ['cf.do.binding-worker-missing']);
});

test('cf: template literals with ${} are dynamic; plain-object exports are read by type', async () => {
  const templated = await cfDoctor({ 'cloudflare.config.ts': cfConfig(goodWorker.replace('name: "bot"', 'name: `bot-${process.env.STAGE}`')) });
  assert.deepEqual(ids(templated, 'error'), []);
  assert.match(find(templated, 'cf.config.dynamic')[0]?.message ?? '', /name/);
  const plain = await cfDoctor({ 'cloudflare.config.ts': cfConfig(goodWorker.replace('Bot: exports.durableObject({ storage: "sqlite" })', 'Bot: { type: "durable-object", storage: "sqlite" }, Flow: { type: "workflow" }')) });
  assert.deepEqual(plain.findings.map(f => f.id), []);
  const plainKv = await cfDoctor({ 'cloudflare.config.ts': cfConfig(goodWorker.replace('exports.durableObject({ storage: "sqlite" })', '{ type: "durable-object", storage: "legacy-kv" }')) });
  assert.deepEqual(plainKv.findings.map(f => f.id), ['cf.do.legacy-kv-storage']);
  const plainGone = await cfDoctor({ 'cloudflare.config.ts': cfConfig(goodWorker.replace('exports.durableObject({ storage: "sqlite" })', '{ type: "durable-object", state: "deleted" }')) });
  assert.deepEqual(plainGone.findings.map(f => f.id), ['cf.do.export-missing']);
});

test('cf: sub-agents reached through this.dynamicAgents need no env binding; getSubAgentByName is not deprecated', async () => {
  const r = await cfDoctor({
    'src/server.ts': `${goodServer}
export class Helper extends Think<Env> {}
export class Viaget extends Think<Env> {}
export async function go(self: Bot) { return getSubAgentByName(self, Helper, "h1"); }
export class Parent2 extends Bot { async run() { return this.dynamicAgents.get(Viaget, "v1"); } }`,
    'cloudflare.config.ts': cfConfig(goodWorker.replace('AI: bindings.ai()', 'AI: bindings.ai(), Parent2: bindings.durableObject({ worker: "bot", exportName: "Parent2" })').replace('Bot: exports', 'Parent2: exports.durableObject({ storage: "sqlite" }), Bot: exports')),
  });
  assert.equal(find(r, 'cf.do.binding-missing').length, 0);
  assert.equal(find(r, 'source.api.deprecated').length, 0);
});

test('cf.package rules: cf dependency, "type": "module", wrangler scripts and tsconfig types', async () => {
  const r = await cfDoctor({
    'package.json': JSON.stringify({ name: 'x', dependencies: baseDeps, scripts: { types: 'wrangler types', logs: 'wrangler tail', ok: 'cf dev' } }),
    'tsconfig.json': JSON.stringify({ include: ['src'] }),
  });
  assert.equal(find(r, 'cf.package.cf-missing').length, 1);
  assert.equal(find(r, 'cf.package.type-module')[0]?.severity, 'warn');
  assert.deepEqual(find(r, 'cf.package.wrangler-script').map(f => f.fix), ['Use `cf workers types`.', 'Use `cf observability tail --worker <name>`.']);
  assert.equal(find(r, 'cf.types.tsconfig').length, 1);
});

test('cf wins over wrangler: wrangler.* is ignored with a warning and think CLI fixes name cf commands', async () => {
  const r = await cfDoctor({ 'wrangler.jsonc': '{ "name": "old" }', 'package.json': cfPkg({ scripts: { dev: 'think dev', init: 'think init' } }) });
  assert.deepEqual(ids(r, 'warn'), ['cf.wrangler-ignored']);
  assert.equal(r.findings.filter(f => f.id.startsWith('wrangler.')).length, 0);
  assert.deepEqual(find(r, 'package.think-cli-removed').map(f => (f.fix ?? '').match(/`(cf [a-z ]+)/)?.[1]), ['cf dev', 'cf init ']);
});

test('deprecated-API rules do not fire on current APIs, strings or other libraries', async () => {
  const r = await cfDoctor({
    'src/server.ts': `${goodServer.replace('}\n}', '}\n  async x() { return [this.listSchedules(), this.getScheduleById("a"), "this.getSchedules()", this.dynamicAgents.list(Bot)]; }\n  afterToolCall({ toolName, toolOutput, toolExecutionMs }: never) { return [toolName, toolOutput, toolExecutionMs]; }\n  beforeTurn() { return { instructions: "x", telemetry: {} }; }\n}')}
const other = { toUIMessageStreamResponse() {} };
other.toUIMessageStreamResponse();
const ui = useAgent({ onStateUpdate: () => {} });`,
  });
  assert.deepEqual(find(r, 'source.api.deprecated').map(f => f.message), []);
  assert.equal(find(r, 'source.api.removed').length, 0);
});

test('afterToolCall destructuring of deprecated fields and ai-only helpers are flagged', async () => {
  const r = await cfDoctor({
    'src/server.ts': `import { generateObject } from "ai";
${goodServer.replace('}\n}', '}\n  afterToolCall({ output, error }: never) { return [output, error, generateObject]; }\n}')}`,
  });
  assert.match(find(r, 'source.api.deprecated', 'afterToolCall')[0]?.fix ?? '', /output -> toolOutput\.output; error -> toolOutput\.error/);
  assert.match(find(r, 'source.api.deprecated', 'generateObject')[0]?.fix ?? '', /generateText with output/);
});
