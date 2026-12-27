// Running the git CLI without a shell. Every command the backend and the
// runner run goes through here, so the safe environment and redaction are
// applied in one place.
import { execFile } from "node:child_process";

import { gitEnv, type GitAuth } from "./env.ts";
import { redact } from "./url.ts";

/** Output kept from one command; larger output is a `GitError`. */
const MAX_OUTPUT_BYTES = 10 * 1024 * 1024;

export type RunGitOptions = {
  cwd: string;
  /** Sent only to the repository's own origin (scheme, host and port). */
  auth?: { origin: string } & GitAuth;
  /** For commits the runner makes itself. */
  author?: { name: string; email: string };
  /** An empty directory used as core.hooksPath. */
  hooksDir: string;
  timeoutMs: number;
  signal?: AbortSignal;
  /** No transports, including a partial clone's implicit lazy fetches. */
  offline?: boolean;
};

export class GitError extends Error {
  readonly exitCode: number | null;
  readonly stderr: string;
  readonly stdout: string;

  constructor(
    message: string,
    exitCode: number | null,
    stderr = "",
    stdout = "",
    options?: { cause?: unknown }
  ) {
    super(message, options);
    this.name = "GitError";
    this.exitCode = exitCode;
    this.stderr = stderr;
    this.stdout = stdout;
  }
}

/**
 * Run git without a shell. Paths and refs that come from agents go after `--`
 * wherever git accepts it, and refs are validated by the callers with
 * `git check-ref-format --branch` first.
 */
export async function runGit(
  args: string[],
  options: RunGitOptions
): Promise<{ stdout: string; stderr: string }> {
  const secrets = options.auth ? [options.auth.token] : [];
  const env = gitEnv(options);
  if (options.offline) {
    env.GIT_ALLOW_PROTOCOL = "";
    env.GIT_NO_LAZY_FETCH = "1";
  }

  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(new GitError("git was stopped.", null));
      return;
    }
    execFile(
      "git",
      args,
      {
        cwd: options.cwd,
        env: env as NodeJS.ProcessEnv,
        windowsHide: true,
        timeout: options.timeoutMs,
        maxBuffer: MAX_OUTPUT_BYTES,
        encoding: "utf8",
        ...(options.signal && { signal: options.signal }),
      },
      (error, stdout, stderr) => {
        const out = String(stdout ?? "");
        const err = String(stderr ?? "");
        if (!error) {
          resolve({ stdout: out, stderr: err });
          return;
        }
        const exitCode =
          typeof (error as { code?: unknown }).code === "number"
            ? ((error as { code: number }).code as number)
            : null;
        const safeError = redact(err, secrets);
        const safeOut = redact(out, secrets);
        const detail = redact(err.trim() || out.trim() || error.message, secrets);
        reject(new GitError(detail || "git failed.", exitCode, safeError, safeOut));
      }
    );
  });
}

/** `git --version` as `[major, minor, patch]`, or null when git isn't on PATH. */
export async function gitVersion(): Promise<[number, number, number] | null> {
  return new Promise((resolve) => {
    execFile(
      "git",
      ["--version"],
      { windowsHide: true, timeout: 10_000, encoding: "utf8" },
      (error, stdout) => {
        if (error) {
          resolve(null);
          return;
        }
        const match = /(\d+)\.(\d+)\.(\d+)/.exec(String(stdout));
        resolve(match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null);
      }
    );
  });
}

