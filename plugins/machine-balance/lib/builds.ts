// Remembers recent offloaded builds and the kept worktree each one ran in, so
// the next build of a project can go back to its installed packages and caches.
// Pure; server.ts reads and writes the records.
import { z } from "zod";
import type { Evaluation } from "./balance.ts";

/** Newest builds kept for each project on each machine. */
const KEEP_PER_BOX = 5;
/**
 * How much a machine with a reusable worktree gains. It wins unless another
 * machine has more than twice the room; an overloaded machine never wins.
 */
const WARM_WEIGHT = 2;

export const buildSchema = z.object({
  projectId: z.string(),
  hostId: z.string(),
  environmentId: z.string(),
  command: z.string(),
  exitCode: z.number().int(),
  seconds: z.number().nonnegative(),
  commit: z.string().nullable(),
  /** Folders worth reusing, relative to the worktree unless absolute. */
  caches: z.array(z.string()),
  finishedAt: z.number(),
});
export type Build = z.infer<typeof buildSchema>;

/** Newest first. Stored values are untrusted: a malformed list starts afresh. */
export const buildsSchema = z.array(buildSchema).catch([]);

export function addBuild(builds: readonly Build[], build: Build): Build[] {
  const counts = new Map<string, number>();
  return [build, ...builds].filter((entry) => {
    const key = `${entry.projectId} ${entry.hostId}`;
    const count = (counts.get(key) ?? 0) + 1;
    counts.set(key, count);
    return count <= KEEP_PER_BOX;
  });
}

/** A kept worktree for this project, as bb reports it now. */
export type BuildBox = { environmentId: string; hostId: string; busy: boolean };

export type Plan = {
  hostId: string | null;
  /** The worktree to reuse there; null when there is none. */
  box: BuildBox | null;
};

/** The machine for the next build: the most room, favouring one with a free box. */
export function planBuild(evaluations: readonly Evaluation[], boxes: readonly BuildBox[]): Plan {
  let best: { hostId: string; score: number; box: BuildBox | null } | null = null;
  for (const evaluation of evaluations) {
    if (evaluation.kind !== "eligible") continue;
    const onHost = boxes.filter((box) => box.hostId === evaluation.hostId);
    const box = onHost.find((entry) => !entry.busy) ?? onHost[0] ?? null;
    const score = evaluation.score * (box !== null && !box.busy ? WARM_WEIGHT : 1);
    if (best === null || score > best.score) best = { hostId: evaluation.hostId, score, box };
  }
  return best === null ? { hostId: null, box: null } : { hostId: best.hostId, box: best.box };
}
