// Machine Balance frontend: puts each new-thread draft on the least-busy
// machine, and a settings section with each machine's preference.
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { definePluginApp, useComposers, useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import {
  HAND_PICK,
  canPrepareCheckout,
  environmentChanged,
  isHandPicked,
  machineOf,
  parseAutoPick,
  placement,
  type AutoPick,
} from "@/lib/auto-pick";
import {
  PREFERENCES,
  PREFERENCE_LABEL,
  SKIP_LABEL,
  type Evaluation,
  type Preference,
  type RankResult,
} from "@/lib/balance";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { CLEANUP_LABEL, formatAge, formatBytes, keepReason, type BoxReport } from "@/lib/boxes";
import { cn } from "@/lib/utils";
import type { BOXES_CHANGED, BoxState, PREFERENCES_CHANGED, rpcContract } from "./server";

const CHANGED: typeof PREFERENCES_CHANGED = "preferences-changed";
const BOXES: typeof BOXES_CHANGED = "boxes-changed";
const REFRESH_MS = 5_000;
const SETTLE_MS = 300;

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));
const percent = (value: number) => `${Math.round(value * 100)}%`;

function skipSummary({ evaluations }: RankResult): string {
  if (evaluations.length === 0) return "No machines are enrolled.";
  return evaluations
    .map((evaluation) =>
      evaluation.kind === "skipped" ? `${evaluation.name}: ${SKIP_LABEL[evaluation.reason]}` : null,
    )
    .filter((line) => line !== null)
    .join(" · ");
}

// bb's root composer keeps one draft key across projects, so the record is per
// draft and project.
type Composer = ReturnType<typeof useComposers>[number];

const autoPickKey = (composerKey: string, projectId: string) =>
  `machine-balance:auto-pick:${composerKey}:${projectId}`;
const readAutoPick = (key: string) => parseAutoPick(localStorage.getItem(key));
function clearAutoPicks(composerKey: string) {
  const prefix = autoPickKey(composerKey, "");
  for (const key of Object.keys(localStorage)) if (key.startsWith(prefix)) localStorage.removeItem(key);
}
const writeAutoPick = (key: string, record: AutoPick) => localStorage.setItem(key, JSON.stringify(record));

/**
 * Puts a new-thread draft on the machine `bb balance pick` returns, once per
 * draft. A machine the user picked by hand stays picked until the draft is sent.
 * `sent` counts this draft's sends; each one starts a new cycle.
 */
function AutoBalanceComposer({
  composerKey,
  projectId,
  sent,
}: {
  composerKey: string;
  projectId: string;
  sent: number;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const composer = useComposers().find((candidate) => candidate.key === composerKey);
  const latest = useRef(composer);
  latest.current = composer;
  const selection = composer?.selection?.projectId === projectId ? composer.selection : null;
  const machine = machineOf(selection?.environment);
  // "none": bb selected no environment, as for a project with no checkout on
  // its primary machine.
  const slot = selection === null ? null : (machine ?? (selection.environment === undefined ? "none" : null));
  const storageKey = autoPickKey(composerKey, projectId);

  // `generation` drops a check whose draft is gone: sent, switched to another
  // project, or unmounted.
  const [retry, setRetry] = useState(0);
  const generation = useRef(0);
  const phase = useRef<"settling" | "checking" | "done">("settling");
  const checkingFrom = useRef<string | null>(null);

  useEffect(() => () => void generation.current++, []);

  useEffect(() => {
    if (sent === 0) return;
    generation.current++;
    phase.current = "settling";
  }, [sent]);

  // The composer reports provisional environments while it loads, and may
  // move from a fallback machine to a remembered one, so wait until it has
  // held still before reading it.
  useEffect(() => {
    if (slot === null) return;
    if (phase.current === "checking") {
      // Saved at once, so the pick survives navigating away mid-check.
      // A draft that started with none may just be finishing its load: the
      // result handler retries that case instead.
      const from = checkingFrom.current;
      if (from !== null && machine !== null && machine !== from) writeAutoPick(storageKey, HAND_PICK);
      return;
    }
    if (phase.current !== "settling") return;
    const timer = window.setTimeout(() => {
      const current = latest.current;
      if (current?.selection?.projectId !== projectId) return;
      const initial = current.selection.environment;
      const before = machineOf(initial);
      if (initial !== undefined && before === null) return;
      const recorded = readAutoPick(storageKey);
      if (before === null ? recorded?.hostId === null : isHandPicked(recorded, before)) {
        phase.current = "done";
        return;
      }
      phase.current = "checking";
      checkingFrom.current = before;
      const ownGeneration = generation.current;
      const stale = () => generation.current !== ownGeneration;
      const evaluation = canPrepareCheckout(initial)
        ? rpc.call("preparePlacement", { projectId })
        : rpc.call("evaluate", { projectId }).then((result) => ({ result, sync: null }));
      void evaluation
        .then(async ({ result, sync }) => {
          const now = latest.current;
          if (stale() || now === undefined) return;
          // The composer is between projects, or bb selected an environment
          // for a draft that had none: try again once it settles.
          if (
            now.selection?.projectId !== projectId ||
            (initial === undefined && now.selection.environment !== undefined)
          ) {
            phase.current = "settling";
            setRetry((value) => value + 1);
            return;
          }
          phase.current = "done";
          const environment = now.selection.environment;
          if (initial !== undefined && environment !== undefined && environmentChanged(initial, environment)) {
            writeAutoPick(storageKey, HAND_PICK);
            return;
          }
          // A picker is open mid-choice (Reuse before a worktree is chosen):
          // leave it, and check again next time the draft opens.
          if (environment === undefined && initial !== undefined) return;
          if (sync?.status === "synced") toast(`Project checkout prepared on ${sync.name}`);
          if (sync?.status === "failed") toast(`Could not prepare checkout on ${sync.name}; using existing machines`);
          const next = placement(initial, result.chosenHostId);
          if (next.kind === "leave") {
            // Remember where the draft stays, so a later change reads as a hand pick.
            if (before !== null) writeAutoPick(storageKey, { hostId: before });
            if (result.chosenHostId === null) {
              toast("No machine qualifies for balancing", { description: skipSummary(result) });
            }
            return;
          }
          if (next.environment === null) {
            writeAutoPick(storageKey, { hostId: next.hostId });
            return;
          }
          const settled = await now.setSelection({ environment: next.environment });
          if (stale()) return;
          if (settled.environment === undefined) {
            // bb has no usable environment for this draft on that machine.
            // Nothing else is selected yet, so putting it back undoes no pick.
            if (initial !== undefined) await now.setSelection({ environment: initial });
            if (before !== null) writeAutoPick(storageKey, { hostId: before });
            console.warn(`[machine-balance] ${next.hostId} could not take this draft; kept ${before ?? "none"}`);
            return;
          }
          const landed = machineOf(settled.environment);
          // Anything other than the requested machine was picked while bb settled.
          writeAutoPick(storageKey, landed === next.hostId ? { hostId: next.hostId } : HAND_PICK);
        })
        .catch((error: unknown) => {
          if (stale()) return;
          phase.current = "done";
          toast.error(`Machine Balance could not check machines: ${errorMessage(error)}`);
        });
    }, SETTLE_MS);
    return () => window.clearTimeout(timer);
  }, [slot, sent, retry, rpc, storageKey, projectId]);

  return null;
}

/**
 * Listens for sends here rather than in each composer: bb reports a send once
 * the thread exists, after the composer may have left the screen. A listener
 * follows its handle across projects. bb hands out a new handle when the
 * composer comes back on screen; the old listener stays, as its send may
 * still be pending.
 */
function AutoBalance() {
  const composers = useComposers();
  const subscriptions = useRef(new Map<Composer, () => void>());
  const [sends, setSends] = useState<ReadonlyMap<string, number>>(new Map());

  useEffect(() => {
    for (const composer of composers) {
      if (composer.scope.kind !== "new-thread") continue;
      if (subscriptions.current.has(composer)) continue;
      const composerKey = composer.key;
      subscriptions.current.set(
        composer,
        composer.onSubmitted(() => {
          // The draft may have visited other projects; none of their records
          // belong to the next draft.
          clearAutoPicks(composerKey);
          setSends((current) => new Map(current).set(composerKey, (current.get(composerKey) ?? 0) + 1));
        }),
      );
    }
  }, [composers]);

  useEffect(() => {
    const active = subscriptions.current;
    return () => {
      for (const dispose of active.values()) dispose();
      active.clear();
    };
  }, []);

  return (
    <>
      {composers.map((composer) =>
        composer.scope.kind === "new-thread" && composer.scope.projectId !== null ? (
          <AutoBalanceComposer
            key={`${composer.key}:${composer.scope.projectId}`}
            composerKey={composer.key}
            projectId={composer.scope.projectId}
            sent={sends.get(composer.key) ?? 0}
          />
        ) : null,
      )}
    </>
  );
}

function machineDetail(evaluation: Evaluation): string {
  const sample = evaluation.resources;
  if (sample === null) return "No reading";
  const parts = [`${sample.cpuCount} cores`];
  if (sample.cpuUtilization !== null) parts.push(`CPU ${percent(sample.cpuUtilization)} used`);
  if (sample.totalMemoryBytes > 0) {
    parts.push(`${percent(sample.availableMemoryBytes / sample.totalMemoryBytes)} memory free`);
  }
  if (sample.memoryPressure !== null && sample.memoryPressure !== "normal") {
    parts.push(`${sample.memoryPressure} memory pressure`);
  }
  if (sample.freeDiskBytes !== null) parts.push(`${Math.round(sample.freeDiskBytes / 1024 ** 3)} GB disk free`);
  return parts.join(" · ");
}

function MachineRow({
  evaluation,
  chosen,
  onPreference,
}: {
  evaluation: Evaluation;
  chosen: boolean;
  onPreference: (preference: Preference) => void;
}) {
  return (
    <li className="flex items-center gap-3 px-4 py-3">
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span className="truncate text-sm font-medium text-foreground">{evaluation.name}</span>
          {chosen ? (
            <span className="shrink-0 rounded-full bg-primary/10 px-2 py-0.5 text-xs font-medium text-primary">
              Chosen now
            </span>
          ) : null}
        </div>
        <p className="truncate text-xs text-muted-foreground">
          {machineDetail(evaluation)}
          {" · "}
          <span className={cn(evaluation.kind === "skipped" && "text-foreground")}>
            {evaluation.kind === "eligible"
              ? `Score ${evaluation.score.toFixed(1)}`
              : `Skipped: ${SKIP_LABEL[evaluation.reason]}`}
          </span>
        </p>
      </div>
      <Select
        value={evaluation.preference}
        onValueChange={(value) => {
          const preference = PREFERENCES.find((candidate) => candidate === value);
          if (preference !== undefined) onPreference(preference);
        }}
      >
        <SelectTrigger className="w-36 shrink-0" aria-label={`${evaluation.name} preference`}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent align="end">
          {PREFERENCES.map((preference) => (
            <SelectItem key={preference} value={preference}>
              {PREFERENCE_LABEL[preference]}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </li>
  );
}

function BalanceSettings() {
  const rpc = useRpc<typeof rpcContract>();
  const [result, setResult] = useState<RankResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const latestRequest = useRef(0);

  // Only the newest request may apply, so a poll that started before a
  // preference change cannot restore the old preference and winner.
  const refresh = useCallback(() => {
    const request = ++latestRequest.current;
    return rpc.call("evaluate", { projectId: null }).then(
      (next) => {
        if (request !== latestRequest.current) return;
        setResult(next);
        setError(null);
      },
      (cause: unknown) => {
        if (request === latestRequest.current) setError(errorMessage(cause));
      },
    );
  }, [rpc]);

  // The next poll starts only after the current one settles, so a slow probe
  // is never superseded by the poll that follows it.
  useEffect(() => {
    let timer: number | undefined;
    let stopped = false;
    const poll = () => {
      void refresh().finally(() => {
        if (!stopped) timer = window.setTimeout(poll, REFRESH_MS);
      });
    };
    poll();
    return () => {
      stopped = true;
      window.clearTimeout(timer);
    };
  }, [refresh]);
  useRealtime(CHANGED, refresh);

  const setPreference = (hostId: string, preference: Preference) => {
    setResult((current) =>
      current === null
        ? current
        : {
            ...current,
            evaluations: current.evaluations.map((evaluation) =>
              evaluation.hostId === hostId ? { ...evaluation, preference } : evaluation,
            ),
          },
    );
    rpc.call("setPreference", { hostId, preference }).then(refresh, (cause: unknown) => {
      setError(errorMessage(cause));
      refresh();
    });
  };

  const chosen = result?.evaluations.find((evaluation) => evaluation.hostId === result.chosenHostId);
  return (
    <div className="flex flex-col gap-3">
      <p className="text-sm text-muted-foreground">
        {result === null
          ? "Checking machines…"
          : chosen === undefined
            ? "No machine qualifies right now; choose a machine yourself."
            : `A new thread would start on ${chosen.name}.`}{" "}
        Missing project checkouts are skipped by default; enable automatic preparation in this plugin’s settings.
      </p>
      {error === null ? null : (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {result === null || result.evaluations.length === 0 ? (
        <div
          role="status"
          className="rounded-lg border border-dashed border-border px-4 py-6 text-center text-sm text-muted-foreground"
        >
          {result === null ? "Loading…" : "No persistent machines are enrolled."}
        </div>
      ) : (
        <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-card">
          {result.evaluations.map((evaluation) => (
            <MachineRow
              key={evaluation.hostId}
              evaluation={evaluation}
              chosen={evaluation.hostId === result.chosenHostId}
              onPreference={(preference) => setPreference(evaluation.hostId, preference)}
            />
          ))}
        </ul>
      )}
    </div>
  );
}

const SHOWN_ARTIFACTS = 4;

function BoxRow({ box, unusedDays }: { box: BoxReport; unusedDays: number }) {
  const now = Date.now();
  const kept = keepReason(box, now, unusedDays);
  const artifacts = box.measure?.artifacts ?? [];
  const more = artifacts.length - SHOWN_ARTIFACTS;
  return (
    <li className="flex flex-col gap-1 px-4 py-3">
      <div className="flex items-baseline justify-between gap-3">
        <span className="truncate text-sm font-medium text-foreground">
          {box.projectName} on {box.hostName}
        </span>
        <span className="shrink-0 text-sm tabular-nums text-foreground">
          {box.measure === null ? "Size unknown" : formatBytes(box.measure.sizeBytes)}
        </span>
      </div>
      <p className="text-xs text-muted-foreground">
        Used {formatAge(box.lastUsedAt, now)}
        {" · "}
        {kept === null ? "Unused, can be removed" : `Kept: ${kept}`}
      </p>
      {artifacts.length === 0 ? null : (
        <p className="break-words text-xs text-muted-foreground">
          {artifacts
            .slice(0, SHOWN_ARTIFACTS)
            .map((artifact) => `${artifact.path} ${formatBytes(artifact.sizeBytes)}`)
            .join(" · ")}
          {more > 0 ? ` · ${more} more` : ""}
        </p>
      )}
    </li>
  );
}

function BuildBoxes() {
  const rpc = useRpc<typeof rpcContract>();
  const [state, setState] = useState<BoxState | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(() => {
    rpc.call("buildBoxes", null).then(
      (next) => {
        setState(next);
        setError(null);
      },
      (cause: unknown) => setError(errorMessage(cause)),
    );
  }, [rpc]);
  useEffect(refresh, [refresh]);
  useRealtime(BOXES, refresh);

  const scanNow = () => {
    rpc.call("scanBuildBoxes", null).then(refresh, (cause: unknown) => setError(errorMessage(cause)));
  };

  const boxes = state?.scan?.boxes ?? [];
  const disks = new Map(
    boxes.flatMap((box) => (box.measure === null ? [] : [[box.hostName, box.measure.disk] as const])),
  );
  const last = state?.lastCleanup ?? null;
  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-start justify-between gap-3">
        <div className="text-sm text-muted-foreground">
          {state === null ? null : (
            <p>
              Cleanup: {CLEANUP_LABEL[state.schedule]}
              {state.schedule === "off" ? "" : ` at 03:00, after ${state.unusedDays} days without use`}.
              {last === null
                ? ""
                : ` Last run ${formatAge(last.at, Date.now())}: ${last.removed.length} removed${last.failed.length === 0 ? "" : `, ${last.failed.length} failed`}.`}
            </p>
          )}
          {[...disks].map(([name, disk]) => (
            <p key={name}>
              {name}: {formatBytes(disk.freeBytes)} free of {formatBytes(disk.totalBytes)}
            </p>
          ))}
        </div>
        <button
          type="button"
          className="shrink-0 rounded-md border border-border px-3 py-1.5 text-sm text-foreground hover:bg-accent disabled:opacity-50"
          disabled={state === null || state.scanning}
          onClick={scanNow}
        >
          {state?.scanning ? "Scanning…" : "Scan now"}
        </button>
      </div>
      {error === null ? null : (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {state === null || boxes.length === 0 ? (
        <div
          role="status"
          className="rounded-lg border border-dashed border-border px-4 py-6 text-center text-sm text-muted-foreground"
        >
          {state === null ? "Loading…" : state.scan === null ? "Not scanned yet." : "No build boxes."}
        </div>
      ) : (
        <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-card">
          {boxes.map((box) => (
            <BoxRow key={box.environmentId} box={box} unusedDays={state.unusedDays} />
          ))}
        </ul>
      )}
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.experimental_appOverlay({ id: "auto-balance", component: AutoBalance });
  app.slots.settingsSection({
    id: "machines",
    title: "Machines",
    description:
      "New threads start on the machine with the most free CPU and memory, weighted by each machine's preference. Machines short of memory or disk are skipped.",
    component: BalanceSettings,
  });
  app.slots.settingsSection({
    id: "build-boxes",
    title: "Build boxes",
    description:
      "Worktrees kept between offloaded builds, so packages and caches are reused. Checked every hour. Choose when unused ones are removed in this plugin's settings.",
    component: BuildBoxes,
  });
});
