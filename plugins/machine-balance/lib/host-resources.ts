// T3 Code's host sampler (apps/server/src/resourceTelemetry/HostResources.ts),
// ported from Effect to plain Node. Runs on each machine inside the bb.host worker.
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import * as os from "node:os";
import type { HostResources } from "./balance.ts";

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

function runVmStat(): Promise<string> {
  return new Promise((resolve) => {
    execFile("/usr/bin/vm_stat", [], { timeout: 1_000 }, (error, stdout) => {
      resolve(error ? "" : stdout);
    });
  });
}

async function availableMemory(): Promise<number> {
  // On Windows libuv returns GlobalMemoryStatusEx.ullAvailPhys, including standby memory.
  const fallback = os.freemem();
  if (process.platform === "linux") {
    const meminfo = await readFile("/proc/meminfo", "utf8").catch(() => "");
    const available = /^MemAvailable:\s+(\d+)\s+kB$/m.exec(meminfo)?.[1];
    return available ? Number(available) * 1024 : fallback;
  }
  if (process.platform === "darwin") return parseVmStat(await runVmStat()) ?? fallback;
  return fallback;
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
  const available = await availableMemory();
  return {
    sampledAt: Date.now(),
    cpuUtilization,
    cpuCount: cpu.count,
    availableMemoryBytes: Math.min(totalMemoryBytes, Math.max(0, available)),
    totalMemoryBytes,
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
