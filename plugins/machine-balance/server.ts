// Machine Balance: picks the least-loaded connected machine for a new thread
// with T3 Code's rule (lib/balance.ts). Each machine reports its own load
// through the bb.host entry (host.ts); this server ranks them for the app's
// command and settings section and for the `bb balance` CLI.
import {
  PluginCliError,
  cliCommand,
  defineCli,
  defineRpcContract,
  experimental_PluginRpcRefusal,
  type BbPluginApi,
} from "@get-bb/plugin-sdk";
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
  type Preference,
  type RankResult,
} from "./lib/balance.ts";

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

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));
const percent = (value: number) => `${(value * 100).toFixed(1)}%`;
const normalizeName = (name: string) => name.toLowerCase().replace(/[‘’]/g, "'").trim();

export default function plugin(bb: BbPluginApi) {
  const host = bb.hosts.experimental_client({ contract: hostContract });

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

  async function evaluate(projectId: string | null, signal?: AbortSignal): Promise<RankResult> {
    const [hosts, sourceHostIds, preferences] = await Promise.all([
      bb.sdk.hosts.list({ type: "persistent", signal }),
      projectHostIds(projectId, signal),
      readPreferences(),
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
          : { ...machine, kind: "probed", ...sample };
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
          : percent(sample.availableMemoryBytes / sample.totalMemoryBytes),
        outcome(evaluation),
      ];
    });
    const header = [" ", "MACHINE", "ID", "PREFERENCE", "CORES", "CPU USED", "MEM FREE", "SCORE"];
    const widths = header.map((title, column) =>
      Math.max(title.length, ...rows.map((row) => row[column].length)),
    );
    const rightAligned = new Set([4, 5, 6]);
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
        "Scores each connected persistent machine as preference weight × cores × idle CPU × free memory, the same rule as T3 Code's load balancing.",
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
