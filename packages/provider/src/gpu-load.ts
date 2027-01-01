// How busy the machine's NVIDIA GPUs are, from one `nvidia-smi` that goes on
// printing. Who starts it, on the machine or in a container, is the caller's
// part. Design: docs/runtimes.md §3.

/**
 * A line per GPU every second, e.g. "0, 45". One process that stays, because
 * each start of `nvidia-smi` costs much more than another line of it, and
 * seconds where nothing else keeps the driver awake.
 */
export const GPU_LOAD_ARGS: readonly string[] = ["--query-gpu=index,utilization.gpu", "--format=csv,noheader,nounits", "--loop=1"];

/** The GPU's use jumps from second to second, so it is averaged over as many as a heartbeat is apart. */
const SAMPLES = 5;
/** What was said longer ago says nothing about now. */
const STALE_MS = 10_000;
const RETRY_MS = 60_000;

/** Of what it printed, what is wrong: it says that on stdout too, between its numbers. */
export const withoutSamples = (output: string): string => output.replace(/^\s*\d*\s*(,.*)?$/gm, "").trim();

export type GpuLoadOptions = {
  /**
   * Run `nvidia-smi` with `GPU_LOAD_ARGS` until it ends or `signal` aborts, and
   * hand on what it prints. Resolves with why it ended once nothing of it is
   * left, or with null when there is no `nvidia-smi` and never will be.
   */
  run(out: (text: string) => void, signal: AbortSignal): Promise<string | null>;
  log(...args: unknown[]): void;
  /** For tests. */
  now?(): number;
  retryMs?: number;
};

/** Looks from the first `read` until `close`. */
export class GpuLoad {
  readonly #options: GpuLoadOptions;
  readonly #closing = new AbortController();
  /** The last percentages of each GPU, by its index. */
  readonly #samples = new Map<string, number[]>();
  #heardAt = 0;
  #running: Promise<void> | null = null;
  #missing = false;

  constructor(options: GpuLoadOptions) {
    this.#options = options;
  }

  /** There is no `nvidia-smi` here. False until that is known. */
  get missing(): boolean {
    return this.#missing;
  }

  /** 0 to 100 for each GPU that tells. Undefined when none does, or not yet. */
  read(): number[] | undefined {
    if (!this.#closing.signal.aborted) this.#running ??= this.#run();
    if (!this.#samples.size || this.#now() - this.#heardAt > STALE_MS) return undefined;
    return [...this.#samples.values()].map((percents) => Math.round(percents.reduce((sum, each) => sum + each, 0) / percents.length));
  }

  /** Resolves once nothing of it runs any more. */
  async close(): Promise<void> {
    this.#closing.abort();
    await this.#running;
  }

  #now(): number {
    return (this.#options.now ?? (() => performance.now()))();
  }

  async #run(): Promise<void> {
    const { run, log, retryMs = RETRY_MS } = this.#options;
    const { signal } = this.#closing;
    let problem = "";
    while (!signal.aborted) {
      let rest = "";
      const why = await run((text) => {
        const lines = (rest + text).split("\n");
        rest = lines.pop()!;
        for (const line of lines) if (this.#take(line)) problem = "";
      }, signal).catch((error: unknown) => (error instanceof Error ? error.message : String(error)));
      this.#samples.clear();
      if (signal.aborted) return;
      if (why === null) {
        this.#missing = true;
        return;
      }
      // Once, not every minute.
      if (why !== problem) log(`Can't tell how busy the GPU is: ${why}`);
      problem = why;
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          signal.removeEventListener("abort", done);
          resolve();
        };
        const timer = setTimeout(done, retryMs);
        signal.addEventListener("abort", done, { once: true });
      });
    }
  }

  /** Whether the line has a number. A GPU that can't tell its use says "[N/A]". */
  #take(line: string): boolean {
    const [, index, percent] = /^\s*(\d+)\s*,\s*(\d+)\s*$/.exec(line) ?? [];
    if (index === undefined || Number(percent) > 100) return false;
    this.#samples.set(index, [...(this.#samples.get(index) ?? []), Number(percent)].slice(-SAMPLES));
    this.#heardAt = this.#now();
    return true;
  }
}
