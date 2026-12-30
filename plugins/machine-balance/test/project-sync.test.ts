import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import { createFakePluginHost, makeHostResponse } from "@get-bb/plugin-sdk/testing";
import { canCloneRemote } from "../lib/project-sync.ts";
import { canPrepareCheckout } from "../lib/auto-pick.ts";
import type { RankResult, HostResources } from "../lib/balance.ts";
import plugin from "../server.ts";

const GIB = 1024 ** 3;
const REMOTE = "https://github.com/example/project.git";
function resources(cores: number, overrides: Partial<HostResources> = {}): HostResources {
  return {
    sampledAt: Date.now(), cpuUtilization: 0.1, cpuCount: cores,
    availableMemoryBytes: 16 * GIB, totalMemoryBytes: 32 * GIB,
    memoryPressure: "normal", swapUsedBytes: 0, swapTotalBytes: 0,
    freeDiskBytes: 100 * GIB, ...overrides,
  };
}
type Prepared = { result: RankResult; sync: { hostId: string; name: string; status: "synced" | "failed" } | null };

describe("auto-sync admission", () => {
  test("accepts normal remote Git URLs, rejects local, URL credentials and other transports", () => {
    for (const url of [REMOTE, "git@github.com:example/project.git", "ssh://git@example.com/project.git"]) assert.equal(canCloneRemote(url), true, url);
    for (const url of [null, "", "/tmp/local", "file:///tmp/repo", "ext::anything", "https://secret@host/repo", "https://host/repo?token=x", "ssh://user:secret@host/repo", "git@host:repo\nfoo"]) assert.equal(canCloneRemote(url), false, String(url));
  });

  test("only the built-in checkout and managed worktree can automatically prepare a source", () => {
    assert.equal(canPrepareCheckout(undefined), true);
    assert.equal(canPrepareCheckout({ type: "provider", environmentProviderId: "project-checkout", machine: { type: "existing", hostId: "host" } }), true);
    assert.equal(canPrepareCheckout({ type: "provider", environmentProviderId: "git-worktree", machine: { type: "existing", hostId: "host" } }), true);
    assert.equal(canPrepareCheckout({ type: "host", hostId: "host", workspace: { type: "managed-worktree" } }), true);
    assert.equal(canPrepareCheckout({ type: "provider", environmentProviderId: "custom", machine: { type: "existing", hostId: "host" } }), false);
    assert.equal(canPrepareCheckout({ type: "host", hostId: "host", workspace: { type: "unmanaged", path: "/existing/user/folder" } }), false);
    assert.equal(canPrepareCheckout({ type: "reuse" }), false);
    assert.equal(canPrepareCheckout({ type: "provider", environmentProviderId: "project-checkout", machine: { type: "new" } }), false);
  });
});

describe("machine balance managed source preparation", () => {
  let dispose: (() => Promise<void>) | undefined;
  afterEach(() => dispose?.());
  async function start(options: {
    enabled?: boolean;
    remote?: string | null;
    personal?: boolean;
    existingHosts?: string[];
    fast?: Partial<HostResources>;
    fastOffline?: boolean;
    fail?: boolean;
    block?: Promise<void>;
    onCloneStart?: () => void;
    warmBox?: boolean;
    prefer?: "manual-only" | "less-often" | "prefer";
  } = {}) {
    const sources = new Set(options.existingHosts ?? ["slow"]);
    const writes: Array<{ projectId: string; hostId: string; type: string; remoteUrl?: string; targetPath?: string }> = [];
    let mutatedFast = options.fast;
    const { bb, harness } = createFakePluginHost({
      pluginId: "machine-balance",
      settings: { autoSyncMissingProject: options.enabled ?? false },
      sdk: {
        hosts: { list: async () => [
          makeHostResponse({ id: "slow", name: "slow", status: "connected" }),
          makeHostResponse({ id: "fast", name: "fast", status: options.fastOffline ? "disconnected" : "connected" }),
          makeHostResponse({ id: "other", name: "other", status: "connected" }),
        ] },
        projects: {
          get: async () => ({ kind: options.personal ? "personal" : "standard", gitRemoteUrl: options.remote === undefined ? REMOTE : options.remote, sources: [...sources].map((hostId) => ({ hostId })) }) as never,
          sources: { add: async (args) => {
            writes.push(args);
            options.onCloneStart?.();
            if (options.block) await options.block;
            if (options.fail) throw new Error("private clone error");
            sources.add(args.hostId);
            return { hostId: args.hostId } as never;
          } },
        },
        system: { config: async () => ({ primaryHostId: "server" }) as never },
        environments: { list: async () => options.warmBox
          ? [{ id: "env_warm", projectId: "proj_1", hostId: "slow", name: "build-box", isWorktree: true, status: "ready" }] as never
          : [] },
        threads: { list: async () => [] },
      },
      experimental_callHostRpc: async ({ hostId }) => resources(hostId === "fast" ? 24 : hostId === "other" ? 12 : 8, hostId === "fast" ? mutatedFast : {}),
    });
    dispose = () => harness.lifecycle.dispose();
    await plugin(bb);
    if (options.prefer) await harness.behavior.callRpc("setPreference", { hostId: "fast", preference: options.prefer });
    const prepare = () => harness.behavior.callRpc("preparePlacement", { projectId: "proj_1" }) as Promise<Prepared>;
    const read = () => harness.behavior.callRpc("evaluate", { projectId: "proj_1" }) as Promise<RankResult>;
    return { harness, prepare, read, writes, sources, setFast: (next: Partial<HostResources>) => { mutatedFast = next; } };
  }

  test("off by default: missing machines stay excluded", async () => {
    const { prepare, writes } = await start();
    assert.equal((await prepare()).result.chosenHostId, "slow");
    assert.deepEqual(writes, []);
  });

  test("status is read-only with auto-sync enabled; prepare clones only the best missing host, using canonical source", async () => {
    const { read, prepare, writes, sources } = await start({ enabled: true });
    assert.equal((await read()).chosenHostId, "slow");
    assert.equal(writes.length, 0);
    const result = await prepare();
    assert.equal(result.result.chosenHostId, "fast");
    assert.deepEqual(result.sync, { hostId: "fast", name: "fast", status: "synced" });
    assert.deepEqual(writes, [{ projectId: "proj_1", hostId: "fast", type: "clone" }]);
    assert.deepEqual([...sources], ["slow", "fast"]);
    assert.equal((await prepare()).sync, null);
    assert.equal(writes.length, 1);
  });

  test("never clones when best source already exists", async () => {
    const { prepare, writes } = await start({ enabled: true, existingHosts: ["fast"] });
    assert.equal((await prepare()).result.chosenHostId, "fast");
    assert.equal(writes.length, 0);
  });

  test("never clones a project without a safe Git remote or personal project", async () => {
    for (const remote of [null, "file:///tmp/repo"]) {
      const ctx = await start({ enabled: true, remote });
      assert.equal((await ctx.prepare()).result.chosenHostId, "slow");
      assert.equal(ctx.writes.length, 0);
      await dispose?.();
    }
    const ctx = await start({ enabled: true, personal: true });
    assert.equal((await ctx.prepare()).result.chosenHostId, "fast");
    assert.equal(ctx.writes.length, 0);
  });

  test("manual-only, offline and inadequate disk never get a checkout", async () => {
    for (const opts of [
      { prefer: "manual-only" as const }, { fastOffline: true },
      { fast: { freeDiskBytes: 1 } }, { fast: { freeDiskBytes: null } },
      { fast: { memoryPressure: "critical" as const } },
      { fast: { cpuUtilization: 0.99 } },
    ]) {
      const ctx = await start({ enabled: true, ...opts });
      assert.equal((await ctx.prepare()).result.chosenHostId, "other");
      assert.deepEqual(ctx.writes, [{ projectId: "proj_1", hostId: "other", type: "clone" }]);
      await dispose?.();
    }
  });

  test("failed clone falls back to the existing source, and cools down before retrying the failed machine", async () => {
    const { prepare, writes } = await start({ enabled: true, fail: true });
    const first = await prepare();
    assert.equal(first.result.chosenHostId, "slow");
    assert.equal(first.sync?.status, "failed");
    assert.equal(writes.length, 1);
    const second = await prepare();
    assert.equal(second.result.chosenHostId, "slow");
    assert.equal(writes.filter(w => w.hostId === "fast").length, 1);
  });

  test("concurrent placement requests coalesce and recheck resource admission after cloning", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let onCloneStart!: () => void;
    const started = new Promise<void>((resolve) => { onCloneStart = resolve; });
    const { prepare, writes, setFast } = await start({ enabled: true, block: gate, onCloneStart });
    const first = prepare();
    const second = prepare();
    await started;
    assert.equal(writes.length, 1);
    setFast({ memoryPressure: "critical" });
    release();
    const [a, b] = await Promise.all([first, second]);
    assert.deepEqual(a, b);
    assert.equal(a.result.chosenHostId, "slow");
    assert.equal(writes.length, 1);
  });

  test("plan --prepare preserves the warm-box advantage instead of cloning unnecessarily", async () => {
    const { harness, writes } = await start({ enabled: true, warmBox: true, fast: { cpuUtilization: 0.5 } });
    const r = await harness.behavior.runCli(["plan", "--project", "proj_1", "--prepare", "--json"]);
    assert.equal(r.exitCode, 0, r.stderr);
    const planned = JSON.parse(r.stdout ?? "");
    assert.equal(planned.hostId, "slow");
    assert.equal(planned.box?.environmentId, "env_warm");
    assert.equal(writes.length, 0);
  });

  test("CLI plan and pick stay read-only without --prepare; with explicit opt-in pick prepares", async () => {
    const { harness, writes } = await start({ enabled: true });
    for (const cmd of ["pick", "plan"]) {
      const r = await harness.behavior.runCli([cmd, "--project", "proj_1", "--json"]);
      assert.equal(r.exitCode, 0, r.stderr);
      assert.equal(JSON.parse(r.stdout ?? "").hostId, "slow");
    }
    assert.equal(writes.length, 0);
    const r = await harness.behavior.runCli(["pick", "--project", "proj_1", "--prepare", "--json"]);
    assert.equal(r.exitCode, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout ?? "").hostId, "fast");
    assert.equal(writes.length, 1);
  });
});
