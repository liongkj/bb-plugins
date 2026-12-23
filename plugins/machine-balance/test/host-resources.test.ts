import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { parseVmStat } from "../lib/host-resources.ts";

// Captured from /usr/bin/vm_stat on an Apple Silicon Mac.
const VM_STAT = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                                   357900.
Pages active:                                1535404.
Pages inactive:                              1551645.
Pages speculative:                              4803.
Pages throttled:                                   0.
Pages wired down:                             352981.
Pages purgeable:                               18256.
`;

describe("parseVmStat", () => {
  test("counts free, inactive and speculative pages times the page size", () => {
    assert.equal(parseVmStat(VM_STAT), (357_900 + 1_551_645 + 4_803) * 16_384);
  });

  test("reads the 4 KiB page size Intel Macs report", () => {
    const intel = VM_STAT.replace("16384", "4096");
    assert.equal(parseVmStat(intel), (357_900 + 1_551_645 + 4_803) * 4_096);
  });

  test("returns null when a required line is missing", () => {
    for (const line of ["page size of", "Pages free:", "Pages inactive:", "Pages speculative:"]) {
      const broken = VM_STAT.split("\n")
        .filter((row) => !row.includes(line))
        .join("\n");
      assert.equal(parseVmStat(broken), null, `without "${line}"`);
    }
  });

  test("returns null for empty output, as when vm_stat times out", () => {
    assert.equal(parseVmStat(""), null);
  });

  test("returns null for a zero page size", () => {
    assert.equal(parseVmStat(VM_STAT.replace("16384", "0")), null);
  });
});
