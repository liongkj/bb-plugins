// What each build box uses, when it was last used, and which ones a cleanup may
// remove. Pure; server.ts collects the readings and does the removing.
import { z } from "zod";

export const boxMeasureSchema = z.object({
  sizeBytes: z.number().min(0),
  /** Folders git ignores: installed packages, caches and build output. Largest first. */
  artifacts: z.array(z.object({ path: z.string(), sizeBytes: z.number().min(0) })),
  artifactBytes: z.number().min(0),
  /** Newest checkout or change at the top of an artifact folder; null when unknown. */
  touchedAt: z.number().nullable(),
  changedFiles: z.number().int().min(0),
  /** Commits that no branch, remote or tag holds. */
  unsavedCommits: z.number().int().min(0),
  disk: z.object({ freeBytes: z.number().min(0), totalBytes: z.number().min(0) }),
});
export type BoxMeasure = z.infer<typeof boxMeasureSchema>;

export const boxReportSchema = z.object({
  environmentId: z.string(),
  projectId: z.string(),
  projectName: z.string(),
  hostId: z.string(),
  hostName: z.string(),
  lastUsedAt: z.number(),
  /** Threads not archived yet. bb refuses to delete a worktree that has one. */
  openThreads: z.number().int().min(0),
  /** Null when the machine was offline or could not read the box. */
  measure: boxMeasureSchema.nullable(),
});
export type BoxReport = z.infer<typeof boxReportSchema>;

export const boxScanSchema = z.object({ scannedAt: z.number(), boxes: z.array(boxReportSchema) });
export type BoxScan = z.infer<typeof boxScanSchema>;

export const cleanupRunSchema = z.object({
  at: z.number(),
  removed: z.array(boxReportSchema),
  failed: z.array(z.object({ box: boxReportSchema, message: z.string() })),
});
export type CleanupRun = z.infer<typeof cleanupRunSchema>;

export const CLEANUP_SCHEDULES = ["off", "daily", "weekly", "monthly"] as const;
export type CleanupSchedule = (typeof CLEANUP_SCHEDULES)[number];
export const CLEANUP_LABEL: Record<CleanupSchedule, string> = {
  off: "Off",
  daily: "Every day",
  weekly: "Every Monday",
  monthly: "On the 1st of each month",
};

/** Whether the nightly run cleans up on this date, in the server's time zone. */
export function isCleanupDay(schedule: CleanupSchedule, date: Date): boolean {
  switch (schedule) {
    case "off":
      return false;
    case "daily":
      return true;
    case "weekly":
      return date.getDay() === 1;
    case "monthly":
      return date.getDate() === 1;
  }
}

export const DAY_MS = 86_400_000;
const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;

/** Why a cleanup leaves this box alone; null when it may be removed. */
export function keepReason(box: BoxReport, now: number, unusedDays: number): string | null {
  if (box.openThreads > 0) return plural(box.openThreads, "open thread");
  if (box.measure === null) return "could not be checked";
  if (box.measure.changedFiles > 0) return plural(box.measure.changedFiles, "uncommitted file");
  if (box.measure.unsavedCommits > 0) return `${plural(box.measure.unsavedCommits, "commit")} on no branch`;
  if (now - box.lastUsedAt < unusedDays * DAY_MS) return `used in the last ${plural(unusedDays, "day")}`;
  return null;
}

export function formatBytes(bytes: number): string {
  const gib = bytes / 1024 ** 3;
  return gib >= 1 ? `${gib.toFixed(1)} GB` : `${Math.round(bytes / 1024 ** 2)} MB`;
}

export function formatAge(at: number, now: number): string {
  const minutes = Math.max(0, Math.floor((now - at) / 60_000));
  if (minutes < 60) return minutes === 0 ? "just now" : `${plural(minutes, "minute")} ago`;
  if (minutes < 1_440) return `${plural(Math.floor(minutes / 60), "hour")} ago`;
  return `${plural(Math.floor(minutes / 1_440), "day")} ago`;
}
