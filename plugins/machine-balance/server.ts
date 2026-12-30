// Machine Balance: picks the least-loaded connected machine for a new thread
// with T3 Code's rule (lib/balance.ts). Each machine reports its own load
// through the bb.host entry (host.ts); this server ranks them for the app's
// command and settings section and for the `bb balance` CLI. A background
// monitor checks the same readings and notifies when a machine stays overloaded.
import {
  PluginCliError,
  cliCommand,
  defineCli,
  defineRpcContract,
  experimental_PluginRpcRefusal,
  type BbPluginApi,
} from "@get-bb/plugin-sdk";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { hostContract, hostResourcesSchema } from "./contract.ts";
import {
  DEFAULT_PREFERENCE,
  PREFERENCES,
  PREFERENCE_LABEL,
  SKIP_LABEL,
  SKIP_REASONS,
  rank,
  type Candidate,
  type Evaluation,
  type HostResources,
  type Limits,
  type Preference,
  type RankResult,
} from "./lib/balance.ts";
import { addBuild, buildsSchema, planBuild, type Build, type BuildBox } from "./lib/builds.ts";
import {
  CLEANUP_LABEL,
  CLEANUP_SCHEDULES,
  boxScanSchema,
  cleanupRunSchema,
  formatAge,
  formatBytes,
  isCleanupDay,
  keepReason,
  type BoxMeasure,
  type BoxReport,
  type BoxScan,
  type CleanupRun,
} from "./lib/boxes.ts";
import { OFFLOAD_INSTRUCTIONS } from "./lib/instructions.ts";
import { canCloneRemote, SYNC_FAILURE_COOLDOWN_MS } from "./lib/project-sync.ts";
import { alertStatesSchema, nextAlert, observe, type AlertStates } from "./lib/alerts.ts";

const preferenceSchema = z.enum(PREFERENCES);
const machineFields = {
  hostId: z.string(),
  name: z.string(),
  preference: preferenceSchema,
  resources: hostResourcesSchema.nullable(),
};
const rankResultSchema = z.object({
  chosenHostId: z.string().nullable(),
  evaluations: z.array(
    z.discriminatedUnion("kind", [
      z.object({ ...machineFields, kind: z.literal("eligible"), score: z.number() }),
      z.object({ ...machineFields, kind: z.literal("skipped"), reason: z.enum(SKIP_REASONS) }),
    ]),
  ),
});

const syncResultSchema = z.object({
  result: rankResultSchema,
  sync: z.object({ hostId: z.string(), name: z.string(), status: z.enum(["synced", "failed"]) }).nullable(),
});
type PreparedPlacement = z.infer<typeof syncResultSchema>;

const cleanupScheduleSchema = z.enum(CLEANUP_SCHEDULES);
const boxStateSchema = z.object({
  scan: boxScanSchema.nullable(),
  scanning: z.boolean(),
  schedule: cleanupScheduleSchema,
  unusedDays: z.number(),
  lastCleanup: cleanupRunSchema.nullable(),
});
export type BoxState = z.infer<typeof boxStateSchema>;

export const rpcContract = defineRpcContract({
  evaluate: {
    input: z.object({ projectId: z.string().min(1).nullable() }).strict(),
    output: rankResultSchema,
  },
  preparePlacement: {
    input: z.object({ projectId: z.string().min(1) }).strict(),
    output: syncResultSchema,
  },
  setPreference: {
    input: z.object({ hostId: z.string().min(1), preference: preferenceSchema }).strict(),
    output: z.object({ hostId: z.string(), preference: preferenceSchema }),
  },
  buildBoxes: { input: z.null(), output: boxStateSchema },
  /** Starts a scan and returns at once: measuring can outlast a remote request. */
  scanBuildBoxes: { input: z.null(), output: z.object({ started: z.literal(true) }) },
});

/** Realtime channel the settings section refetches on. */
export const PREFERENCES_CHANGED = "preferences-changed";
/** Realtime channel the build box section refetches on. */
export const BOXES_CHANGED = "boxes-changed";
const PREFERENCES_KEY = "preferences";
// Stored values are untrusted: an unknown preference reads as Normal, and a
// malformed record reads as every machine at Normal.
const storedPreferencesSchema = z
  .record(z.string(), preferenceSchema.catch(DEFAULT_PREFERENCE))
  .catch({});
const PROBE_TIMEOUT_MS = 3_000;
const NAME_WIDTH = 32;
const ALERTS_KEY = "alerts";
const MONITOR_INTERVAL_MS = 60_000;
const GIB = 1024 ** 3;

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));
const percent = (value: number) => `${(value * 100).toFixed(1)}%`;
const gigabytes = (bytes: number | null) => (bytes === null ? "-" : `${(bytes / GIB).toFixed(1)} GB`);
const BUILDS_KEY = "builds";
/** The name that marks a kept worktree as a build box; the skill creates it. */
const BUILD_BOX_NAME = "build-box";
const SCAN_KEY = "box-scan";
const CLEANUP_KEY = "box-cleanup";
const MEASURE_TIMEOUT_MS = 120_000;
const PAGE = 200;

const normalizeName = (name: string) => name.toLowerCase().replace(/[‘’]/g, "'").trim();

export default async function plugin(bb: BbPluginApi) {
  const host = bb.hosts.experimental_client({ contract: hostContract });
  const amount = z.number().min(0).max(100_000);
  const minutes = z.number().int().min(1).max(10_080);
  const settings = bb.settings.define({
    minFreeMemoryGb: {
      type: "number",
      label: "Minimum free memory (GB)",
      experimental_schema: amount,
      default: 4,
    },
    serverMinFreeMemoryGb: {
      type: "number",
      label: "Minimum free memory on the bb server machine (GB)",
      experimental_schema: amount,
      default: 8,
    },
    minFreeDiskGb: {
      type: "number",
      label: "Minimum free disk (GB)",
      experimental_schema: amount,
      default: 10,
    },
    alerts: { type: "boolean", label: "Notify when a machine stays overloaded", default: true },
    alertAfterMinutes: {
      type: "number",
      label: "Minutes overloaded before a notification",
      experimental_schema: minutes,
      default: 3,
    },
    alertCooldownMinutes: {
      type: "number",
      label: "Minimum minutes between overload notifications for one machine",
      experimental_schema: minutes,
      default: 60,
    },
    autoSyncMissingProject: {
      type: "boolean",
      label: "Automatically prepare missing project checkouts",
      description: "Opt in to clone the selected project's Git remote once on the best eligible machine using its existing Git access. No uncommitted files, credentials, or local folders are copied.",
      default: false,
    },
    agentOffload: {
      type: "boolean",
      label: "Tell agents to run heavy work in a child thread on the machine with the most room",
      default: true,
    },
    buildBoxCleanup: {
      type: "select",
      label: "Remove unused build boxes",
      description: "Runs at 03:00 on the bb server. A box in use, or with work saved nowhere else, is kept.",
      options: [...CLEANUP_SCHEDULES],
      experimental_optionLabels: CLEANUP_LABEL,
      default: "off",
    },
    buildBoxUnusedDays: {
      type: "number",
      label: "Days without use before a build box may be removed",
      experimental_schema: z.number().int().min(1).max(3_650),
      default: 14,
    },
  });

  // bb asks for instructions synchronously, so the setting is kept at hand.
  let { agentOffload } = await settings.get();
  settings.onChange((next) => {
    agentOffload = next.agentOffload;
    bb.realtime.publish(BOXES_CHANGED, null);
  });
  bb.agents.contributeInstructions(() => (agentOffload ? OFFLOAD_INSTRUCTIONS : null));

  async function readPreferences(): Promise<Record<string, Preference>> {
    return storedPreferencesSchema.parse(await bb.storage.kv.get<unknown>(PREFERENCES_KEY));
  }

  // One read-modify-write at a time, so two quick changes never drop one.
  let writes: Promise<unknown> = Promise.resolve();
  function writePreference(hostId: string, preference: Preference): Promise<void> {
    const write = writes.then(async () => {
      const { [hostId]: _previous, ...others } = await readPreferences();
      await bb.storage.kv.set(
        PREFERENCES_KEY,
        preference === DEFAULT_PREFERENCE ? others : { ...others, [hostId]: preference },
      );
      bb.realtime.publish(PREFERENCES_CHANGED, { hostId, preference });
    });
    writes = write.catch(() => undefined);
    return write;
  }

  /** Source topology and the canonical Git remote; personal projects require no checkout. */
  async function projectAvailability(projectId: string | null, signal?: AbortSignal) {
    if (projectId === null) return { sourceHostIds: null, remote: null };
    const project = await bb.sdk.projects.get({ projectId, signal });
    if (project.kind !== "standard") return { sourceHostIds: null, remote: null };
    return { sourceHostIds: new Set(project.sources.map((source) => source.hostId)), remote: project.gitRemoteUrl };
  }

  // Status and settings probes remain read-only. Only a deliberate placement
  // request may prepare a checkout, and concurrent requests share one promise.
  const preparing = new Map<string, Promise<PreparedPlacement>>();
  const failedUntil = new Map<string, number>();
  const failureKey = (projectId: string, hostId: string) => JSON.stringify([projectId, hostId]);

  async function probe(
    hostId: string,
    signal?: AbortSignal,
  ): Promise<{ resources: HostResources; receivedAt: number } | null> {
    try {
      const resources = await host.call("resources", null, {
        hostId,
        signal,
        timeoutMs: PROBE_TIMEOUT_MS,
      });
      return { resources, receivedAt: Date.now() };
    } catch (error) {
      if (signal?.aborted) throw error;
      bb.log.warn(`resource probe on ${hostId} failed: ${errorMessage(error)}`);
      return null;
    }
  }

  /** The bb server machine keeps more memory free: if it dies, every thread stops. */
  async function readLimits(signal?: AbortSignal): Promise<(hostId: string) => Limits> {
    const [values, { primaryHostId }] = await Promise.all([
      settings.get(),
      bb.sdk.system.config({ signal }),
    ]);
    return (hostId) => ({
      minFreeMemoryBytes:
        GIB *
        (hostId === primaryHostId
          ? Math.max(values.serverMinFreeMemoryGb, values.minFreeMemoryGb)
          : values.minFreeMemoryGb),
      minFreeDiskBytes: GIB * values.minFreeDiskGb,
    });
  }

  async function evaluate(projectId: string | null, signal?: AbortSignal, includeMissing = false): Promise<RankResult> {
    const [hosts, availability, preferences, limitsFor] = await Promise.all([
      bb.sdk.hosts.list({ type: "persistent", signal }),
      projectAvailability(projectId, signal),
      readPreferences(),
      readLimits(signal),
    ]);
    const candidates = await Promise.all(
      hosts.map(async (entry): Promise<Candidate> => {
        const machine = {
          hostId: entry.id,
          name: entry.name,
          preference: preferences[entry.id] ?? DEFAULT_PREFERENCE,
        };
        const missing = availability.sourceHostIds !== null && !availability.sourceHostIds.has(entry.id);
        if (missing &&
          (!includeMissing || projectId === null || !canCloneRemote(availability.remote) ||
            (failedUntil.get(failureKey(projectId, entry.id)) ?? 0) > Date.now())) {
          return { ...machine, kind: "unavailable", reason: "no-project-source" };
        }
        if (entry.status !== "connected") {
          return { ...machine, kind: "unavailable", reason: "offline" };
        }
        const sample = await probe(entry.id, signal);
        // Never start a missing checkout when the destination disk cannot be
        // measured. Existing sources retain their historical eligibility rule.
        return sample === null || (missing && sample.resources.freeDiskBytes === null)
          ? { ...machine, kind: "unavailable", reason: "probe-failed" }
          : { ...machine, kind: "probed", ...sample, limits: limitsFor(entry.id) };
      }),
    );
    return rank(candidates, Date.now());
  }

  type ChooseHost = (ranking: RankResult) => string | null;
  const bestHost: ChooseHost = (ranking) => ranking.chosenHostId;

  async function prepareProject(
    projectId: string,
    chooseHost: ChooseHost = bestHost,
    signal?: AbortSignal,
  ): Promise<PreparedPlacement> {
    const running = preparing.get(projectId);
    if (running !== undefined) return running;
    for (const [key, until] of failedUntil) {
      if (until <= Date.now()) failedUntil.delete(key);
    }
    const operation = (async (): Promise<PreparedPlacement> => {
      const existing = async () => ({ result: await evaluate(projectId, signal), sync: null });
      if (!(await settings.get()).autoSyncMissingProject) return existing();
      const initial = await projectAvailability(projectId, signal);
      if (initial.sourceHostIds === null || !canCloneRemote(initial.remote)) return existing();

      const ranking = await evaluate(projectId, signal, true);
      const chosen = chooseHost(ranking);
      if (chosen === null || initial.sourceHostIds.has(chosen)) return existing();
      const machine = ranking.evaluations.find((entry) => entry.hostId === chosen);
      if (machine?.kind !== "eligible") return existing();
      if (signal?.aborted) throw signal.reason;
      // Re-read project and the setting immediately before the write, and use
      // the canonical clone operation (no custom path, URL or credentials).
      const current = await projectAvailability(projectId, signal);
      if (!(await settings.get()).autoSyncMissingProject || current.remote !== initial.remote ||
          current.sourceHostIds === null || current.sourceHostIds.has(chosen)) return existing();
      // Recheck host policy and resource admission after the async reads.
      const rechecked = await evaluate(projectId, signal, true);
      if (chooseHost(rechecked) !== chosen ||
          !rechecked.evaluations.some((entry) => entry.hostId === chosen && entry.kind === "eligible")) return existing();
      const atWrite = await projectAvailability(projectId, signal);
      if (!(await settings.get()).autoSyncMissingProject || atWrite.remote !== initial.remote ||
          atWrite.sourceHostIds === null || atWrite.sourceHostIds.has(chosen)) return existing();
      if (signal?.aborted) throw signal.reason;
      let status: "synced" | "failed" = "failed";
      try {
        await bb.sdk.projects.sources.add({ projectId, hostId: chosen, type: "clone" });
        const verified = await projectAvailability(projectId);
        if (verified.sourceHostIds?.has(chosen)) status = "synced";
      } catch {
        // Errors can contain Git credentials or remote URLs. Do not log them.
        // A concurrent manual source add may have succeeded while clone raced.
        const verified = await projectAvailability(projectId).catch(() => null);
        if (verified?.sourceHostIds?.has(chosen)) status = "synced";
      }
      if (status === "failed") {
        failedUntil.set(failureKey(projectId, chosen), Date.now() + SYNC_FAILURE_COOLDOWN_MS);
        bb.log.warn(`could not prepare project ${projectId} on ${chosen}; keeping existing checkouts`);
      } else {
        failedUntil.delete(failureKey(projectId, chosen));
      }
      // Re-score existing sources only. A machine may have become overloaded,
      // gone offline or been set to manual-only during the managed clone.
      return { result: await evaluate(projectId), sync: { hostId: chosen, name: machine.name, status } };
    })();
    preparing.set(projectId, operation);
    try {
      return await operation;
    } finally {
      if (preparing.get(projectId) === operation) preparing.delete(projectId);
    }
  }

  async function persistentHost(hostId: string) {
    const hosts = await bb.sdk.hosts.list({ type: "persistent" });
    return hosts.find((entry) => entry.id === hostId) ?? null;
  }

  bb.rpc.register(rpcContract, {
    evaluate: ({ projectId }, { experimental_signal }) => evaluate(projectId, experimental_signal),
    preparePlacement: ({ projectId }, { experimental_signal }) => prepareProject(projectId, bestHost, experimental_signal),
    async setPreference({ hostId, preference }) {
      if ((await persistentHost(hostId)) === null) {
        throw new experimental_PluginRpcRefusal({
          code: "not_found",
          message: `No persistent machine with id ${hostId}`,
        });
      }
      await writePreference(hostId, preference);
      return { hostId, preference };
    },
    buildBoxes: boxState,
    scanBuildBoxes() {
      scanInBackground();
      return { started: true as const };
    },
  });

  // Alerts -------------------------------------------------------------------

  async function notify(title: string, body: string) {
    const { channels } = await bb.sdk.plugins.callRpc<{ channels: string[] }>({
      pluginId: "push-notifications",
      method: "notifications.send",
      input: { title, body },
      outputSchema: z.object({ channels: z.array(z.string()) }),
    });
    if (channels.length === 0) bb.log.warn(`no device received: ${title}`);
  }

  /** One pass over every connected machine, whatever its preference or projects. */
  async function checkMachines(signal: AbortSignal): Promise<void> {
    const values = await settings.get();
    if (!values.alerts) return;
    const [hosts, limitsFor, stored] = await Promise.all([
      bb.sdk.hosts.list({ type: "persistent", signal }),
      readLimits(signal),
      bb.storage.kv.get<unknown>(ALERTS_KEY),
    ]);
    const before = alertStatesSchema.parse(stored);
    const after: AlertStates = {};
    await Promise.all(
      hosts.map(async (entry) => {
        const previous = before[entry.id] ?? null;
        const sample = entry.status === "connected" ? await probe(entry.id, signal) : null;
        // No reading proves neither overload nor recovery, so keep the state.
        if (sample === null) {
          if (previous !== null) after[entry.id] = previous;
          return;
        }
        const state = observe(previous, sample.resources, limitsFor(entry.id), sample.receivedAt);
        const alert = nextAlert(state, entry.name, sample.resources, sample.receivedAt, {
          afterMs: values.alertAfterMinutes * 60_000,
          cooldownMs: values.alertCooldownMinutes * 60_000,
        });
        if (alert === null) {
          if (state !== null) after[entry.id] = state;
          return;
        }
        try {
          await notify(alert.title, alert.body);
          if (alert.next !== null) after[entry.id] = alert.next;
        } catch (error) {
          // The state stays as it was, so the next pass sends this again.
          bb.log.warn(`could not notify about ${entry.name}: ${errorMessage(error)}`);
          if (state !== null) after[entry.id] = state;
        }
      }),
    );
    if (JSON.stringify(after) !== JSON.stringify(before)) await bb.storage.kv.set(ALERTS_KEY, after);
  }

  bb.background.service("resource-monitor", {
    async start(signal) {
      while (!signal.aborted) {
        try {
          await checkMachines(signal);
        } catch (error) {
          if (signal.aborted) return;
          bb.log.warn(`resource check failed: ${errorMessage(error)}`);
        }
        await sleep(MONITOR_INTERVAL_MS, undefined, { signal }).catch(() => undefined);
      }
    },
  });

  // Builds -------------------------------------------------------------------

  async function readBuilds(): Promise<Build[]> {
    return buildsSchema.parse(await bb.storage.kv.get<unknown>(BUILDS_KEY));
  }

  // One read-modify-write at a time, so two builds ending together both count.
  let buildWrites: Promise<unknown> = Promise.resolve();
  function writeBuild(build: Build): Promise<void> {
    const write = buildWrites.then(async () => {
      await bb.storage.kv.set(BUILDS_KEY, addBuild(await readBuilds(), build));
    });
    buildWrites = write.catch(() => undefined);
    return write;
  }

  /** Ready build boxes, of one project or of all. bb returns at most a page at a time. */
  async function boxEnvironments(projectId?: string, signal?: AbortSignal) {
    const found: Awaited<ReturnType<typeof bb.sdk.environments.list>> = [];
    for (let offset = 0; ; offset += PAGE) {
      const page = await bb.sdk.environments.list({ projectId, status: "ready", limit: PAGE, offset, signal });
      found.push(...page.filter((entry) => entry.isWorktree && entry.name === BUILD_BOX_NAME));
      if (page.length < PAGE) return found;
    }
  }

  /** The project's build boxes that exist now; a deleted one simply drops out. */
  async function buildBoxes(projectId: string, signal?: AbortSignal): Promise<BuildBox[]> {
    const environments = await boxEnvironments(projectId, signal);
    return Promise.all(
      environments.map(async (entry) => {
          const threads = await bb.sdk.threads.list({
            environmentId: entry.id,
            includeHidden: true,
            signal,
          });
          const busy = threads.some(({ status }) => status !== "idle" && status !== "error");
          return { environmentId: entry.id, hostId: entry.hostId, busy };
        }),
    );
  }

  /** Reads one box: its size from its machine, its use from bb and the build log. */
  async function inspectBox(
    entry: Awaited<ReturnType<typeof boxEnvironments>>[number],
    names: { projects: Map<string, string>; hosts: Map<string, string> },
    builds: readonly Build[],
  ): Promise<BoxReport> {
    const readMeasure = async (): Promise<BoxMeasure | null> => {
      if (entry.path === null) return null;
      try {
        return await host.call(
          "measureBox",
          { path: entry.path },
          { hostId: entry.hostId, timeoutMs: MEASURE_TIMEOUT_MS },
        );
      } catch (error) {
        bb.log.warn(`could not measure build box ${entry.id}: ${errorMessage(error)}`);
        return null;
      }
    };
    const ofBox = { environmentId: entry.id, includeHidden: true };
    const [measure, open, archived] = await Promise.all([
      readMeasure(),
      bb.sdk.threads.list({ ...ofBox, archived: false }),
      bb.sdk.threads.list({ ...ofBox, archived: true }),
    ]);
    return {
      environmentId: entry.id,
      projectId: entry.projectId,
      projectName: names.projects.get(entry.projectId) ?? entry.projectId,
      hostId: entry.hostId,
      hostName: names.hosts.get(entry.hostId) ?? entry.hostId,
      lastUsedAt: Math.max(
        entry.createdAt,
        measure?.touchedAt ?? 0,
        ...[...open, ...archived].map(({ updatedAt }) => updatedAt),
        ...builds.filter((build) => build.environmentId === entry.id).map((build) => build.finishedAt),
      ),
      openThreads: open.length,
      measure,
    };
  }

  async function scanBoxes(): Promise<BoxScan> {
    const [environments, projects, hosts, builds] = await Promise.all([
      boxEnvironments(),
      bb.sdk.projects.list(),
      bb.sdk.hosts.list({ type: "persistent" }),
      readBuilds(),
    ]);
    const names = {
      projects: new Map(projects.map(({ id, name }) => [id, name])),
      hosts: new Map(hosts.map(({ id, name }) => [id, name])),
    };
    const boxes = await Promise.all(environments.map((entry) => inspectBox(entry, names, builds)));
    boxes.sort((a, b) => (b.measure?.sizeBytes ?? 0) - (a.measure?.sizeBytes ?? 0));
    const scan = { scannedAt: Date.now(), boxes };
    await bb.storage.kv.set(SCAN_KEY, scan);
    return scan;
  }

  // Concurrent callers share one scan, so a click during the hourly one is free.
  let scanning: Promise<BoxScan> | null = null;
  function scan(): Promise<BoxScan> {
    if (scanning !== null) return scanning;
    const run = scanBoxes().finally(() => {
      scanning = null;
      bb.realtime.publish(BOXES_CHANGED, null);
    });
    scanning = run;
    bb.realtime.publish(BOXES_CHANGED, null);
    return run;
  }
  function scanInBackground(): void {
    scan().catch((error: unknown) => bb.log.warn(`build box scan failed: ${errorMessage(error)}`));
  }

  async function boxState(): Promise<BoxState> {
    const [values, storedScan, storedCleanup] = await Promise.all([
      settings.get(),
      bb.storage.kv.get<unknown>(SCAN_KEY),
      bb.storage.kv.get<unknown>(CLEANUP_KEY),
    ]);
    return {
      scan: boxScanSchema.nullable().catch(null).parse(storedScan ?? null),
      scanning: scanning !== null,
      schedule: cleanupScheduleSchema.catch("off").parse(values.buildBoxCleanup),
      unusedDays: values.buildBoxUnusedDays,
      lastCleanup: cleanupRunSchema.nullable().catch(null).parse(storedCleanup ?? null),
    };
  }

  /**
   * Removes boxes that a fresh scan shows unused. bb itself refuses to delete a
   * worktree with an open thread, which covers one that starts after the scan.
   */
  async function cleanBoxes(unusedDays: number): Promise<CleanupRun> {
    // A shared scan may have read a box before it was used again.
    await scanning?.catch(() => undefined);
    const { boxes } = await scan();
    const run: CleanupRun = { at: Date.now(), removed: [], failed: [] };
    for (const box of boxes) {
      if (keepReason(box, run.at, unusedDays) !== null) continue;
      try {
        await bb.sdk.environments.delete({ environmentId: box.environmentId });
        run.removed.push(box);
        bb.log.info(`removing unused build box ${box.environmentId} (${box.projectName} on ${box.hostName})`);
      } catch (error) {
        run.failed.push({ box, message: errorMessage(error) });
        bb.log.warn(`could not remove build box ${box.environmentId}: ${errorMessage(error)}`);
      }
    }
    const gone = new Set(run.removed.map(({ environmentId }) => environmentId));
    await bb.storage.kv.set(SCAN_KEY, {
      scannedAt: run.at,
      boxes: boxes.filter(({ environmentId }) => !gone.has(environmentId)),
    } satisfies BoxScan);
    await bb.storage.kv.set(CLEANUP_KEY, run);
    bb.realtime.publish(BOXES_CHANGED, null);
    return run;
  }

  bb.background.schedule("build-box-scan", "20 * * * *", async () => {
    await scan();
  });
  bb.background.schedule("build-box-cleanup", "0 3 * * *", async () => {
    const { schedule, unusedDays } = await boxState();
    if (isCleanupDay(schedule, new Date())) await cleanBoxes(unusedDays);
  });

  function boxLines(box: BoxReport, now: number, unusedDays: number): string[] {
    const { measure } = box;
    const size = measure === null ? "size unknown" : formatBytes(measure.sizeBytes);
    const kept = keepReason(box, now, unusedDays);
    return [
      `${box.environmentId}  ${box.projectName} on ${box.hostName}  ${size}  used ${formatAge(box.lastUsedAt, now)}  ${kept === null ? "removable" : `kept: ${kept}`}`,
      ...(measure?.artifacts ?? [])
        .slice(0, 5)
        .map((artifact) => `    ${formatBytes(artifact.sizeBytes).padStart(9)}  ${artifact.path}`),
    ];
  }

  function diskLines(boxes: readonly BoxReport[]): string[] {
    const disks = new Map(
      boxes.flatMap((box) => (box.measure === null ? [] : [[box.hostName, box.measure.disk] as const])),
    );
    return [...disks].map(
      ([name, disk]) => `${name}: ${formatBytes(disk.freeBytes)} free of ${formatBytes(disk.totalBytes)}`,
    );
  }

  function buildLine(build: Build): string {
    const result = build.exitCode === 0 ? "ok" : `exit ${build.exitCode}`;
    const caches = build.caches.length === 0 ? "" : `, caches: ${build.caches.join(", ")}`;
    return `${new Date(build.finishedAt).toISOString()}  ${build.seconds}s  ${result}  ${build.command}  (${build.commit ?? "unknown commit"}${caches})`;
  }

  // CLI ----------------------------------------------------------------------

  async function evaluateForCli(projectId: string | undefined, signal?: AbortSignal) {
    try {
      return await evaluate(projectId ?? null, signal);
    } catch (error) {
      if (projectId === undefined) throw error;
      throw new PluginCliError(`could not evaluate project ${projectId}: ${errorMessage(error)}`, {
        code: "project_unavailable",
        hint: "Check the id with `bb project list`.",
      });
    }
  }

  const truncate = (text: string, width: number) =>
    text.length <= width ? text : `${text.slice(0, width - 1)}…`;

  function outcome(evaluation: Evaluation): string {
    return evaluation.kind === "eligible"
      ? evaluation.score.toFixed(1)
      : `skipped: ${SKIP_LABEL[evaluation.reason]}`;
  }

  function statusTable({ chosenHostId, evaluations }: RankResult): string {
    if (evaluations.length === 0) return "No persistent machines are enrolled.";
    const rows = evaluations.map((evaluation) => {
      const sample = evaluation.resources;
      return [
        evaluation.hostId === chosenHostId ? "*" : " ",
        truncate(evaluation.name, NAME_WIDTH),
        evaluation.hostId,
        PREFERENCE_LABEL[evaluation.preference],
        sample === null ? "-" : String(sample.cpuCount),
        sample === null || sample.cpuUtilization === null ? "-" : percent(sample.cpuUtilization),
        sample === null || sample.totalMemoryBytes <= 0
          ? "-"
          : `${gigabytes(sample.availableMemoryBytes)} (${percent(sample.availableMemoryBytes / sample.totalMemoryBytes)})`,
        sample?.memoryPressure ?? "-",
        gigabytes(sample?.swapUsedBytes ?? null),
        gigabytes(sample?.freeDiskBytes ?? null),
        outcome(evaluation),
      ];
    });
    const header = [" ", "MACHINE", "ID", "PREFERENCE", "CORES", "CPU USED", "MEM FREE", "PRESSURE", "SWAP USED", "DISK FREE", "SCORE"];
    const widths = header.map((title, column) =>
      Math.max(title.length, ...rows.map((row) => row[column].length)),
    );
    const rightAligned = new Set([4, 5, 6, 8, 9]);
    const line = (cells: string[]) =>
      cells
        .map((cell, column) =>
          rightAligned.has(column) ? cell.padStart(widths[column]) : cell.padEnd(widths[column]),
        )
        .join("  ")
        .trimEnd();
    const chosen = evaluations.find((evaluation) => evaluation.hostId === chosenHostId);
    const footer =
      chosen === undefined
        ? "No machine qualifies; choose one yourself with --machine."
        : `* chosen: ${chosen.name} (${chosen.hostId})`;
    return [line(header), ...rows.map(line), "", footer].join("\n");
  }

  function noMachineMessage({ evaluations }: RankResult): string {
    if (evaluations.length === 0) return "no persistent machines are enrolled";
    const reasons = evaluations
      .map((evaluation) =>
        evaluation.kind === "skipped"
          ? `${truncate(evaluation.name, NAME_WIDTH)}: ${SKIP_LABEL[evaluation.reason]}`
          : null,
      )
      .filter((reason) => reason !== null);
    return `no machine qualifies: ${reasons.join("; ")}`;
  }

  const projectOption = {
    type: "string",
    aliases: ["project-id"],
    description:
      "Rank only machines with a source for this project (proj_…). Omitted: every machine.",
  } as const;
  const jsonOption = { type: "boolean", description: "Emit machine-readable JSON" } as const;
  const prepareOption = { type: "boolean", description: "Prepare a missing checkout if auto-sync is enabled (one managed clone at most)" } as const;

  bb.cli.register(
    defineCli({
      name: "balance",
      summary: "Pick the least-loaded connected machine for a new thread",
      description:
        "Scores each connected persistent machine as preference weight × cores × idle CPU × free memory, and skips machines short of memory or disk.",
      commands: {
        status: cliCommand({
          summary: "Show every machine's load, preference and score",
          options: { project: projectOption, json: jsonOption },
          async run({ options }, ctx) {
            const result = await evaluateForCli(options.project, ctx.signal);
            return {
              exitCode: 0,
              stdout: options.json ? JSON.stringify(result) : statusTable(result),
            };
          },
        }),
        pick: cliCommand({
          summary: "Print the id of the machine a new thread should start on",
          options: { project: projectOption, json: jsonOption, prepare: prepareOption },
          async run({ options }, ctx) {
            const result = options.prepare && options.project
              ? (await prepareProject(options.project, bestHost, ctx.signal)).result
              : await evaluateForCli(options.project, ctx.signal);
            if (result.chosenHostId === null) {
              throw new PluginCliError(noMachineMessage(result), {
                code: "no_machine",
                hint: "Run `bb balance status` for details, or choose a machine yourself.",
              });
            }
            return {
              exitCode: 0,
              stdout: options.json
                ? JSON.stringify({ hostId: result.chosenHostId })
                : result.chosenHostId,
            };
          },
        }),
        plan: cliCommand({
          summary: "Show where to run a project's next build, and what its last builds there did",
          options: { project: { ...projectOption, required: true }, json: jsonOption, prepare: prepareOption },
          async run({ options }, ctx) {
            const [boxes, builds] = await Promise.all([
              buildBoxes(options.project, ctx.signal),
              readBuilds(),
            ]);
            const result = options.prepare
              ? (await prepareProject(options.project, (ranking) => planBuild(ranking.evaluations, boxes).hostId, ctx.signal)).result
              : await evaluateForCli(options.project, ctx.signal);
            const { hostId, box } = planBuild(result.evaluations, boxes);
            if (hostId === null) {
              throw new PluginCliError(noMachineMessage(result), {
                code: "no_machine",
                hint: "Run `bb balance status` for details.",
              });
            }
            const recent = builds.filter(
              (build) => build.projectId === options.project && build.hostId === hostId,
            );
            const name = result.evaluations.find((entry) => entry.hostId === hostId)?.name ?? hostId;
            const boxText =
              box === null ? "none yet" : `${box.environmentId}${box.busy ? " (busy)" : ""}`;
            return {
              exitCode: 0,
              stdout: options.json
                ? JSON.stringify({ hostId, box, builds: recent })
                : [
                    `machine: ${name} (${hostId})`,
                    `build box: ${boxText}`,
                    recent.length === 0 ? "last builds: none recorded" : "last builds:",
                    ...recent.map(buildLine),
                  ].join("\n"),
            };
          },
        }),
        record: cliCommand({
          summary: "Remember a finished build that ran in this thread's worktree",
          options: {
            command: { type: "string", required: true, description: "The build command that ran" },
            seconds: {
              type: "integer",
              min: 0,
              max: 604_800,
              required: true,
              description: "How long it took",
            },
            exit: {
              type: "integer",
              min: 0,
              max: 255,
              required: true,
              description: "Its exit code",
            },
            commit: { type: "string", description: "The commit it built" },
            cache: {
              type: "string",
              repeatable: true,
              description: "A folder the next build can reuse (repeatable)",
            },
            json: jsonOption,
          },
          async run({ options }, ctx) {
            const thread =
              ctx.threadId === undefined
                ? null
                : await bb.sdk.threads.get({ threadId: ctx.threadId, signal: ctx.signal });
            if (thread === null || thread.environmentId === null) {
              throw new PluginCliError("run this inside the thread that did the build", {
                code: "no_environment",
              });
            }
            const environment = await bb.sdk.environments.get({
              environmentId: thread.environmentId,
              signal: ctx.signal,
            });
            const build: Build = {
              projectId: environment.projectId,
              hostId: environment.hostId,
              environmentId: environment.id,
              command: options.command,
              exitCode: options.exit,
              seconds: options.seconds,
              commit: options.commit ?? null,
              caches: options.cache ?? [],
              finishedAt: Date.now(),
            };
            await writeBuild(build);
            return { exitCode: 0, stdout: options.json ? JSON.stringify(build) : buildLine(build) };
          },
        }),
        boxes: cliCommand({
          summary: "Show each build box's size, artifacts and last use, and the disk left",
          options: {
            rescan: { type: "boolean", description: "Measure now instead of showing the last scan" },
            json: jsonOption,
          },
          async run({ options }) {
            const fresh = options.rescan ? await scan() : null;
            const state = await boxState();
            const shown = fresh ?? state.scan ?? (await scan());
            if (options.json) {
              return { exitCode: 0, stdout: JSON.stringify({ ...state, scan: shown, scanning: false }) };
            }
            const now = Date.now();
            return {
              exitCode: 0,
              stdout: [
                ...(shown.boxes.length === 0
                  ? ["No build boxes."]
                  : shown.boxes.flatMap((box) => boxLines(box, now, state.unusedDays))),
                "",
                ...diskLines(shown.boxes),
                `scanned ${formatAge(shown.scannedAt, now)}`,
                `cleanup: ${CLEANUP_LABEL[state.schedule]}, after ${state.unusedDays} days without use`,
              ].join("\n"),
            };
          },
        }),
        clean: cliCommand({
          summary: "Remove unused build boxes; without --yes, only show which",
          options: {
            "unused-days": {
              type: "integer",
              min: 1,
              max: 3_650,
              description: "Days without use (default: the plugin's setting)",
            },
            yes: { type: "boolean", description: "Remove them" },
            json: jsonOption,
          },
          async run({ options }) {
            const unusedDays = options["unused-days"] ?? (await boxState()).unusedDays;
            if (!options.yes) {
              const { boxes } = await scan();
              const now = Date.now();
              const removable = boxes.filter((box) => keepReason(box, now, unusedDays) === null);
              return {
                exitCode: 0,
                stdout: options.json
                  ? JSON.stringify({ removable })
                  : [
                      ...boxes.map((box) => boxLines(box, now, unusedDays)[0]),
                      `${removable.length} of ${boxes.length} would be removed. Add --yes to remove.`,
                    ].join("\n"),
              };
            }
            const run = await cleanBoxes(unusedDays);
            return {
              exitCode: run.failed.length === 0 ? 0 : 1,
              stdout: options.json
                ? JSON.stringify(run)
                : [
                    ...run.removed.map((box) => `removing ${box.environmentId} (${box.projectName} on ${box.hostName})`),
                    ...run.failed.map(({ box, message }) => `failed ${box.environmentId}: ${message}`),
                    `${run.removed.length} removed, ${run.failed.length} failed`,
                  ].join("\n"),
            };
          },
        }),
        prefer: cliCommand({
          summary: "Set how often a machine receives new threads",
          positionals: [
            { name: "machine", description: "Machine id (host_…) or exact name", required: true },
            {
              name: "preference",
              description: `One of: ${PREFERENCES.join(", ")}`,
              required: true,
            },
          ],
          options: { json: jsonOption },
          async run({ positionals, options }) {
            const preference = preferenceSchema.safeParse(positionals.preference);
            if (!preference.success) {
              throw new PluginCliError(`unknown preference '${positionals.preference}'`, {
                code: "invalid_preference",
                hint: `Use one of: ${PREFERENCES.join(", ")}.`,
              });
            }
            const hosts = await bb.sdk.hosts.list({ type: "persistent" });
            const wanted = normalizeName(positionals.machine);
            const byId = hosts.find((entry) => entry.id === positionals.machine);
            const byName = hosts.filter((entry) => normalizeName(entry.name) === wanted);
            const target = byId ?? (byName.length === 1 ? byName[0] : undefined);
            if (target === undefined) {
              throw new PluginCliError(
                byName.length > 1
                  ? `${byName.length} machines are named '${positionals.machine}'`
                  : `no persistent machine matches '${positionals.machine}'`,
                {
                  code: "unknown_machine",
                  hint: `Use an id: ${hosts.map((entry) => `${entry.id} (${entry.name})`).join(", ")}.`,
                },
              );
            }
            await writePreference(target.id, preference.data);
            return {
              exitCode: 0,
              stdout: options.json
                ? JSON.stringify({ hostId: target.id, preference: preference.data })
                : `${target.name} (${target.id}): ${PREFERENCE_LABEL[preference.data]}`,
            };
          },
        }),
      },
    }),
  );
}
