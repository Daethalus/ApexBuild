// How busy the worker's machine is, for its heartbeats. In a container these
// are the machine's numbers too, not the container's: that is what is wanted,
// because the agents' containers run beside this one.
import os from "node:os";

import type { WorkerLoad } from "@apex/protocol/worker-settings";

/** The time all cores together have spent since the machine started, in ms. */
type CpuTimes = { busy: number; total: number };

/** What the machine says. Tests have their own. */
export type Machine = {
  now(): number;
  cpu(): CpuTimes;
  /** Null when it can't be told. */
  memory(): { freeBytes: number; totalBytes: number } | null;
};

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
};

/** Heartbeats before their time come close together. Over less than this the CPU's use says nothing. */
const MIN_INTERVAL_MS = 1_000;

export class MachineLoad {
  readonly #machine: Machine;
  #last: CpuTimes & { at: number };
  #cpuPercent: number | undefined;

  constructor(machine: Machine = thisMachine) {
    this.#machine = machine;
    this.#last = { ...machine.cpu(), at: machine.now() };
  }

  /** The load now; the CPU's is the average since the last time. */
  read(): WorkerLoad {
    const at = this.#machine.now();
    if (at - this.#last.at >= MIN_INTERVAL_MS) {
      const { busy, total } = this.#machine.cpu();
      const passed = total - this.#last.total;
      const percent = (100 * (busy - this.#last.busy)) / passed;
      // The counters start over when a machine wakes up or gets other cores.
      this.#cpuPercent = passed > 0 && percent >= 0 && percent <= 100 ? Math.round(percent) : undefined;
      this.#last = { busy, total, at };
    }
    const memory = this.#machine.memory();
    return {
      ...(this.#cpuPercent !== undefined && { cpuPercent: this.#cpuPercent }),
      ...(memory && {
        memory: { usedBytes: Math.max(0, memory.totalBytes - memory.freeBytes), totalBytes: memory.totalBytes },
      }),
    };
  }
}
