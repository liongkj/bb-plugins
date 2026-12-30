// Pure rules for starting a new-thread draft on the machine `bb balance pick`
// returns. app.tsx owns the composer, the RPC and the browser storage.

/**
 * What this plugin remembers about one draft in one project. `hostId` is the
 * machine it put the draft on, or null once the user picked one by hand.
 */
export type AutoPick = { hostId: string | null };
export const HAND_PICK: AutoPick = { hostId: null };

/**
 * The new-thread environment shapes, as far as these rules read them. The
 * SDK's environment type fits this one.
 */
export type DraftEnvironment =
  | { type: "reuse" }
  | { type: "project-default" }
  | { type: "host"; hostId?: string; workspace: { type: string; path?: string | null } }
  | { type: "provider"; environmentProviderId?: string; machine?: { type: "existing"; hostId: string } | { type: "new" } };

export function parseAutoPick(raw: string | null): AutoPick | null {
  try {
    const value: unknown = JSON.parse(raw ?? "null");
    if (typeof value !== "object" || value === null || !("hostId" in value)) return null;
    const { hostId } = value;
    return typeof hostId === "string" || hostId === null ? { hostId } : null;
  } catch {
    return null;
  }
}

/** The machine a new-thread environment runs on, or null when it names none. */
export function machineOf(environment: DraftEnvironment | undefined): string | null {
  if (environment?.type === "host") return environment.hostId ?? null;
  if (environment?.type === "provider" && environment.machine?.type === "existing") {
    return environment.machine.hostId;
  }
  return null;
}

/**
 * The same environment on another machine, or null when it cannot move: it
 * names no machine, or it points at a folder path that belongs to its machine.
 */
export function onMachine<E extends DraftEnvironment>(environment: E, hostId: string): E | null {
  if (environment.type === "host") {
    if (environment.hostId === undefined) return null;
    if (environment.workspace.type === "unmanaged" && environment.workspace.path) return null;
    return { ...environment, hostId };
  }
  if (environment.type === "provider" && environment.machine?.type === "existing") {
    return { ...environment, machine: { type: "existing", hostId } };
  }
  return null;
}

/** Only built-in project checkout/worktree selections need a missing source.
 * Never provision for a personal folder, custom provider, reuse, a new machine,
 * or an explicit unmanaged path. */
export function canPrepareCheckout(environment: DraftEnvironment | undefined): boolean {
  if (environment === undefined) return true;
  if (environment.type === "provider") {
    return environment.machine?.type === "existing" &&
      (environment.environmentProviderId === "project-checkout" || environment.environmentProviderId === "git-worktree");
  }
  return environment.type === "host" && environment.hostId !== undefined &&
    environment.workspace.type === "managed-worktree";
}

/** bb's project checkout on one machine. */
export type CheckoutEnvironment = {
  type: "provider";
  environmentProviderId: "project-checkout";
  machine: { type: "existing"; hostId: string };
  inputs: Record<string, never>;
};

export function checkoutOn(hostId: string): CheckoutEnvironment {
  return {
    type: "provider",
    environmentProviderId: "project-checkout",
    machine: { type: "existing", hostId },
    inputs: {},
  };
}

/** True when the draft is not where this plugin last put it. */
export function isHandPicked(recorded: AutoPick | null, machine: string): boolean {
  return recorded !== null && recorded.hostId !== machine;
}

function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, inner: unknown) =>
    typeof inner === "object" && inner !== null && !Array.isArray(inner)
      ? Object.fromEntries(Object.entries(inner).sort(([a], [b]) => a.localeCompare(b)))
      : inner,
  );
}

/** True when the draft's environment changed since the check started. */
export function environmentChanged(initial: DraftEnvironment, current: DraftEnvironment): boolean {
  return stableJson(current) !== stableJson(initial);
}

/** What to do once the pick returns. */
export type Placement<E> =
  | { kind: "leave" }
  /** Record the machine; `environment` is null when the draft is already on it. */
  | { kind: "place"; hostId: string; environment: E | null };

/**
 * `initial` is undefined when bb selected no environment, as for a project
 * with no checkout on bb's primary machine: then the draft gets the project
 * checkout on the chosen machine.
 */
export function placement<E extends DraftEnvironment>(
  initial: E | undefined,
  chosenHostId: string | null,
): Placement<E | CheckoutEnvironment> {
  if (chosenHostId === null) return { kind: "leave" };
  if (initial === undefined) return { kind: "place", hostId: chosenHostId, environment: checkoutOn(chosenHostId) };
  const before = machineOf(initial);
  if (before === null) return { kind: "leave" };
  if (chosenHostId === before) return { kind: "place", hostId: chosenHostId, environment: null };
  const environment = onMachine(initial, chosenHostId);
  return environment === null ? { kind: "leave" } : { kind: "place", hostId: chosenHostId, environment };
}
