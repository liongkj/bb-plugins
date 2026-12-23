import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import { createFakePluginHost, makeHostResponse, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { nextAlert, observe, type AlertState } from "../lib/alerts.ts";
import type { HostResources } from "../lib/balance.ts";
import { addBuild, type Build } from "../lib/builds.ts";
import plugin from "../server.ts";

const GIB = 1024 ** 3;
const MINUTE = 60_000;
const LIMITS = { minFreeMemoryBytes: 4 * GIB, minFreeDiskBytes: 10 * GIB };
const TIMING = { afterMs: 3 * MINUTE, cooldownMs: 60 * MINUTE };

function resources(overrides: Partial<HostResources> = {}): HostResources {
  return {
    sampledAt: 0,
    cpuUtilization: 0.1,
    cpuCount: 8,
    availableMemoryBytes: 16 * GIB,
    totalMemoryBytes: 32 * GIB,
    memoryPressure: "normal",
    swapUsedBytes: 0,
    swapTotalBytes: 0,
    freeDiskBytes: 100 * GIB,
    ...overrides,
  };
}
const low = resources({ availableMemoryBytes: 1 * GIB });
const fine = resources();

/** Feeds one reading per minute and returns each notification with its minute. */
function play(readings: HostResources[]): string[] {
  let state: AlertState | null = null;
  const sent: string[] = [];
  readings.forEach((reading, minute) => {
    state = observe(state, reading, LIMITS, minute * MINUTE);
    const alert = nextAlert(state, "fedora", reading, minute * MINUTE, TIMING);
    if (alert === null) return;
    sent.push(`${minute} ${alert.title}`);
    state = alert.next;
  });
  return sent;
}
const times = (count: number, reading: HostResources) => Array<HostResources>(count).fill(reading);

describe("alert timing", () => {
  test("notifies once when overload lasts, and once when recovery lasts", () => {
    assert.deepEqual(play([...times(30, low), ...times(30, fine)]), [
      "3 fedora: low on memory",
      "33 fedora has recovered",
    ]);
  });

  test("a short spike sends nothing", () => {
    assert.deepEqual(play([...times(3, low), ...times(30, fine)]), []);
  });

  test("one good reading during an overload does not announce a recovery", () => {
    assert.deepEqual(play([...times(10, low), fine, ...times(10, low)]), ["3 fedora: low on memory"]);
  });

  test("a second overload waits for the cooldown", () => {
    assert.deepEqual(play([...times(5, low), ...times(10, fine), ...times(60, low)]), [
      "3 fedora: low on memory",
      "8 fedora has recovered",
      "63 fedora: low on memory",
    ]);
  });

  test("a change of reason does not restart the clock", () => {
    assert.deepEqual(play([low, low, ...times(5, resources({ freeDiskBytes: 0 }))]), [
      "3 fedora: low on disk",
    ]);
  });
});

describe("plugin", () => {
  let dispose: (() => Promise<void>) | undefined;
  afterEach(() => dispose?.());

  const boxEnvironment = (hostId: string) => ({
    id: "env_box",
    projectId: "proj_1",
    hostId,
    name: "build-box",
    isWorktree: true,
    status: "ready",
  });

  async function start(
    readings: Record<string, HostResources>,
    options: { settings?: Record<string, boolean | number>; send?: () => Promise<unknown>; alerts?: unknown; box?: { hostId: string; busy: boolean } } = {},
  ) {
    const ids = Object.keys(readings);
    const { bb, harness } = createFakePluginHost({
      pluginId: "machine-balance",
      settings: options.settings,
      sdk: {
        hosts: {
          list: async () => ids.map((id) => makeHostResponse({ id, name: id, status: "connected" })),
        },
        projects: {
          get: async () =>
            ({ kind: "standard", sources: ids.map((hostId) => ({ hostId })) }) as never,
        },
        environments: {
          list: async () => (options.box === undefined ? [] : [boxEnvironment(options.box.hostId)]) as never,
          get: async () => boxEnvironment(options.box?.hostId ?? "worker") as never,
        },
        threads: {
          get: async () => makeThreadResponse({ id: "thr_1", environmentId: "env_box" }) as never,
          list: async () => (options.box?.busy ? [{ status: "active" }] : [{ status: "idle" }]) as never,
        },
        system: { config: async () => ({ primaryHostId: "server" }) as never },
        plugins: { callRpc: (options.send ?? (async () => ({ ok: true, channels: ["web"] }))) as never },
      },
      experimental_callHostRpc: async ({ hostId }) => readings[hostId],
    });
    dispose = () => harness.lifecycle.dispose();
    if (options.alerts !== undefined) await bb.storage.kv.set("alerts", options.alerts);
    await plugin(bb);
    const sends = () => harness.inspection.sdk.callsTo("plugins.callRpc");
    /** Runs the monitor for exactly one pass; it then sleeps until aborted. */
    async function pass() {
      const service = harness.behavior.runService("resource-monitor");
      await new Promise((resolve) => setTimeout(resolve, 100));
      service.controller.abort();
      await service.done;
    }
    return { bb, harness, sends, pass };
  }
  const overloadedFor = (minutes: number) => ({
    worker: { reason: "memory-full", since: Date.now() - minutes * MINUTE, open: false, alertedAt: null },
  });

  type PlanJson = { hostId: string; box: { environmentId: string; busy: boolean } | null; builds: Build[] };
  // ser6 has more room than fedora, but less than twice as much.
  const roomy = { ser6: resources({ cpuCount: 12 }), fedora: resources() };

  test("the next build returns to a free build box, with its last builds", async () => {
    const { harness } = await start(roomy, { box: { hostId: "fedora", busy: false } });
    const recorded = await harness.behavior.runCli(
      ["record", "--command", "pnpm build", "--seconds", "42", "--exit", "0", "--commit", "abc1234", "--cache", "node_modules", "--cache", "cache"],
      { threadId: "thr_1" },
    );
    assert.equal(recorded.exitCode, 0, recorded.stderr);
    const result = await harness.behavior.runCli(["plan", "--project", "proj_1", "--json"]);
    const plan = JSON.parse(result.stdout ?? "") as PlanJson;
    assert.equal(plan.hostId, "fedora");
    assert.equal(plan.box?.environmentId, "env_box");
    assert.deepEqual(
      plan.builds.map(({ command, seconds, caches }) => ({ command, seconds, caches })),
      [{ command: "pnpm build", seconds: 42, caches: ["node_modules", "cache"] }],
    );
  });

  test("a busy build box gives a machine no advantage", async () => {
    const { harness } = await start(roomy, { box: { hostId: "fedora", busy: true } });
    const result = await harness.behavior.runCli(["plan", "--project", "proj_1", "--json"]);
    assert.equal((JSON.parse(result.stdout ?? "") as PlanJson).hostId, "ser6");
  });

  test("a build box does not attract work to an overloaded machine", async () => {
    const { harness } = await start(
      { ser6: fine, fedora: low },
      { box: { hostId: "fedora", busy: false } },
    );
    const result = await harness.behavior.runCli(["plan", "--project", "proj_1", "--json"]);
    assert.deepEqual(JSON.parse(result.stdout ?? ""), { hostId: "ser6", box: null, builds: [] });
  });

  test("only the newest five builds of a project on a machine are kept", () => {
    const build = (seconds: number, hostId = "fedora"): Build => ({
      projectId: "proj_1", hostId, environmentId: "env_box", command: "make",
      exitCode: 0, seconds, commit: null, caches: [], finishedAt: seconds,
    });
    let builds: Build[] = [build(0, "ser6")];
    for (let n = 1; n <= 7; n++) builds = addBuild(builds, build(n));
    assert.deepEqual(builds.map(({ seconds }) => seconds), [7, 6, 5, 4, 3, 0]);
  });

  test("agents are told to offload heavy work until the setting is turned off", async () => {
    const { harness } = await start({ worker: fine });
    const instructions = () =>
      harness.inspection.registrations.instructionProvider?.({ threadId: "thr_1", projectId: "proj_1" });
    assert.match(instructions() ?? "", /machine-balance/);
    await harness.behavior.setSettings({ agentOffload: false });
    assert.equal(instructions(), null);
  });

  test("the bb server machine needs more free memory than the others", async () => {
    const six = resources({ availableMemoryBytes: 6 * GIB });
    const { harness } = await start({ server: six, worker: six });
    const result = (await harness.behavior.callRpc("evaluate", { projectId: null })) as {
      chosenHostId: string;
      evaluations: { hostId: string; reason?: string }[];
    };
    assert.equal(result.chosenHostId, "worker");
    assert.equal(result.evaluations.find((e) => e.hostId === "server")?.reason, "memory-full");
  });

  test("a sustained overload sends one notification and is remembered", async () => {
    const { bb, sends, pass } = await start({ worker: low }, { alerts: overloadedFor(5) });
    await pass();
    await pass();
    assert.equal(sends().length, 1);
    const stored = (await bb.storage.kv.get("alerts")) as Record<string, AlertState>;
    assert.equal(stored.worker.open, true);
  });

  test("a failed send is tried again on the next pass", async () => {
    let attempts = 0;
    const { sends, pass } = await start(
      { worker: low },
      {
        alerts: overloadedFor(5),
        send: async () => {
          if (++attempts === 1) throw new Error("push plugin is off");
          return { ok: true, channels: ["web"] };
        },
      },
    );
    await pass();
    await pass();
    await pass();
    assert.equal(sends().length, 2);
  });

  test("a machine that gives no reading keeps its state and sends nothing", async () => {
    const before = overloadedFor(5);
    const { bb, sends, pass } = await start({ worker: null as never }, { alerts: before });
    await pass();
    assert.equal(sends().length, 0);
    assert.deepEqual(await bb.storage.kv.get("alerts"), before);
  });

  test("turning alerts off stops notifications", async () => {
    const { sends, pass } = await start(
      { worker: low },
      { alerts: overloadedFor(5), settings: { alerts: false } },
    );
    await pass();
    assert.equal(sends().length, 0);
  });
});
