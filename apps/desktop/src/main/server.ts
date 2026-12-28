// The local server as a child process: start, wait for ready, stop, and leave
// nothing behind (docs/architecture.md §5.2 and §7).
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { createInterface } from "node:readline";

import { redact } from "./log.ts";

export type ServerOptions = {
  /** Electron's binary in the app, `node` in tests. */
  execPath: string;
  entry: string;
  env: NodeJS.ProcessEnv;
  cwd: string;
  port: number;
  log: (line: string) => void;
  secrets?: string[];
  readyTimeoutMs?: number;
  stopTimeoutMs?: number;
};

const TAIL_LINES = 60;
/** How the server says why it couldn't start (apps/server/src/index.ts). */
const START_ERROR = "ApexBuild couldn't start: ";
const windows = process.platform === "win32";

/** All descendants of `pid` (not on Windows, where `taskkill /T` walks the tree). */
export function descendants(pid: number): number[] {
  if (windows) return [];
  let table: string;
  try {
    table = execFileSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8", timeout: 2000 });
  } catch {
    return [];
  }
  const children = new Map<number, number[]>();
  for (const line of table.split("\n")) {
    const [child, parent] = line.trim().split(/\s+/).map(Number);
    if (!child || parent === undefined) continue;
    children.set(parent, [...(children.get(parent) ?? []), child]);
  }
  const found: number[] = [];
  const walk = (parent: number) => {
    for (const child of children.get(parent) ?? []) {
      found.push(child);
      walk(child);
    }
  };
  walk(pid);
  return found;
}

function kill(pid: number): void {
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // Already gone.
  }
}

export class ServerProcess {
  /** Set once the server is ready and it stops without being asked to. */
  onExit: ((reason: string) => void) | null = null;
  readonly #options: ServerOptions;
  #child: ChildProcess | null = null;
  #exited: Promise<void> = Promise.resolve();
  #stopping: Promise<void> | null = null;
  #tail: string[] = [];

  constructor(options: ServerOptions) {
    this.#options = options;
  }

  get pid(): number | undefined {
    return this.#child?.pid;
  }

  get running(): boolean {
    return this.#child !== null;
  }

  tail(lines = TAIL_LINES): string {
    return this.#tail.slice(-lines).join("\n");
  }

  #line(line: string): void {
    const safe = redact(line, this.#options.secrets);
    this.#tail.push(safe);
    if (this.#tail.length > TAIL_LINES) this.#tail.shift();
    this.#options.log(safe);
  }

  /** Resolves with the server's URL once it says it is ready. */
  start(): Promise<string> {
    const { execPath, entry, env, cwd, port, readyTimeoutMs = 60_000 } = this.#options;
    const expected = `http://127.0.0.1:${port}`;
    const child = spawn(execPath, [entry], {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      // Its own process group, so the whole tree can be signalled.
      detached: !windows,
      windowsHide: true,
    });
    this.#child = child;

    return new Promise((resolve, reject) => {
      let ready = false;
      const fail = (reason: string) => {
        clearTimeout(timer);
        reject(new Error(reason));
      };
      const announce = (url: unknown) => {
        if (ready || url !== expected) return;
        ready = true;
        clearTimeout(timer);
        resolve(expected);
      };
      const timer = setTimeout(() => {
        fail(`The server was not ready after ${Math.round(readyTimeoutMs / 1000)} seconds.`);
        this.#killTree();
      }, readyTimeoutMs);

      for (const stream of [child.stdout!, child.stderr!]) {
        createInterface({ input: stream }).on("line", (line) => {
          this.#line(line);
          if (stream !== child.stdout || !line.startsWith("APEX_READY ")) return;
          try {
            announce(JSON.parse(line.slice("APEX_READY ".length)).url);
          } catch {
            // Not the ready line after all.
          }
        });
      }
      child.on("message", (message: { type?: string; url?: string } | null) => {
        if (message?.type === "ready") announce(message.url);
      });
      // A broken IPC channel must not throw in the main process.
      child.on("error", (error) => this.#line(`desktop: ${error.message}`));

      this.#exited = new Promise((exited) => {
        const finished = (reason: string) => {
          if (this.#child !== child) return;
          this.#child = null;
          // Whatever it left in its process group.
          if (!windows && child.pid) kill(-child.pid);
          this.#line(`desktop: ${reason}`);
          exited();
          // Its own words, when it said why.
          const said = this.#tail.findLast((line) => line.startsWith(START_ERROR))?.slice(START_ERROR.length);
          if (!ready) fail(said || reason);
          else if (!this.#stopping) this.onExit?.(reason);
        };
        // `close` comes after the output is read, so the reason is in the tail.
        child.once("close", (code, signal) =>
          finished(signal ? `The server was killed (${signal}).` : `The server exited with code ${code}.`),
        );
        child.once("error", (error) => {
          if (!child.pid) finished(`The server could not be started: ${error.message}`);
        });
        // A grandchild holding the pipes open must not hide the exit.
        child.once("exit", () => {
          setTimeout(() => {
            child.stdout?.destroy();
            child.stderr?.destroy();
          }, 1000).unref();
        });
      });
    });
  }

  /** Asks the server to shut down and kills its tree when it takes too long. */
  stop(): Promise<void> {
    const child = this.#child;
    if (!child) return Promise.resolve();
    this.#stopping ??= (async () => {
      const before = child.pid ? descendants(child.pid) : [];
      const timer = setTimeout(() => {
        this.#line("desktop: the server did not stop in time; killing it.");
        this.#killTree();
      }, this.#options.stopTimeoutMs ?? 10_000);
      try {
        if (child.connected) child.send({ type: "shutdown" }, () => {});
        else child.kill("SIGTERM");
      } catch {
        child.kill("SIGTERM");
      }
      await this.#exited;
      clearTimeout(timer);
      // Processes that left the group (their own session) and outlived it.
      for (const pid of before) kill(pid);
      this.#stopping = null;
    })();
    return this.#stopping;
  }

  /** Synchronous, also for the main process's `exit`. */
  killNow(): void {
    this.#killTree();
  }

  #killTree(): void {
    const pid = this.#child?.pid;
    if (!pid) return;
    if (windows) {
      try {
        execFileSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore" });
      } catch {
        this.#child?.kill();
      }
      return;
    }
    const tree = descendants(pid);
    kill(-pid);
    for (const child of tree) kill(child);
  }
}
