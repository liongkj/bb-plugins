// When an overloaded machine is worth a notification. Pure, so the timing is
// tested without a clock; server.ts reads the machines and sends the messages.
import { z } from "zod";
import {
  SKIP_LABEL,
  overloadReason,
  type HostResources,
  type Limits,
  type OverloadReason,
} from "./balance.ts";

const REASONS = [
  "cpu-full",
  "memory-full",
  "memory-pressure",
  "disk-full",
] as const satisfies readonly OverloadReason[];

const alertStateSchema = z.object({
  /** What is wrong now; null while the machine has room. */
  reason: z.enum(REASONS).nullable(),
  /** When the machine last changed between overloaded and not. */
  since: z.number(),
  /** An overload notification went out and no recovery has followed it. */
  open: z.boolean(),
  /** When the last overload notification went out; null before the first. */
  alertedAt: z.number().nullable(),
});
export type AlertState = z.infer<typeof alertStateSchema>;

/** By host id. Stored values are untrusted: a malformed record starts afresh. */
export const alertStatesSchema = z.record(z.string(), alertStateSchema).catch({});
export type AlertStates = z.infer<typeof alertStatesSchema>;

/** The state after one reading. A changed reason does not restart the clock. */
export function observe(
  previous: AlertState | null,
  resources: HostResources,
  limits: Limits,
  now: number,
): AlertState | null {
  const reason = overloadReason(resources, limits);
  // Nothing wrong and nothing sent: there is no history worth keeping.
  if (reason === null && (previous === null || previous.alertedAt === null)) return null;
  const changed = previous === null || (previous.reason === null) !== (reason === null);
  return {
    reason,
    since: changed ? now : previous.since,
    open: previous?.open ?? false,
    alertedAt: previous?.alertedAt ?? null,
  };
}

const gigabytes = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GB`;

function describe(resources: HostResources): string {
  const parts = [`${gigabytes(resources.availableMemoryBytes)} memory free`];
  if (resources.cpuUtilization !== null) {
    parts.push(`CPU ${Math.round(resources.cpuUtilization * 100)}%`);
  }
  if (resources.freeDiskBytes !== null) parts.push(`${gigabytes(resources.freeDiskBytes)} disk free`);
  return parts.join(", ");
}

export type Alert = { title: string; body: string; next: AlertState };

/** The notification due now, with the state to keep once it is sent, or null. */
export function nextAlert(
  state: AlertState | null,
  name: string,
  resources: HostResources,
  now: number,
  timing: { afterMs: number; cooldownMs: number },
): Alert | null {
  // Both directions must hold, so one odd reading sends nothing.
  if (state === null || now - state.since < timing.afterMs) return null;
  if (state.reason === null) {
    if (!state.open) return null;
    return {
      title: `${name} has recovered`,
      body: describe(resources),
      next: { ...state, open: false },
    };
  }
  if (state.open) return null;
  if (state.alertedAt !== null && now - state.alertedAt < timing.cooldownMs) return null;
  return {
    title: `${name}: ${SKIP_LABEL[state.reason]}`,
    body: `${describe(resources)}. Machine Balance skips it until it recovers.`,
    next: { ...state, open: true, alertedAt: now },
  };
}
