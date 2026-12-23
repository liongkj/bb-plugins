import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  HAND_PICK,
  checkoutOn,
  environmentChanged,
  isHandPicked,
  machineOf,
  onMachine,
  parseAutoPick,
  placement,
  type DraftEnvironment,
} from "../lib/auto-pick.ts";

const SERVER = "host_server";
const M1 = "host_m1";
const PROJECT = "proj_a";

// The shape the new-thread composer reports for a project checkout.
const checkout = (hostId: string) =>
  ({
    type: "provider",
    environmentProviderId: "project-checkout",
    machine: { type: "existing", hostId },
    inputs: {},
  }) as const;

describe("machineOf", () => {
  test("reads the machine of a project checkout", () => {
    assert.equal(machineOf(checkout(M1)), M1);
  });

  test("reads the machine of a host environment", () => {
    assert.equal(machineOf({ type: "host", hostId: M1, workspace: { type: "personal" } }), M1);
  });

  test("is null when the environment names no machine", () => {
    assert.equal(machineOf(undefined), null);
    assert.equal(machineOf({ type: "project-default" }), null);
    assert.equal(machineOf({ type: "reuse" }), null);
    assert.equal(machineOf({ type: "host", workspace: { type: "personal" } }), null);
    assert.equal(machineOf({ type: "provider", machine: { type: "new" } }), null);
  });
});

describe("onMachine", () => {
  test("moves a project checkout and keeps its other fields", () => {
    assert.deepEqual(onMachine(checkout(SERVER), M1), checkout(M1));
  });

  test("moves a host environment with a managed worktree", () => {
    const environment: DraftEnvironment = {
      type: "host",
      hostId: SERVER,
      workspace: { type: "managed-worktree" },
    };
    assert.deepEqual(onMachine(environment, M1), { ...environment, hostId: M1 });
  });

  test("does not move a folder path that belongs to its machine", () => {
    const environment: DraftEnvironment = {
      type: "host",
      hostId: SERVER,
      workspace: { type: "unmanaged", path: "/tmp/repo" },
    };
    assert.equal(onMachine(environment, M1), null);
  });

  test("does not move an environment that names no machine", () => {
    assert.equal(onMachine({ type: "provider", machine: { type: "new" } }, M1), null);
    assert.equal(onMachine({ type: "project-default" }, M1), null);
  });
});

describe("parseAutoPick", () => {
  test("reads a machine record and a hand-pick record", () => {
    assert.deepEqual(parseAutoPick(JSON.stringify({ hostId: M1 })), { hostId: M1 });
    assert.deepEqual(parseAutoPick(JSON.stringify(HAND_PICK)), HAND_PICK);
  });

  test("is null for a missing, broken or partial record", () => {
    assert.equal(parseAutoPick(null), null);
    assert.equal(parseAutoPick("{not json"), null);
    assert.equal(parseAutoPick(JSON.stringify({ projectId: PROJECT })), null);
    assert.equal(parseAutoPick(JSON.stringify({ hostId: 7 })), null);
    assert.equal(parseAutoPick("42"), null);
  });
});

describe("isHandPicked", () => {
  test("a draft never placed is not hand-picked", () => {
    assert.equal(isHandPicked(null, SERVER), false);
  });

  test("a draft still where the plugin put it is not hand-picked", () => {
    assert.equal(isHandPicked({ hostId: M1 }, M1), false);
  });

  test("a draft moved off the plugin's machine is hand-picked", () => {
    assert.equal(isHandPicked({ hostId: M1 }, SERVER), true);
  });

  test("a recorded hand pick holds on every machine, the chosen one too", () => {
    assert.equal(isHandPicked(HAND_PICK, SERVER), true);
    assert.equal(isHandPicked(HAND_PICK, M1), true);
  });
});

describe("environmentChanged", () => {
  test("the same environment with its keys in another order is unchanged", () => {
    const reordered = {
      inputs: {},
      machine: { hostId: SERVER, type: "existing" },
      type: "provider",
      environmentProviderId: "project-checkout",
    } as const;
    assert.equal(environmentChanged(checkout(SERVER), reordered), false);
  });

  test("another machine is a change", () => {
    assert.equal(environmentChanged(checkout(SERVER), checkout(M1)), true);
  });

  test("an existing worktree on the same machine is a change", () => {
    assert.equal(environmentChanged(checkout(SERVER), { type: "reuse" }), true);
  });

});

describe("placement", () => {
  test("moves the draft to the chosen machine", () => {
    assert.deepEqual(placement(checkout(SERVER), M1), {
      kind: "place",
      hostId: M1,
      environment: checkout(M1),
    });
  });

  test("records without moving when the draft is already there", () => {
    assert.deepEqual(placement(checkout(M1), M1), { kind: "place", hostId: M1, environment: null });
  });

  test("gives a draft with no environment the checkout on the chosen machine", () => {
    assert.deepEqual(placement(undefined, M1), { kind: "place", hostId: M1, environment: checkoutOn(M1) });
    assert.deepEqual(placement(undefined, null), { kind: "leave" });
  });

  test("leaves the draft when no machine qualifies", () => {
    assert.deepEqual(placement(checkout(SERVER), null), { kind: "leave" });
  });

  test("leaves a draft that cannot move", () => {
    const environment: DraftEnvironment = {
      type: "host",
      hostId: SERVER,
      workspace: { type: "unmanaged", path: "/tmp/repo" },
    };
    assert.deepEqual(placement(environment, M1), { kind: "leave" });
  });
});
