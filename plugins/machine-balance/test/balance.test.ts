import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { rank, type Candidate, type HostResources, type Limits, type Preference } from "../lib/balance.ts";

const NOW = 1_000_000;
const GIB = 1024 ** 3;

function resources(overrides: Partial<HostResources> = {}): HostResources {
  return {
    sampledAt: NOW,
    cpuUtilization: 0.1,
    cpuCount: 8,
    availableMemoryBytes: 8 * GIB,
    totalMemoryBytes: 16 * GIB,
    memoryPressure: "normal",
    swapUsedBytes: 0,
    swapTotalBytes: 0,
    freeDiskBytes: 100 * GIB,
    ...overrides,
  };
}

function probed(
  hostId: string,
  sample: HostResources,
  preference: Preference = "normal",
  receivedAt = NOW,
  limits: Limits = { minFreeMemoryBytes: 0, minFreeDiskBytes: 0 },
): Candidate {
  return { hostId, name: hostId, preference, kind: "probed", resources: sample, receivedAt, limits };
}

// Two example machines: an 18-core server and a 10-core M1.
const server = (preference: Preference) =>
  probed(
    "host_server",
    resources({
      cpuCount: 18,
      cpuUtilization: 0.076,
      availableMemoryBytes: 0.85 * 48 * GIB,
      totalMemoryBytes: 48 * GIB,
    }),
    preference,
  );
const m1 = (preference: Preference) =>
  probed(
    "host_m1",
    resources({
      cpuCount: 10,
      cpuUtilization: 0.11,
      availableMemoryBytes: 0.8 * 16 * GIB,
      totalMemoryBytes: 16 * GIB,
    }),
    preference,
  );

function reasonFor(candidate: Candidate): string | null {
  const [evaluation] = rank([candidate], NOW).evaluations;
  return evaluation.kind === "skipped" ? evaluation.reason : null;
}

describe("rank", () => {
  test("picks the server at Normal/Normal and scores weight × cores × idle CPU × free memory", () => {
    const result = rank([server("normal"), m1("normal")], NOW);
    assert.equal(result.chosenHostId, "host_server");
    const scores = result.evaluations.map((e) => (e.kind === "eligible" ? e.score : null));
    assert.ok(Math.abs(scores[0]! - 50 * 18 * 0.924 * 0.85) < 1e-6);
    assert.ok(Math.abs(scores[1]! - 50 * 10 * 0.89 * 0.8) < 1e-6);
  });

  test("picks the M1 when the server is Less often and the M1 is Prefer", () => {
    assert.equal(rank([server("less-often"), m1("prefer")], NOW).chosenHostId, "host_m1");
  });

  test("a tie keeps the first candidate", () => {
    const sample = resources();
    assert.equal(rank([probed("a", sample), probed("b", sample)], NOW).chosenHostId, "a");
    assert.equal(rank([probed("b", sample), probed("a", sample)], NOW).chosenHostId, "b");
  });

  test("chooses nothing when every candidate is skipped", () => {
    const result = rank(
      [
        { hostId: "a", name: "a", preference: "normal", kind: "unavailable", reason: "offline" },
        probed("b", resources(), "manual-only"),
        probed("c", resources({ cpuUtilization: 0.99 })),
      ],
      NOW,
    );
    assert.equal(result.chosenHostId, null);
    assert.deepEqual(
      result.evaluations.map((e) => e.kind),
      ["skipped", "skipped", "skipped"],
    );
  });

  test("chooses nothing with no candidates", () => {
    assert.deepEqual(rank([], NOW), { chosenHostId: null, evaluations: [] });
  });

  test("a skipped machine never wins over a lower-scoring eligible one", () => {
    const big = probed("big", resources({ cpuCount: 64, cpuUtilization: 0.97 }));
    const small = probed("small", resources({ cpuCount: 2 }));
    assert.equal(rank([big, small], NOW).chosenHostId, "small");
  });

  describe("skip reasons", () => {
    for (const reason of ["offline", "no-project-source", "probe-failed"] as const) {
      test(`passes through ${reason}`, () => {
        assert.equal(
          reasonFor({ hostId: "a", name: "a", preference: "prefer", kind: "unavailable", reason }),
          reason,
        );
      });
    }

    test("manual-only has weight 0 and is skipped even when idle", () => {
      assert.equal(reasonFor(probed("a", resources({ cpuUtilization: 0 }), "manual-only")), "manual-only");
    });

    test("stale: received more than 15s ago, or more than 5s in the future", () => {
      assert.equal(reasonFor(probed("a", resources(), "normal", NOW - 15_001)), "stale");
      assert.equal(reasonFor(probed("a", resources(), "normal", NOW + 5_001)), "stale");
      assert.equal(reasonFor(probed("a", resources(), "normal", NOW - 15_000)), null);
      assert.equal(reasonFor(probed("a", resources(), "normal", NOW + 5_000)), null);
    });

    test("stale uses the receive time, not the host clock", () => {
      assert.equal(reasonFor(probed("a", resources({ sampledAt: NOW - 3_600_000 }))), null);
    });

    test("cpu-full at 95% or more", () => {
      assert.equal(reasonFor(probed("a", resources({ cpuUtilization: 0.95 }))), "cpu-full");
      assert.equal(reasonFor(probed("a", resources({ cpuUtilization: 0.949 }))), null);
    });

    test("memory-full at 5% free or less", () => {
      const sample = (available: number) =>
        resources({ availableMemoryBytes: available, totalMemoryBytes: 100 });
      assert.equal(reasonFor(probed("a", sample(5))), "memory-full");
      assert.equal(reasonFor(probed("a", sample(6))), null);
    });

    test("memory-full below the machine's own minimum, however large the machine", () => {
      const limits = { minFreeMemoryBytes: 8 * GIB, minFreeDiskBytes: 0 };
      const sample = (free: number) =>
        resources({ availableMemoryBytes: free, totalMemoryBytes: 64 * GIB });
      assert.equal(reasonFor(probed("a", sample(8 * GIB - 1), "prefer", NOW, limits)), "memory-full");
      assert.equal(reasonFor(probed("a", sample(8 * GIB), "prefer", NOW, limits)), null);
    });

    test("disk-full below the minimum; an unreadable disk does not skip", () => {
      const limits = { minFreeMemoryBytes: 0, minFreeDiskBytes: 10 * GIB };
      const at = (freeDiskBytes: number | null) =>
        reasonFor(probed("a", resources({ freeDiskBytes }), "normal", NOW, limits));
      assert.equal(at(10 * GIB - 1), "disk-full");
      assert.equal(at(10 * GIB), null);
      assert.equal(at(null), null);
    });

    test("critical pressure skips; warning pressure halves the score; full swap alone does nothing", () => {
      assert.equal(reasonFor(probed("a", resources({ memoryPressure: "critical" }))), "memory-pressure");
      const score = (overrides: Partial<HostResources>) => {
        const [evaluation] = rank([probed("a", resources(overrides))], NOW).evaluations;
        return evaluation.kind === "eligible" ? evaluation.score : null;
      };
      const normal = score({})!;
      assert.equal(score({ memoryPressure: "warning" }), normal / 2);
      assert.equal(score({ memoryPressure: null }), normal);
      assert.equal(score({ swapUsedBytes: 8 * GIB, swapTotalBytes: 8 * GIB }), normal);
    });

    test("probe-failed when the sample has no CPU reading, cores or memory", () => {
      assert.equal(reasonFor(probed("a", resources({ cpuUtilization: null }))), "probe-failed");
      assert.equal(reasonFor(probed("a", resources({ cpuCount: 0 }))), "probe-failed");
      assert.equal(reasonFor(probed("a", resources({ totalMemoryBytes: 0 }))), "probe-failed");
    });
  });
});
