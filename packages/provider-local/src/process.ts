// The runner process: spawn it with a controlled environment, forward its
// output to the worker's log, enforce the run's time limit, and kill its whole
// process tree on demand. The agent SDKs start subprocesses of their own, so a
// plain child.kill() would leave them behind.
import { execFileSync, spawn } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";

import { SANDBOX_OUTPUT_TAIL_CHARS, type SandboxExitInfo } from "@apex/provider";

export const STDERR_TAIL_BYTES = 4_096;
/** A kill that doesn't land must not hold the worker forever. */
export const KILL_WAIT_MS = 10_000;

/** The processes below `pid`, from the system's process list. POSIX only. */
function descendants(pid: number): number[] {
  const children = new Map<number, number[]>();
  const add = (child: number, parent: number) => children.set(parent, [...(children.get(parent) ?? []), child]);
  try {
    if (process.platform === "linux") {
      // Not `ps`: slim container images don't have it.
      for (const name of readdirSync("/proc")) {
        if (!/^\d+$/.test(name)) continue;
        try {
          // "pid (name) state ppid …", and the name may contain anything.
          const stat = readFileSync(`/proc/${name}/stat`, "utf8");
          add(Number(name), Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]));
        } catch {
          // Gone meanwhile.
        }
      }
    } else {
      const list = execFileSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8", timeout: 5_000 });
      for (const line of list.trim().split("\n")) {
        const [child, parent] = line.trim().split(/\s+/).map(Number);
        add(child, parent);
      }
    }
  } catch {
    // The process group is still killed.
  }
  const found: number[] = [];
  for (const queue = [pid]; queue.length; ) {
    const next = children.get(queue.pop()!) ?? [];
    found.push(...next);
    queue.push(...next);
  }
  return found;
}

/**
 * Kill the whole tree: the agent SDKs start subprocesses of their own. The
 * group isn't enough on POSIX, because Claude Code gives each command a group
 * of its own: one that was running went on without its run.
 */
export function killTree(pid: number) {
  if (process.platform === "win32") {
    const killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
      windowsHide: true,
      stdio: "ignore",
    });
    killer.on("error", () => {});
    killer.unref();
    return;
  }
  // Listed first: once their parent is gone, nothing connects them to the run.
  const below = descendants(pid);
  if (!killGroup(pid)) below.push(pid);
  for (const child of below) {
    try {
      process.kill(child, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
}

/** Kill what is in the process group `pid` leads or led. False when nothing is. */
function killGroup(pid: number): boolean {
  try {
    process.kill(-pid, "SIGKILL");
    return true;
  } catch {
    return false;
  }
}

/** The last stderr line, as a short reason for the user. */
export function lastLine(text: string) {
  const line = text
    .trim()
    .split(/\r?\n/)
    .at(-1)
    ?.replace(/^Fatal:\s*/, "")
    .trim();
  if (!line) return undefined;
  return line.length > 300 ? `${line.slice(0, 299)}…` : line;
}

export type StartProcessOptions = {
  /** An absolute path to the executable, e.g. `process.execPath`. */
  file: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  /** Written to stdin and the stream closed. Never an environment variable. */
  runToken: string;
  timeoutMs: number;
  /** Aborts creation: the process is killed and `startProcess` rejects. */
  signal: AbortSignal;
  /** Prefix for forwarded output lines, e.g. `[run ab12cd34/1]`. */
  tag: string;
  log(...args: unknown[]): void;
  error(...args: unknown[]): void;
};

export type RunningProcess = {
  /** The process id, or `null` if the spawn failed before reporting one. */
  pid: number | null;
  /** Settles once the process has stopped. Never rejects, settles once. */
  exited: Promise<SandboxExitInfo>;
  /** Kill the tree and wait (bounded) for the exit. Idempotent. */
  stop(): Promise<void>;
  /** The last of the runner's stdout and stderr, interleaved as they came. */
  output(): string;
};

/** Start the process and wait until it has spawned. */
export async function startProcess(options: StartProcessOptions): Promise<RunningProcess> {
  if (options.signal.aborted) throw new Error("The sandbox creation was aborted.");

  const child = spawn(options.file, options.args, {
    cwd: options.cwd,
    env: options.env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    // A process group lets the POSIX kill reach the agents' subprocesses.
    detached: process.platform !== "win32",
  });

  let stderrTail = "";
  // Both streams, for the run issue when it goes wrong.
  let outputTail = "";
  const keep = (chunk: string) => {
    outputTail = (outputTail + chunk).slice(-SANDBOX_OUTPUT_TAIL_CHARS);
  };
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    keep(chunk);
    for (const line of chunk.split(/\r?\n/)) if (line) options.log(options.tag, line);
  });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    keep(chunk);
    stderrTail = (stderrTail + chunk).slice(-STDERR_TAIL_BYTES);
    for (const line of chunk.split(/\r?\n/)) if (line) options.error(options.tag, line);
  });

  let closed = false;
  let timedOut = false;
  let resolveExit!: (info: SandboxExitInfo) => void;
  const exited = new Promise<SandboxExitInfo>((resolve) => {
    resolveExit = resolve;
  });
  const pid = child.pid;

  const timer = setTimeout(() => {
    timedOut = true;
    if (pid) killTree(pid);
  }, options.timeoutMs);
  timer.unref();

  let stopPromise: Promise<void> | null = null;
  const stop = () => {
    stopPromise ??= (async () => {
      if (!closed && pid) killTree(pid);
      // Bounded: a kill that doesn't land must not hold the worker forever.
      await Promise.race([
        exited,
        new Promise((resolve) => setTimeout(resolve, KILL_WAIT_MS)),
      ]);
    })();
    return stopPromise;
  };

  child.on("error", (err) => {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    resolveExit({
      ok: false,
      reason: `Failed to start the runner: ${err.message}`,
      ...(outputTail && { output: outputTail }),
    });
  });
  // A runner that ended by itself: whatever its runtimes left in its process
  // group ends too. A program the agent detached on purpose has its own.
  child.on("exit", () => {
    if (pid && process.platform !== "win32") killGroup(pid);
  });
  child.on("close", (code, signal) => {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    const ok = code === 0 && !signal && !timedOut;
    resolveExit({
      ok,
      exitCode: code,
      signal,
      ...(!ok && outputTail && { output: outputTail }),
      ...(!ok && {
        reason: timedOut
          ? "The sandbox exceeded its time limit."
          : (lastLine(stderrTail) ??
            (signal
              ? `The runner was killed (${signal}).`
              : `The runner exited with code ${code}.`)),
      }),
    });
  });

  // The runner reads its run token from stdin before fetching the assignment.
  child.stdin.on("error", () => {});
  child.stdin.end(options.runToken);

  try {
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", (err) =>
        reject(new Error(`Failed to start the runner: ${err.message}`))
      );
    });
  } catch (err) {
    clearTimeout(timer);
    await stop();
    throw err;
  }

  if (options.signal.aborted) {
    await stop();
    throw new Error("The sandbox creation was aborted.");
  }

  return { pid: pid ?? null, exited, stop, output: () => outputTail };
}
