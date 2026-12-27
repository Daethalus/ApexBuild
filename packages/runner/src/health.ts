// What the runner knows about its own machine: memory
// (the process, the VM or container, its cgroup), memory pressure, load, the
// longest event-loop stall and free disk. Sent with the events every
// `RUNNER_HEALTH_INTERVAL_MS`, so a runner that goes silent leaves its last
// known state on the run, and attached to the issues the runner reports.
//
// Everything is best effort: a file that isn't there (no cgroup v2, no PSI, a
// non-Linux host) leaves its fields out.
import { readFile, statfs } from "node:fs/promises";
import os from "node:os";
import { monitorEventLoopDelay } from "node:perf_hooks";

import type { RunnerHealth } from "@apex/protocol/run-issues";

const MiB = 1024 * 1024;
const round = (n: number) => Math.round(n * 10) / 10;

export class HealthMonitor {
  readonly #loop: ReturnType<typeof monitorEventLoopDelay>;
  readonly #workdir: () => string | undefined;

  constructor(options: { workdir?: () => string | undefined } = {}) {
    this.#workdir = options.workdir ?? (() => undefined);
    // 50 ms resolution is plenty: the stalls that matter last seconds.
    this.#loop = monitorEventLoopDelay({ resolution: 50 });
    this.#loop.enable();
  }

  /** The current state. Resets the event-loop stall measurement. */
  async snapshot(): Promise<RunnerHealth> {
    const memory = process.memoryUsage();
    const health: RunnerHealth = {
      at: new Date().toISOString(),
      uptimeS: Math.round(process.uptime()),
      rssMiB: round(memory.rss / MiB),
      heapUsedMiB: round(memory.heapUsed / MiB),
      memTotalMiB: round(os.totalmem() / MiB),
      memAvailableMiB: round(os.freemem() / MiB),
      load1: round(os.loadavg()[0] ?? 0),
      cpus: os.availableParallelism(),
      // The histogram is in nanoseconds.
      eventLoopMaxMs: Math.round(this.#loop.max / 1e6),
    };
    this.#loop.reset();
    const [meminfo, cgroup, pressure, disk, vmKills] = await Promise.all([
      readMeminfo(),
      readCgroupMemory(),
      readMemoryPressure(),
      diskFree(this.#workdir()),
      readVmstatOomKills(),
    ]);
    Object.assign(health, meminfo, cgroup, pressure, disk);
    // A cgroup with a limit of its own (a container) counts its own kills; a
    // VM's root cgroup has none, and the machine's count is the one to watch.
    if (cgroup.cgroupMemMaxMiB === undefined) {
      delete health.oomKills;
      if (vmKills !== undefined) health.oomKills = vmKills;
    }
    return health;
  }

  stop() {
    this.#loop.disable();
  }
}

/** `MemAvailable` (better than `os.freemem()`, which leaves out the page cache) and swap. */
async function readMeminfo(): Promise<Partial<RunnerHealth>> {
  const text = await readFile("/proc/meminfo", "utf8").catch(() => "");
  const kib = (name: string) => {
    const match = new RegExp(`^${name}:\\s+(\\d+) kB`, "m").exec(text);
    return match ? round(Number(match[1]) / 1024) : undefined;
  };
  const out: Partial<RunnerHealth> = {};
  const available = kib("MemAvailable");
  if (available !== undefined) out.memAvailableMiB = available;
  const swapTotal = kib("SwapTotal");
  if (swapTotal) out.swapFreeMiB = kib("SwapFree");
  return out;
}

/** cgroup v2: the runner's own cgroup's usage, limit and OOM kills. */
async function readCgroupMemory(): Promise<Partial<RunnerHealth>> {
  const self = await readFile("/proc/self/cgroup", "utf8").catch(() => "");
  const path = /^0::(.*)$/m.exec(self)?.[1]?.trim();
  if (path === undefined) return {};
  const dir = `/sys/fs/cgroup${path === "/" ? "" : path}`;
  const [current, max, events] = await Promise.all([
    readFile(`${dir}/memory.current`, "utf8").catch(() => ""),
    readFile(`${dir}/memory.max`, "utf8").catch(() => ""),
    readFile(`${dir}/memory.events`, "utf8").catch(() => ""),
  ]);
  const out: Partial<RunnerHealth> = {};
  if (/^\d+/.test(current)) out.cgroupMemMiB = round(Number(current.trim()) / MiB);
  if (/^\d+/.test(max)) out.cgroupMemMaxMiB = round(Number(max.trim()) / MiB);
  const kills = /^oom_kill (\d+)$/m.exec(events)?.[1];
  if (kills !== undefined) out.oomKills = Number(kills);
  return out;
}

/** PSI: the share of the last 10 s some task waited on memory. */
async function readMemoryPressure(): Promise<Partial<RunnerHealth>> {
  const text = await readFile("/proc/pressure/memory", "utf8").catch(() => "");
  const avg10 = /^some avg10=([\d.]+)/m.exec(text)?.[1];
  return avg10 !== undefined ? { memPressure10: Number(avg10) } : {};
}

async function diskFree(dir: string | undefined): Promise<Partial<RunnerHealth>> {
  if (!dir) return {};
  try {
    const stats = await statfs(dir);
    return { diskFreeMiB: round((stats.bavail * stats.bsize) / MiB) };
  } catch {
    return {};
  }
}

/** The machine's OOM kills, from `/proc/vmstat` (`oom_kill`, Linux 4.13+). */
async function readVmstatOomKills(): Promise<number | undefined> {
  const text = await readFile("/proc/vmstat", "utf8").catch(() => "");
  const value = /^oom_kill (\d+)$/m.exec(text)?.[1];
  return value === undefined ? undefined : Number(value);
}

/**
 * The OOM kills that concern this runner: its cgroup's when the cgroup has a
 * memory limit of its own (a container, where `/proc/vmstat` would count the
 * host's), else the machine's (a VM). Compared at the end of a run, it says
 * whether the OOM killer acted while the agent worked.
 */
export async function oomKillCount(): Promise<number | undefined> {
  const cgroup = await readCgroupMemory();
  if (cgroup.cgroupMemMaxMiB !== undefined) return cgroup.oomKills;
  return readVmstatOomKills();
}
