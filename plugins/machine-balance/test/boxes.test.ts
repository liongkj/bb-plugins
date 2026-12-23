import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";
import { createFakePluginHost, makeHostResponse } from "@get-bb/plugin-sdk/testing";
import { DAY_MS, isCleanupDay, keepReason, type BoxMeasure, type BoxReport } from "../lib/boxes.ts";
import { measureBox } from "../lib/measure-box.ts";
import plugin, { type BoxState } from "../server.ts";

const MIB = 1024 ** 2;
const measured = (overrides: Partial<BoxMeasure> = {}): BoxMeasure => ({
  sizeBytes: 500 * MIB,
  artifacts: [{ path: "node_modules", sizeBytes: 400 * MIB }],
  artifactBytes: 400 * MIB,
  touchedAt: null,
  changedFiles: 0,
  unsavedCommits: 0,
  disk: { freeBytes: 200 * 1024 * MIB, totalBytes: 500 * 1024 * MIB },
  ...overrides,
});

describe("measureBox", () => {
  let root: string | undefined;
  afterEach(() => root && rmSync(root, { recursive: true, force: true }));

  function repository() {
    root = mkdtempSync(join(tmpdir(), "machine-balance-"));
    const cwd = root;
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" });
    git("init", "-q", "-b", "main");
    writeFileSync(join(cwd, ".gitignore"), "node_modules\ncache\n");
    git("add", ".gitignore");
    git("commit", "-q", "-m", "first");
    for (const [folder, size] of [["node_modules", 3], ["packages/app/cache", 1]] as const) {
      mkdirSync(join(cwd, folder), { recursive: true });
      writeFileSync(join(cwd, folder, "data.bin"), Buffer.alloc(size * MIB, 1));
    }
    // Without a file of its own, git would report all of packages/ as ignored.
    writeFileSync(join(cwd, "packages/app/index.js"), "");
    return { cwd, git };
  }

  test("lists what git ignores, largest first, and calls the rest clean", async () => {
    const { cwd } = repository();
    const result = await measureBox(cwd);
    assert.deepEqual(result.artifacts.map(({ path }) => path), ["node_modules", "packages/app/cache"]);
    assert.ok(result.artifacts[0].sizeBytes >= 3 * MIB);
    assert.ok(result.sizeBytes >= result.artifactBytes);
    assert.equal(result.changedFiles, 1);
    assert.equal(result.unsavedCommits, 0);
    assert.ok(result.disk.freeBytes <= result.disk.totalBytes);
  });

  test("counts commits that no branch holds", async () => {
    const { cwd, git } = repository();
    git("checkout", "-q", "--detach");
    git("commit", "-q", "--allow-empty", "-m", "only here");
    assert.equal((await measureBox(cwd)).unsavedCommits, 1);
  });

  test("measuring does not count as use", async () => {
    const { cwd } = repository();
    const old = new Date(Date.now() - 30 * DAY_MS);
    for (const path of ["node_modules", "packages/app/cache", ".git/logs/HEAD"]) utimesSync(join(cwd, path), old, old);
    // A changed timestamp is what makes a plain `git status` rewrite the index.
    utimesSync(join(cwd, ".gitignore"), old, old);
    const index = statSync(join(cwd, ".git/index")).mtimeMs;
    await measureBox(cwd);
    assert.ok(Math.abs(((await measureBox(cwd)).touchedAt ?? 0) - old.getTime()) < 1_000);
    assert.equal(statSync(join(cwd, ".git/index")).mtimeMs, index);
  });
});

describe("cleanup rules", () => {
  const now = Date.UTC(2026, 11, 23);
  const box = (overrides: Partial<BoxReport> = {}): BoxReport => ({
    environmentId: "env_a", projectId: "proj_1", projectName: "app", hostId: "h", hostName: "fedora",
    lastUsedAt: now - 20 * DAY_MS, openThreads: 0, measure: measured(), ...overrides,
  });

  test("removes only a box that is unused, closed, readable and holds no work", () => {
    assert.equal(keepReason(box(), now, 14), null);
    assert.equal(keepReason(box({ lastUsedAt: now - 13 * DAY_MS }), now, 14), "used in the last 14 days");
    assert.equal(keepReason(box({ openThreads: 1 }), now, 14), "1 open thread");
    assert.equal(keepReason(box({ measure: null }), now, 14), "could not be checked");
    assert.equal(keepReason(box({ measure: measured({ changedFiles: 2 }) }), now, 14), "2 uncommitted files");
    assert.equal(keepReason(box({ measure: measured({ unsavedCommits: 1 }) }), now, 14), "1 commit on no branch");
  });

  test("each schedule runs on its own days", () => {
    // 1 to 30 June 2026; the 1st is a Monday.
    const days = Array.from({ length: 30 }, (_, n) => new Date(2026, 5, n + 1, 3));
    const count = (schedule: Parameters<typeof isCleanupDay>[0]) =>
      days.filter((day) => isCleanupDay(schedule, day)).map((day) => day.getDate());
    assert.deepEqual(count("off"), []);
    assert.equal(count("daily").length, 30);
    assert.deepEqual(count("weekly"), [1, 8, 15, 22, 29]);
    assert.deepEqual(count("monthly"), [1]);
  });
});

describe("build box scan and cleanup", () => {
  let dispose: (() => Promise<void>) | undefined;
  afterEach(() => dispose?.());

  type Environment = { id: string; name?: string; ageDays: number; threads?: { archived: boolean; ageDays: number }[]; measure?: BoxMeasure | null };
  async function start(environments: Environment[], settings: Record<string, string | number> = {}) {
    const now = Date.now();
    let present = environments;
    const deleted: string[] = [];
    const { bb, harness } = createFakePluginHost({
      pluginId: "machine-balance",
      settings,
      sdk: {
        hosts: { list: async () => [makeHostResponse({ id: "host_1", name: "fedora", status: "connected" })] },
        projects: { list: async () => [{ id: "proj_1", name: "app" }] as never },
        environments: {
          list: async ({ offset = 0, limit = 200 } = {}) =>
            present.slice(offset, offset + limit).map(({ id, name = "build-box", ageDays }) => ({
              id, name, projectId: "proj_1", hostId: "host_1", path: `/boxes/${id}`,
              isWorktree: true, status: "ready", createdAt: now - ageDays * DAY_MS,
            })) as never,
          delete: async ({ environmentId }) => {
            if (environmentId === "env_refused") throw new Error("threads are live");
            deleted.push(environmentId);
            present = present.filter(({ id }) => id !== environmentId);
            return { ok: true };
          },
        },
        threads: {
          list: async (args = {}) =>
            (environments.find(({ id }) => id === args.environmentId)?.threads ?? [])
              .filter(({ archived }) => archived === args.archived)
              .map(({ ageDays }) => ({ status: "idle", updatedAt: now - ageDays * DAY_MS })) as never,
        },
      },
      experimental_callHostRpc: async ({ input }) => {
        const id = (input as { path: string }).path.replace("/boxes/", "");
        const measure = environments.find((entry) => entry.id === id)?.measure;
        if (measure === null) throw new Error("offline");
        return measure ?? measured();
      },
    });
    dispose = () => harness.lifecycle.dispose();
    await plugin(bb);
    const state = async () => (await harness.behavior.callRpc("buildBoxes", null)) as BoxState;
    return { harness, deleted, state };
  }

  test("the scan shows sizes and takes last use from an archived thread", async () => {
    const { harness, state } = await start([
      { id: "env_a", ageDays: 40, threads: [{ archived: true, ageDays: 3 }] },
      { id: "env_other", name: "feature", ageDays: 40 },
    ]);
    await harness.behavior.runSchedule("build-box-scan");
    const { scan } = await state();
    assert.deepEqual(scan?.boxes.map(({ environmentId }) => environmentId), ["env_a"]);
    const [box] = scan.boxes;
    assert.equal(Math.round((Date.now() - box.lastUsedAt) / DAY_MS), 3);
    assert.equal(box.openThreads, 0);
    assert.equal(box.measure?.artifacts[0].path, "node_modules");
  });

  test("boxes beyond the first page of environments are found", async () => {
    const others = Array.from({ length: 200 }, (_, n) => ({ id: `env_${n}`, name: "feature", ageDays: 1 }));
    const { harness, state } = await start([...others, { id: "env_last", ageDays: 1 }]);
    await harness.behavior.runSchedule("build-box-scan");
    assert.deepEqual((await state()).scan?.boxes.map(({ environmentId }) => environmentId), ["env_last"]);
  });

  test("the nightly run removes unused boxes only, and reports a refusal", async () => {
    const { harness, deleted, state } = await start(
      [
        { id: "env_old", ageDays: 40 },
        { id: "env_new", ageDays: 2 },
        { id: "env_open", ageDays: 40, threads: [{ archived: false, ageDays: 30 }] },
        { id: "env_offline", ageDays: 40, measure: null },
        { id: "env_dirty", ageDays: 40, measure: measured({ changedFiles: 1 }) },
        { id: "env_refused", ageDays: 40 },
        { id: "env_feature", name: "feature", ageDays: 40 },
      ],
      { buildBoxCleanup: "daily" },
    );
    await harness.behavior.runSchedule("build-box-cleanup");
    assert.deepEqual(deleted, ["env_old"]);
    const { lastCleanup, scan } = await state();
    assert.deepEqual(lastCleanup?.removed.map(({ environmentId }) => environmentId), ["env_old"]);
    assert.deepEqual(lastCleanup.failed.map(({ message }) => message), ["threads are live"]);
    assert.equal(scan?.boxes.some(({ environmentId }) => environmentId === "env_old"), false);
  });

  test("nothing is removed while the schedule is off, which is the default", async () => {
    const { harness, deleted } = await start([{ id: "env_old", ageDays: 400 }]);
    await harness.behavior.runSchedule("build-box-cleanup");
    assert.deepEqual(deleted, []);
  });

  test("`clean` only previews without --yes", async () => {
    const { harness, deleted } = await start([{ id: "env_old", ageDays: 5 }]);
    const preview = await harness.behavior.runCli(["clean", "--unused-days", "4"]);
    assert.match(preview.stdout ?? "", /1 of 1 would be removed/);
    assert.deepEqual(deleted, []);
    const run = await harness.behavior.runCli(["clean", "--unused-days", "4", "--yes"]);
    assert.equal(run.exitCode, 0, run.stderr);
    assert.deepEqual(deleted, ["env_old"]);
  });
});
