import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { parseLinuxPressure, parseMeminfo, parseSysctl, parseVmStat, readHostResources } from "../lib/host-resources.ts";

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

describe("parseLinuxPressure", () => {
  const psi = (some: string, full: string) =>
    `some avg10=0.00 avg60=${some} avg300=2.19 total=1902189790\nfull avg10=0.00 avg60=${full} avg300=1.68 total=1463053506\n`;

  test("reads the one-minute averages", () => {
    assert.equal(parseLinuxPressure(psi("0.00", "0.00")), "normal");
    assert.equal(parseLinuxPressure(psi("10.00", "9.99")), "warning");
    assert.equal(parseLinuxPressure(psi("40.00", "10.00")), "critical");
  });

  test("returns null when the kernel does not report pressure", () => {
    assert.equal(parseLinuxPressure(""), null);
  });
});

test("parseMeminfo reads available memory and used swap", () => {
  const output = "MemTotal:       40789000 kB\nMemAvailable:   18236416 kB\nSwapTotal:       8388604 kB\nSwapFree:          17408 kB\n";
  assert.deepEqual(parseMeminfo(output), {
    available: 18_236_416 * 1024,
    swapTotalBytes: 8_388_604 * 1024,
    swapUsedBytes: (8_388_604 - 17_408) * 1024,
  });
  assert.deepEqual(parseMeminfo(""), { available: null, swapTotalBytes: null, swapUsedBytes: null });
});

test("parseSysctl reads the macOS pressure level and swap", () => {
  const output = (level: number) =>
    `kern.memorystatus_vm_pressure_level: ${level}\nvm.swapusage: total = 11264.00M  used = 9602.38M  free = 1661.62M  (encrypted)\n`;
  const MIB = 1024 ** 2;
  assert.deepEqual(parseSysctl(output(1)), {
    memoryPressure: "normal",
    swapTotalBytes: 11_264 * MIB,
    swapUsedBytes: Math.round(9_602.38 * MIB),
  });
  assert.equal(parseSysctl(output(2)).memoryPressure, "warning");
  assert.equal(parseSysctl(output(4)).memoryPressure, "critical");
  assert.deepEqual(parseSysctl(""), { memoryPressure: null, swapTotalBytes: null, swapUsedBytes: null });
});

test("this machine's own reading is complete", async () => {
  const sample = await readHostResources();
  assert.ok(sample.availableMemoryBytes > 0 && sample.availableMemoryBytes <= sample.totalMemoryBytes);
  assert.ok(sample.freeDiskBytes !== null && sample.freeDiskBytes > 0);
  if (process.platform === "darwin") assert.notEqual(sample.memoryPressure, null);
});
