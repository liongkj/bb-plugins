// T3 Code's host sampler (apps/server/src/resourceTelemetry/HostResources.ts),
// ported from Effect to plain Node. Runs on each machine inside the bb.host worker.
// This fork adds memory pressure, swap and disk.
import { execFile } from "node:child_process";
import { readFile, statfs } from "node:fs/promises";
import * as os from "node:os";
import type { HostResources, MemoryPressure } from "./balance.ts";

function readCpu() {
  const cpus = os.cpus();
  const cpu = cpus.reduce(
    (sum, { times }) => ({
      idle: sum.idle + times.idle,
      total: sum.total + times.user + times.nice + times.sys + times.idle + times.irq,
    }),
    { idle: 0, total: 0 },
  );
  return { ...cpu, count: cpus.length };
}

/** Reclaimable bytes from `vm_stat` output: (free + inactive + speculative) pages. */
export function parseVmStat(output: string): number | null {
  const pageSize = /page size of (\d+) bytes/.exec(output)?.[1];
  const free = /^Pages free:\s+(\d+)\./m.exec(output)?.[1];
  const inactive = /^Pages inactive:\s+(\d+)\./m.exec(output)?.[1];
  const speculative = /^Pages speculative:\s+(\d+)\./m.exec(output)?.[1];
  if (!pageSize || !free || !inactive || !speculative) return null;
  // vm_stat subtracts speculative pages from its printed "Pages free" count.
  // Adding them here counts each reclaimable page once; purgeable pages overlap.
  const available = (Number(free) + Number(inactive) + Number(speculative)) * Number(pageSize);
  return Number.isSafeInteger(available) && Number(pageSize) > 0 ? available : null;
}

// Percent of the last minute that tasks spent waiting for memory. "full" means
// every runnable task waited at once, so useful work stopped.
const STALL_SOME_WARNING = 10;
const STALL_FULL_CRITICAL = 10;

/** Pressure from Linux /proc/pressure/memory; null when the kernel lacks it. */
export function parseLinuxPressure(output: string): MemoryPressure | null {
  const some = /^some .*\bavg60=([\d.]+)/m.exec(output)?.[1];
  const full = /^full .*\bavg60=([\d.]+)/m.exec(output)?.[1];
  if (some === undefined || full === undefined) return null;
  if (Number(full) >= STALL_FULL_CRITICAL) return "critical";
  return Number(some) >= STALL_SOME_WARNING ? "warning" : "normal";
}

type Memory = Pick<
  HostResources,
  "availableMemoryBytes" | "memoryPressure" | "swapUsedBytes" | "swapTotalBytes"
>;

/** Available memory and swap from Linux /proc/meminfo. */
export function parseMeminfo(output: string) {
  const bytes = (field: string) => {
    const value = new RegExp(`^${field}:\\s+(\\d+)\\s+kB$`, "m").exec(output)?.[1];
    return value === undefined ? null : Number(value) * 1024;
  };
  const swapTotalBytes = bytes("SwapTotal");
  const swapFree = bytes("SwapFree");
  return {
    available: bytes("MemAvailable"),
    swapTotalBytes,
    swapUsedBytes: swapTotalBytes === null || swapFree === null ? null : swapTotalBytes - swapFree,
  };
}

/**
 * Pressure level and swap from macOS
 * `sysctl kern.memorystatus_vm_pressure_level vm.swapusage`.
 */
export function parseSysctl(output: string) {
  const level = /^kern\.memorystatus_vm_pressure_level: (\d+)$/m.exec(output)?.[1];
  const swap = /^vm\.swapusage: total = ([\d.]+)M\s+used = ([\d.]+)M/m.exec(output);
  const levels: Record<string, MemoryPressure> = { "1": "normal", "2": "warning", "4": "critical" };
  const mebibytes = (value: string) => Math.round(Number(value) * 1024 * 1024);
  return {
    memoryPressure: (level === undefined ? undefined : levels[level]) ?? null,
    swapTotalBytes: swap ? mebibytes(swap[1]) : null,
    swapUsedBytes: swap ? mebibytes(swap[2]) : null,
  };
}

function run(file: string, args: string[]): Promise<string> {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: 1_000 }, (error, stdout) => {
      resolve(error ? "" : stdout);
    });
  });
}

async function readMemory(): Promise<Memory> {
  // On Windows libuv returns GlobalMemoryStatusEx.ullAvailPhys, including standby memory.
  const fallback = os.freemem();
  if (process.platform === "linux") {
    const [meminfo, pressure] = await Promise.all([
      readFile("/proc/meminfo", "utf8").catch(() => ""),
      readFile("/proc/pressure/memory", "utf8").catch(() => ""),
    ]);
    const { available, ...swap } = parseMeminfo(meminfo);
    return {
      availableMemoryBytes: available ?? fallback,
      memoryPressure: parseLinuxPressure(pressure),
      ...swap,
    };
  }
  if (process.platform === "darwin") {
    const [vmStat, sysctl] = await Promise.all([
      run("/usr/bin/vm_stat", []),
      run("/usr/sbin/sysctl", ["kern.memorystatus_vm_pressure_level", "vm.swapusage"]),
    ]);
    return { availableMemoryBytes: parseVmStat(vmStat) ?? fallback, ...parseSysctl(sysctl) };
  }
  return {
    availableMemoryBytes: fallback,
    memoryPressure: null,
    swapUsedBytes: null,
    swapTotalBytes: null,
  };
}

async function readFreeDisk(): Promise<number | null> {
  try {
    const { bavail, bsize } = await statfs(os.homedir());
    return bavail * bsize;
  } catch {
    return null;
  }
}

async function sample(): Promise<HostResources> {
  const previous = readCpu();
  // CPU counters need two readings; idle machines do no polling or process scans.
  await new Promise((resolve) => setTimeout(resolve, 200));
  const cpu = readCpu();
  const totalDelta = cpu.total - previous.total;
  const idleDelta = cpu.idle - previous.idle;
  const cpuUtilization =
    previous.count === cpu.count && totalDelta > 0 && idleDelta >= 0
      ? Math.min(1, Math.max(0, 1 - idleDelta / totalDelta))
      : null;
  const totalMemoryBytes = os.totalmem();
  const [memory, freeDiskBytes] = await Promise.all([readMemory(), readFreeDisk()]);
  return {
    sampledAt: Date.now(),
    cpuUtilization,
    cpuCount: cpu.count,
    ...memory,
    availableMemoryBytes: Math.min(totalMemoryBytes, Math.max(0, memory.availableMemoryBytes)),
    totalMemoryBytes,
    freeDiskBytes,
  };
}

const CACHE_MS = 5_000;
let cached: { at: number; value: Promise<HostResources> } | null = null;

/** One sample per 5s, shared by concurrent callers, like T3's server-lifetime cache. */
export function readHostResources(): Promise<HostResources> {
  const now = Date.now();
  if (cached !== null && now - cached.at < CACHE_MS) return cached.value;
  const entry = { at: now, value: sample() };
  entry.value.catch(() => {
    if (cached === entry) cached = null;
  });
  cached = entry;
  return entry.value;
}
