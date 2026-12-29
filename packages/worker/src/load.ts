// How busy the worker's machine is, for its heartbeats. In a container these
// are the machine's numbers too, not the container's: that is what is wanted,
// because the agents' containers run beside this one.
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";

import type { WorkerLoad } from "@apex/protocol/worker-settings";

/** The time all cores together have spent since the machine started, in ms. */
type CpuTimes = { busy: number; total: number };

/** What all disks together have read and written since the machine started. */
type DiskBytes = { read: number; written: number };

/** What the machine says. Tests have their own. */
export type Machine = {
  now(): number;
  cpu(): CpuTimes;
  /** Null when it can't be told. */
  memory(): { freeBytes: number; totalBytes: number } | null;
  /** Null when it can't be told. */
  disk(): DiskBytes | null;
};

/** `/proc/diskstats` counts in these, whatever the disk's own sectors are. */
const SECTOR_BYTES = 512;

/**
 * Adds up what `/proc/diskstats` says of the disks `isDisk` takes. Null when
 * there is none.
 */
export function sumDisks(diskstats: string, isDisk: (name: string) => boolean): DiskBytes | null {
  const sum: DiskBytes = { read: 0, written: 0 };
  let disks = 0;
  for (const line of diskstats.split("\n")) {
    // major minor name, reads: done merged sectors ms, writes: done merged sectors ms, …
    const fields = line.trim().split(/\s+/);
    const name = fields[2];
    const read = Number(fields[5]) * SECTOR_BYTES;
    const written = Number(fields[9]) * SECTOR_BYTES;
    if (!name || !Number.isFinite(read + written) || !isDisk(name)) continue;
    sum.read += read;
    sum.written += written;
    disks++;
  }
  return disks ? sum : null;
}

/**
 * Whether it is a disk itself. Partitions, and what is built on disks (LVM,
 * RAID, encryption, loop devices), would count the same bytes again: only a
 * disk has a device. So would the paths to an NVMe disk (`nvme0c0n1`).
 */
const isWholeDisk = (name: string): boolean =>
  !/^nvme\d+c\d+n\d+$/.test(name) && existsSync(`/sys/block/${name.replaceAll("/", "!")}/device`);

/** Only Linux has the counters in a file. Elsewhere it would take a program at every heartbeat. */
function diskBytes(): DiskBytes | null {
  if (process.platform !== "linux") return null;
  try {
    return sumDisks(readFileSync("/proc/diskstats", "utf8"), isWholeDisk);
  } catch {
    return null;
  }
}

const thisMachine: Machine = {
  now: () => performance.now(),
  cpu() {
    let idle = 0;
    let total = 0;
    for (const { times } of os.cpus()) {
      idle += times.idle;
      total += times.user + times.nice + times.sys + times.idle + times.irq;
    }
    return { busy: total - idle, total };
  },
  // What macOS calls free leaves out the memory it would give back when asked:
  // every Mac would look full.
  memory: () => (process.platform === "darwin" ? null : { freeBytes: os.freemem(), totalBytes: os.totalmem() }),
  disk: diskBytes,
};

/** Heartbeats before their time come close together. Over less than this an average says nothing. */
const MIN_INTERVAL_MS = 1_000;

export class MachineLoad {
  readonly #machine: Machine;
  #last: { at: number; cpu: CpuTimes; disk: DiskBytes | null };
  #cpuPercent: number | undefined;
  #disk: WorkerLoad["disk"];

  constructor(machine: Machine = thisMachine) {
    this.#machine = machine;
    this.#last = this.#counters(machine.now());
  }

  #counters(at: number) {
    return { at, cpu: this.#machine.cpu(), disk: this.#machine.disk() };
  }

  /** The load now; the CPU's and the disks' are the average since the last time. */
  read(): WorkerLoad {
    const at = this.#machine.now();
    if (at - this.#last.at >= MIN_INTERVAL_MS) {
      const last = this.#last;
      const next = this.#counters(at);
      this.#cpuPercent = cpuPercent(last.cpu, next.cpu);
      this.#disk = diskRates(last.disk, next.disk, (at - last.at) / 1_000);
      this.#last = next;
    }
    const memory = this.#machine.memory();
    return {
      ...(this.#cpuPercent !== undefined && { cpuPercent: this.#cpuPercent }),
      ...(memory && {
        memory: { usedBytes: Math.max(0, memory.totalBytes - memory.freeBytes), totalBytes: memory.totalBytes },
      }),
      ...(this.#disk && { disk: this.#disk }),
    };
  }
}

/** Undefined when the counters started over: a machine woke up or got other cores. */
function cpuPercent(last: CpuTimes, next: CpuTimes): number | undefined {
  const passed = next.total - last.total;
  const percent = (100 * (next.busy - last.busy)) / passed;
  return passed > 0 && percent >= 0 && percent <= 100 ? Math.round(percent) : undefined;
}

/** Undefined when it can't be told, also when the counters fell: a disk was removed. */
function diskRates(last: DiskBytes | null, next: DiskBytes | null, seconds: number): WorkerLoad["disk"] {
  if (!last || !next || next.read < last.read || next.written < last.written) return undefined;
  return {
    readBytesPerSecond: Math.round((next.read - last.read) / seconds),
    writtenBytesPerSecond: Math.round((next.written - last.written) / seconds),
  };
}
