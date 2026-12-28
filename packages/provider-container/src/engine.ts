// The only module that starts `docker` or `podman`. No shell: arguments are an
// array, so a name or a path can't become a command.
import { spawn, type ChildProcess } from "node:child_process";
import { homedir } from "node:os";
import path from "node:path";

import { MODEL_CREDENTIAL_ENV } from "@apex/protocol/model-secrets";
import { killTree } from "@apex/provider-local";
import { EngineError, type ContainerEngine, type EngineProcess, type EngineRunOptions } from "@apex/provider/engine";

const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_STDOUT = 32 * 1024 * 1024;
const MAX_STDERR = 64 * 1024;

type Env = Readonly<Record<string, string | undefined>>;

/**
 * What the engine's client gets of this process's environment: everything
 * that may say where the engine and its sign-ins are, but none of ApexBuild's
 * own values (the worker's token) nor model credentials.
 */
export function clientEnv(env: Env, platform: string = process.platform): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined || /^APEX_/i.test(name) || MODEL_CREDENTIAL_ENV.includes(name)) continue;
    result[name] = value;
  }
  if (platform === "darwin") {
    // An app started from the Finder has only the system's own folders in PATH.
    // Docker's sign-in helpers are looked up there too.
    const extra = [
      "/usr/local/bin",
      "/opt/homebrew/bin",
      "/opt/podman/bin",
      path.posix.join(env.HOME ?? homedir(), ".docker/bin"),
      "/Applications/Docker.app/Contents/Resources/bin",
    ];
    result.PATH = [result.PATH ?? "/usr/bin:/bin", ...extra].join(":");
  }
  // `docker build` means the classic builder: with BuildKit we call `buildx`.
  result.DOCKER_BUILDKIT = "0";
  result.DOCKER_CLI_HINTS = "false";
  result.BUILDKIT_PROGRESS = "plain";
  return result;
}

/** The line of a failed command's output that says why, without the clients' usual openings. */
export function failureText(stderr: string): string {
  const lines = stderr
    .split(/\r?\n/)
    .map((line) => line.trim())
    // How Podman logs an error.
    .map((line) => /^time=.* level=(?:error|fatal) msg="(.*)"$/.exec(line)?.[1]?.replace(/\\"/g, '"') ?? line)
    .filter((line) => line && !/^(See '|Run '|time=\S+ level=|For more help)/.test(line));
  const line = lines.findLast((each) => /error|denied|failed|cannot|no such/i.test(each)) ?? lines.at(-1) ?? "";
  const text = line
    .replace(/^(docker|podman): /i, "")
    .replace(/^(Error response from daemon|Error|ERROR|error):\s*/g, "")
    .replace(/^(Error response from daemon):\s*/, "")
    .trim();
  return text.length > 240 ? `${text.slice(0, 239)}…` : text;
}

/** The engine has no such container, image or volume. */
export const isMissing = (error: unknown): boolean =>
  error instanceof EngineError &&
  /no such (container|image|volume|object)|no container with name|(image|volume) not known|not found: volume|no volume with name/i.test(error.stderr);

export type CliEngineOptions = {
  name: "docker" | "podman";
  env: Env;
  version?: string;
  rootless?: boolean;
  server?: "docker" | "podman";
  desktop?: boolean;
  /** For tests: another program, and arguments before every command's. */
  command?: string;
  prefix?: readonly string[];
};

export class CliEngine implements ContainerEngine {
  readonly name: "docker" | "podman";
  readonly version: string;
  readonly rootless: boolean;
  readonly server: "docker" | "podman";
  readonly desktop: boolean;
  readonly #command: string;
  readonly #prefix: readonly string[];
  readonly #env: Record<string, string>;

  constructor(options: CliEngineOptions) {
    this.name = options.name;
    this.version = options.version ?? "";
    this.rootless = options.rootless ?? false;
    this.server = options.server ?? options.name;
    this.desktop = options.desktop ?? false;
    this.#command = options.command ?? options.name;
    this.#prefix = options.prefix ?? [];
    this.#env = clientEnv(options.env);
  }

  #spawn(args: readonly string[]): ChildProcess {
    return spawn(this.#command, [...this.#prefix, ...args], {
      env: this.#env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      // Away from the terminal's group: Ctrl+C would reach the client too, and
      // `start --attach` would pass it on into the container.
      detached: process.platform !== "win32",
    });
  }

  run(args: readonly string[], options: EngineRunOptions = {}): Promise<{ stdout: string; stderr: string }> {
    const { signal, onOutput, timeoutMs = DEFAULT_TIMEOUT_MS } = options;
    // Never more than the command's name in a message: the rest may be long.
    const what = `${this.name} ${args[0] ?? ""}`;
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(new EngineError(`${what} was stopped.`, null, ""));
      const child = this.#spawn(args);
      let stdout = "";
      let stderr = "";
      let stopped = "";
      const stop = (why: string) => {
        if (stopped) return;
        stopped = why;
        endClient(child);
      };
      const timer = setTimeout(() => stop(`${what} didn't finish within ${Math.round(timeoutMs / 1000)} s.`), timeoutMs);
      const onAbort = () => stop(`${what} was stopped.`);
      signal?.addEventListener("abort", onAbort, { once: true });
      const done = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      child.stdout!.setEncoding("utf8").on("data", (text: string) => {
        if (stdout.length < MAX_STDOUT) stdout += text;
        onOutput?.(text);
      });
      child.stderr!.setEncoding("utf8").on("data", (text: string) => {
        stderr = (stderr + text).slice(-MAX_STDERR);
        onOutput?.(text);
      });
      child.on("error", (error) => {
        done();
        const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
        reject(new EngineError(missing ? `The ${this.name} command isn't installed.` : `${what}: ${error.message}`, missing ? 127 : null, ""));
      });
      child.on("close", (code) => {
        done();
        if (code === 0 && !stopped) return resolve({ stdout, stderr });
        const text = failureText(stderr);
        reject(new EngineError(stopped || text || `${what} failed (${code ?? "killed"}).`, stopped ? null : code, stderr));
      });
      // A command that failed early closed it; its exit says more than EPIPE.
      child.stdin!.on("error", () => {});
      child.stdin!.end(options.input ?? "");
    });
  }

  start(args: readonly string[]): EngineProcess {
    const child = this.#spawn(args);
    child.stdin!.on("error", () => {});
    const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
      child.on("error", () => resolve({ code: 127, signal: null }));
      child.on("close", (code, signal) => resolve({ code, signal }));
    });
    return {
      stdin: child.stdin!,
      stdout: child.stdout!,
      stderr: child.stderr!,
      exited,
      kill: () => {
        if (child.pid && child.exitCode === null && child.signalCode === null) killTree(child.pid);
      },
    };
  }
}

/** SIGTERM first: `podman build` has no daemon that would clean up after it. */
function endClient(child: ChildProcess): void {
  const { pid } = child;
  if (!pid) return;
  if (process.platform === "win32") return killTree(pid);
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    // Gone already.
  }
  const timer = setTimeout(() => killTree(pid), 5_000);
  child.on("close", () => clearTimeout(timer));
}

/** `inspect` of one thing, or null when there is none. */
export async function inspect<T>(engine: ContainerEngine, kind: "container" | "image" | "volume", name: string): Promise<T | null> {
  try {
    const { stdout } = await engine.run([kind, "inspect", name]);
    return (JSON.parse(stdout) as T[])[0] ?? null;
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

/** Podman answers, whichever client asks. */
export const isPodman = (engine: ContainerEngine): boolean => (engine.server ?? engine.name) === "podman";

export const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
