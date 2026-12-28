// One run's container: its options, and its life from `create` to `rm`.
import type { Sandbox, SandboxExitInfo } from "@apex/provider";
import { SANDBOX_OUTPUT_TAIL_CHARS } from "@apex/provider";
import type { ContainerEngine, EngineProcess } from "@apex/provider/engine";
import type { WorkerSettings } from "@apex/protocol/worker-settings";

import { delay, errorText, failureText, inspect } from "./engine.ts";
import { gpuOptions } from "./gpu.ts";
import { CREATE_TIMEOUT_MS, guestFile, RUNTIME_NODE } from "./helper.ts";
import { containerLabels, removeForSure, type Log, type Owner } from "./names.ts";

export const WORKSPACE = "/workspace";
export const ABORTED = "The sandbox creation was aborted.";
export const TIMED_OUT = "The sandbox exceeded its time limit.";
const READY = "APEX-READY";
/** Node and a cold disk: seconds. More means that something is stuck. */
const START_TIMEOUT_MS = 90_000;

/** The options every run gets, and the container that tries them out at the start. */
export function runOptions(engine: ContainerEngine, settings: Pick<WorkerSettings, "cpus" | "memoryMib" | "gpu">): string[] {
  const { cpus, memoryMib, gpu } = settings;
  return [
    // Reaps what the agent's commands leave behind.
    "--init",
    "--no-healthcheck",
    "--user",
    "0:0",
    // Docker's containers share a network: with raw packets one could pass itself
    // off as another, or as ApexBuild's. Podman never gives it.
    "--cap-drop",
    "NET_RAW",
    // The image's own may not exist for root, or be the session's volume.
    "--workdir",
    "/",
    "--hostname",
    "apex",
    // 64 MB, the default, is too little for a browser.
    "--shm-size",
    "1g",
    // A fork bomb ends in its own run. Far above Podman's 2048, which a large
    // build reaches. A rootless engine may not have the controller for it.
    ...(engine.rootless ? [] : ["--pids-limit", "32768"]),
    // Podman reads this name as its own file format. We read the output as it
    // comes; the file is for a client that lost its connection.
    "--log-driver",
    "json-file",
    "--log-opt",
    "max-size=10m",
    ...(cpus ? ["--cpus", String(cpus)] : []),
    // The same for both: no swap on top.
    ...(memoryMib ? ["--memory", `${memoryMib}m`, "--memory-swap", `${memoryMib}m`] : []),
    ...(gpu ? gpuOptions(engine) : []),
  ];
}

export type RunRequest = {
  engine: ContainerEngine;
  owner: Owner;
  log: Log;
  name: string;
  image: string;
  runId: string;
  attempt: number;
  /** More `create` options: mounts, limits, and labels. */
  options: readonly string[];
  labels: Record<string, string>;
  memoryMib: number | null;
  /** For the launcher (`guest/launch.mjs`), on its stdin. */
  input: { token: string; env: Record<string, string>; relay: boolean; extraCa?: string };
  timeoutMs: number;
  /** Once, when the container is really gone. */
  onGone(): void;
  /** For tests. */
  startTimeoutMs?: number;
  retryMs?: number;
};

type State = { Status?: string; Running?: boolean; ExitCode?: number; OOMKilled?: boolean };

/** Starts the run, resolves once the launcher works in the container. */
export async function startRun(request: RunRequest, signal: AbortSignal): Promise<Sandbox> {
  const run = new ContainerRun(request);
  const onAbort = () => void run.destroy();
  if (signal.aborted) {
    request.onGone();
    throw new Error(ABORTED);
  }
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    await run.start();
    if (signal.aborted) throw new Error(ABORTED);
    return run;
  } catch (error) {
    await run.destroy();
    throw signal.aborted ? new Error(ABORTED) : error;
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

class ContainerRun implements Sandbox {
  readonly id: string;
  readonly runId: string;
  readonly attempt: number;
  readonly exited: Promise<SandboxExitInfo>;
  readonly #request: RunRequest;
  readonly #tag: string;
  #settle!: (info: SandboxExitInfo) => void;
  #settled = false;
  #creating: Promise<unknown> = Promise.resolve();
  #process: EngineProcess | undefined;
  #destroying: Promise<void> | undefined;
  #timer: ReturnType<typeof setInterval> | undefined;
  #ready!: () => void;
  readonly #started = new Promise<void>((resolve) => {
    this.#ready = resolve;
  });
  /** Both streams as they came, and the last line of stderr on its own: it says why. */
  #tail = "";
  #stderr = "";
  readonly #partial = { stdout: "", stderr: "" };

  constructor(request: RunRequest) {
    this.#request = request;
    this.id = request.name;
    this.runId = request.runId;
    this.attempt = request.attempt;
    this.#tag = `[run ${request.runId.slice(0, 12)}/${request.attempt}]`;
    this.exited = new Promise((resolve) => {
      this.#settle = (info) => {
        if (this.#settled) return;
        this.#settled = true;
        clearInterval(this.#timer);
        const output = this.output();
        resolve({ ...info, ...(!info.ok && output && { output }) });
      };
    });
  }

  async start(): Promise<void> {
    const { engine, owner, name, image, options, labels, input, timeoutMs } = this.#request;
    this.#creating = engine.run(
      [
        "create",
        "--name",
        name,
        "--pull",
        "never",
        "--interactive",
        ...containerLabels(owner, "run", labels),
        ...options,
        "--entrypoint",
        RUNTIME_NODE,
        image,
        guestFile("launch.mjs"),
      ],
      { timeoutMs: CREATE_TIMEOUT_MS }
    );
    try {
      await this.#creating;
    } catch (error) {
      throw new Error(`Couldn't create the container: ${errorText(error)}`);
    }
    if (this.#destroying) throw new Error(ABORTED);

    const process = engine.start(["start", "--attach", "--interactive", name]);
    this.#process = process;
    for (const stream of ["stdout", "stderr"] as const) {
      process[stream].setEncoding("utf8");
      process[stream].on("data", (chunk: string) => this.#onOutput(stream, chunk));
    }
    process.stdin.end(JSON.stringify({ ...input, timeoutMs }));
    this.#armDeadline(timeoutMs);

    let late: ReturnType<typeof setTimeout> | undefined;
    const startTimeoutMs = this.#request.startTimeoutMs ?? START_TIMEOUT_MS;
    try {
      const outcome = await Promise.race([
        this.#started.then(() => "started" as const),
        process.exited.then(() => "ended" as const),
        this.exited.then(() => "stopped" as const),
        new Promise<"late">((resolve) => {
          late = setTimeout(resolve, startTimeoutMs, "late");
        }),
      ]);
      if (outcome === "stopped") throw new Error(ABORTED);
      if (outcome === "late") throw new Error(`The container didn't start within ${Math.round(startTimeoutMs / 1000)} s.`);
      if (outcome === "ended" && !(await this.#wasStarted())) {
        this.#flush();
        throw new Error(`The container didn't start: ${failureText(this.#stderr) || "the engine gave no reason."}`);
      }
    } finally {
      clearTimeout(late);
    }
    void this.#watch(process);
  }

  /** The client ended before the ready line was seen, which may still be on its way in a very short run. */
  async #wasStarted(): Promise<boolean> {
    await Promise.race([this.#started, delay(100)]);
    return Promise.race([this.#started.then(() => true), delay(0).then(() => false)]);
  }

  /** In steps, by the clock: a timer has a longest delay, and stops with a computer that sleeps. */
  #armDeadline(timeoutMs: number): void {
    const deadline = Date.now() + timeoutMs;
    this.#timer = setInterval(() => {
      if (Date.now() < deadline) return;
      this.#settle({ ok: false, reason: TIMED_OUT });
      void this.destroy();
    }, Math.min(1_000, Math.max(20, timeoutMs / 4)));
    this.#timer.unref();
  }

  /** Settle once the container has ended. The client's end is only a hint: it can lose its connection. */
  async #watch(process: EngineProcess): Promise<void> {
    const { engine, name, log } = this.#request;
    await process.exited;
    let lost = false;
    while (!this.#settled) {
      let state: State | undefined;
      try {
        const container = await inspect<{ State?: State }>(engine, "container", name);
        if (!container) return this.#settle({ ok: false, reason: "The container was removed while the run was going." });
        state = container.State ?? {};
      } catch (error) {
        log(this.#tag, `can't see the container: ${errorText(error)}`);
        await delay(2_000);
        continue;
      }
      if (!state.Running) {
        if (lost) await this.#readLog();
        this.#flush();
        this.#settle(this.#exitInfo(state));
        // Its files go now, and its session is free for the next run.
        void this.destroy();
        return;
      }
      lost = true;
      // An hour at a time: a client that hangs doesn't hold this up forever.
      await engine.run(["wait", name], { timeoutMs: 3_600_000 }).catch(() => delay(1_000));
    }
  }

  async #readLog(): Promise<void> {
    const { engine, name } = this.#request;
    const log = await engine.run(["logs", "--tail", "100", name]).catch(() => null);
    if (!log) return;
    this.#keep(log.stdout.replace(`${READY}\n`, "") + log.stderr);
    this.#stderr = (this.#stderr + log.stderr).slice(-4_096);
  }

  #exitInfo(state: State): SandboxExitInfo {
    const { memoryMib } = this.#request;
    const exitCode = state.ExitCode ?? null;
    if (exitCode === 0) return { ok: true, exitCode };
    let reason = lastLine(this.#stderr) ?? `The runner exited with code ${exitCode}.`;
    // Also set when only one of the agent's commands was killed; then the
    // runner went on, and its own words count.
    if (state.OOMKilled && exitCode === 137) {
      reason = memoryMib
        ? `The run used more than its ${memoryMib} MiB of memory and was stopped. The limit is in the worker's settings.`
        : "The machine ran out of memory and stopped the run.";
    }
    return { ok: false, reason, exitCode };
  }

  #keep(text: string): void {
    this.#tail = (this.#tail + text).slice(-SANDBOX_OUTPUT_TAIL_CHARS);
  }

  #onOutput(stream: "stdout" | "stderr", chunk: string): void {
    const parts = (this.#partial[stream] + chunk).split(/\r?\n/);
    // Whatever prints without line ends is cut, not collected.
    this.#partial[stream] = parts.pop()!.slice(-SANDBOX_OUTPUT_TAIL_CHARS);
    for (const line of parts) this.#onLine(stream, line);
  }

  #onLine(stream: "stdout" | "stderr", line: string): void {
    if (stream === "stdout" && line === READY) return this.#ready();
    this.#keep(`${line}\n`);
    if (stream === "stderr") this.#stderr = (this.#stderr + `${line}\n`).slice(-4_096);
    if (line) this.#request.log(this.#tag, line);
  }

  #flush(): void {
    for (const stream of ["stdout", "stderr"] as const) {
      const rest = this.#partial[stream];
      this.#partial[stream] = "";
      if (rest) this.#onLine(stream, rest);
    }
  }

  output(): string {
    return (this.#tail + this.#partial.stdout + this.#partial.stderr).slice(-SANDBOX_OUTPUT_TAIL_CHARS);
  }

  destroy(): Promise<void> {
    this.#destroying ??= (async () => {
      this.#settle({ ok: false, reason: "The sandbox was destroyed." });
      // Never overtake `create`: it would leave the container behind.
      await this.#creating.catch(() => {});
      const { engine, name, log, onGone, retryMs } = this.#request;
      // Killed at once: the runner reports a signal it can catch as something
      // the agent did.
      await removeForSure(engine, name, (...args) => log(this.#tag, ...args), onGone, retryMs);
      this.#process?.kill();
    })();
    return this.#destroying;
  }
}

function lastLine(text: string): string | undefined {
  const line = text.trim().split(/\r?\n/).at(-1)?.replace(/^Fatal:\s*/, "").trim();
  if (!line) return undefined;
  return line.length > 300 ? `${line.slice(0, 299)}…` : line;
}
