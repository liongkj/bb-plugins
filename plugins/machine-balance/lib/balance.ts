// T3 Code's load-balancing rule (packages/client-runtime/src/load-balancing.ts),
// ported without framework imports so the server, CLI, app and tests share it.
// This fork adds memory pressure, swap and disk readings and per-machine limits.

/**
 * How hard the kernel is working to find memory. Swap in use is not a sign of
 * this on its own: an idle machine can keep cold pages swapped out for days.
 */
export const MEMORY_PRESSURES = ["normal", "warning", "critical"] as const;
export type MemoryPressure = (typeof MEMORY_PRESSURES)[number];

/** One host sample, the same shape as T3's HostResourcesSnapshot. */
export type HostResources = {
  sampledAt: number;
  cpuUtilization: number | null;
  cpuCount: number;
  availableMemoryBytes: number;
  totalMemoryBytes: number;
  /** null when the platform does not report it. */
  memoryPressure: MemoryPressure | null;
  swapUsedBytes: number | null;
  swapTotalBytes: number | null;
  /** Free space on the volume holding the home directory; null when unreadable. */
  freeDiskBytes: number | null;
};

/** The room a machine must keep free to receive a new thread. */
export type Limits = { minFreeMemoryBytes: number; minFreeDiskBytes: number };

export const PREFERENCES = ["prefer", "normal", "less-often", "manual-only"] as const;
export type Preference = (typeof PREFERENCES)[number];
export const DEFAULT_PREFERENCE: Preference = "normal";

/** T3's four settings values; the score scales linearly with the weight. */
export const WEIGHT: Record<Preference, number> = {
  prefer: 100,
  normal: 50,
  "less-often": 25,
  "manual-only": 0,
};

export const PREFERENCE_LABEL: Record<Preference, string> = {
  prefer: "Prefer",
  normal: "Normal",
  "less-often": "Less often",
  "manual-only": "Manual only",
};

export const SKIP_REASONS = [
  "offline",
  "no-project-source",
  "manual-only",
  "probe-failed",
  "stale",
  "cpu-full",
  "memory-full",
  "memory-pressure",
  "disk-full",
] as const;
export type SkipReason = (typeof SKIP_REASONS)[number];

export const SKIP_LABEL: Record<SkipReason, string> = {
  offline: "offline",
  "no-project-source": "no source for this project",
  "manual-only": "manual only",
  "probe-failed": "resource check failed",
  stale: "reading too old",
  "cpu-full": "CPU full",
  "memory-full": "low on memory",
  "memory-pressure": "memory pressure",
  "disk-full": "low on disk",
};

/** Reasons the server decides before any resource sample exists. */
export type UnavailableReason = Extract<
  SkipReason,
  "offline" | "no-project-source" | "probe-failed"
>;

/** Reasons that mean the machine itself is overloaded; these raise alerts. */
export type OverloadReason = Extract<
  SkipReason,
  "cpu-full" | "memory-full" | "memory-pressure" | "disk-full"
>;

type Machine = { hostId: string; name: string; preference: Preference };

export type Candidate = Machine &
  (
    | {
        kind: "probed";
        resources: HostResources;
        /** Server receive time, so clocks on different machines never compare. */
        receivedAt: number;
        limits: Limits;
      }
    | { kind: "unavailable"; reason: UnavailableReason }
  );

export type Evaluation = Machine & {
  /** The sample the decision used, kept for display; null when none exists. */
  resources: HostResources | null;
} & ({ kind: "eligible"; score: number } | { kind: "skipped"; reason: SkipReason });

export type RankResult = { chosenHostId: string | null; evaluations: Evaluation[] };

const MAX_SAMPLE_AGE_MS = 15_000;
const MAX_CLOCK_SKEW_MS = 5_000;
const CPU_FULL = 0.95;
const MEMORY_FULL = 0.05;
/** A machine under warning pressure still qualifies, at half its score. */
const WARNING_FACTOR = 0.5;

/**
 * Why a machine has no room for more work, or null. New-thread picks and
 * alerts share this rule, so a machine is never skipped for load without it
 * also counting towards an alert.
 */
export function overloadReason(resources: HostResources, limits: Limits): OverloadReason | null {
  if (resources.memoryPressure === "critical") return "memory-pressure";
  if (
    resources.totalMemoryBytes > 0 &&
    (resources.availableMemoryBytes / resources.totalMemoryBytes <= MEMORY_FULL ||
      resources.availableMemoryBytes < limits.minFreeMemoryBytes)
  ) {
    return "memory-full";
  }
  if (resources.freeDiskBytes !== null && resources.freeDiskBytes < limits.minFreeDiskBytes) {
    return "disk-full";
  }
  if (resources.cpuUtilization !== null && resources.cpuUtilization >= CPU_FULL) return "cpu-full";
  return null;
}

function evaluate(candidate: Candidate, now: number): Evaluation {
  const { hostId, name, preference } = candidate;
  const machine = { hostId, name, preference };
  if (candidate.kind === "unavailable") {
    return { ...machine, resources: null, kind: "skipped", reason: candidate.reason };
  }
  const { resources, receivedAt } = candidate;
  const skip = (reason: SkipReason): Evaluation => ({
    ...machine,
    resources,
    kind: "skipped",
    reason,
  });
  const weight = WEIGHT[preference];
  if (weight <= 0) return skip("manual-only");
  if (now - receivedAt > MAX_SAMPLE_AGE_MS || receivedAt > now + MAX_CLOCK_SKEW_MS) {
    return skip("stale");
  }
  // T3 skips a sample with no CPU reading or no cores/memory; neither is a
  // usable measurement, so both read as a failed probe.
  if (
    resources.cpuUtilization === null ||
    resources.totalMemoryBytes <= 0 ||
    resources.cpuCount <= 0
  ) {
    return skip("probe-failed");
  }
  const overload = overloadReason(resources, candidate.limits);
  if (overload !== null) return skip(overload);
  const memoryAvailable = resources.availableMemoryBytes / resources.totalMemoryBytes;
  const pressure = resources.memoryPressure === "warning" ? WARNING_FACTOR : 1;
  const score =
    weight * resources.cpuCount * (1 - resources.cpuUtilization) * memoryAvailable * pressure;
  return { ...machine, resources, kind: "eligible", score };
}

/** Scores every candidate; the strictly highest score wins, so a tie keeps the first. */
export function rank(candidates: readonly Candidate[], now: number): RankResult {
  const evaluations = candidates.map((candidate) => evaluate(candidate, now));
  let chosenHostId: string | null = null;
  let bestScore = 0;
  for (const evaluation of evaluations) {
    if (evaluation.kind === "eligible" && evaluation.score > bestScore) {
      chosenHostId = evaluation.hostId;
      bestScore = evaluation.score;
    }
  }
  return { chosenHostId, evaluations };
}
