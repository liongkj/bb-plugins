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
import { OFFLOAD_INSTRUCTIONS } from "./lib/instructions.ts";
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

export const rpcContract = defineRpcContract({
  evaluate: {
    input: z.object({ projectId: z.string().min(1).nullable() }).strict(),
    output: rankResultSchema,
  },
  setPreference: {
    input: z.object({ hostId: z.string().min(1), preference: preferenceSchema }).strict(),
    output: z.object({ hostId: z.string(), preference: preferenceSchema }),
  },
});

/** Realtime channel the settings section refetches on. */
export const PREFERENCES_CHANGED = "preferences-changed";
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
    agentOffload: {
      type: "boolean",
      label: "Tell agents to run heavy work in a child thread on the machine with the most room",
      default: true,
    },
  });

  // bb asks for instructions synchronously, so the setting is kept at hand.
  let { agentOffload } = await settings.get();
  settings.onChange((next) => {
    agentOffload = next.agentOffload;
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

  /** Host ids holding a source of a standard project; null when every host qualifies. */
  async function projectHostIds(
    projectId: string | null,
    signal?: AbortSignal,
  ): Promise<Set<string> | null> {
    if (projectId === null) return null;
    const project = await bb.sdk.projects.get({ projectId, signal });
    if (project.kind !== "standard") return null;
    return new Set(project.sources.map((source) => source.hostId));
  }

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

  async function evaluate(projectId: string | null, signal?: AbortSignal): Promise<RankResult> {
    const [hosts, sourceHostIds, preferences, limitsFor] = await Promise.all([
      bb.sdk.hosts.list({ type: "persistent", signal }),
      projectHostIds(projectId, signal),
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
        if (sourceHostIds !== null && !sourceHostIds.has(entry.id)) {
          return { ...machine, kind: "unavailable", reason: "no-project-source" };
        }
        if (entry.status !== "connected") {
          return { ...machine, kind: "unavailable", reason: "offline" };
        }
        const sample = await probe(entry.id, signal);
        return sample === null
          ? { ...machine, kind: "unavailable", reason: "probe-failed" }
          : { ...machine, kind: "probed", ...sample, limits: limitsFor(entry.id) };
      }),
    );
    return rank(candidates, Date.now());
  }

  async function persistentHost(hostId: string) {
    const hosts = await bb.sdk.hosts.list({ type: "persistent" });
    return hosts.find((entry) => entry.id === hostId) ?? null;
  }

  bb.rpc.register(rpcContract, {
    evaluate: ({ projectId }, { experimental_signal }) => evaluate(projectId, experimental_signal),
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

  /** The project's build boxes that exist now; a deleted one simply drops out. */
  async function buildBoxes(projectId: string, signal?: AbortSignal): Promise<BuildBox[]> {
    const environments = await bb.sdk.environments.list({ projectId, status: "ready", signal });
    return Promise.all(
      environments
        .filter((entry) => entry.isWorktree && entry.name === BUILD_BOX_NAME)
        .map(async (entry) => {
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
          options: { project: projectOption, json: jsonOption },
          async run({ options }, ctx) {
            const result = await evaluateForCli(options.project, ctx.signal);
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
          options: { project: { ...projectOption, required: true }, json: jsonOption },
          async run({ options }, ctx) {
            const [result, boxes, builds] = await Promise.all([
              evaluateForCli(options.project, ctx.signal),
              buildBoxes(options.project, ctx.signal),
              readBuilds(),
            ]);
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
