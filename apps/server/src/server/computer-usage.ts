// Plan limits of this computer's own Claude, Codex and Pi sign-ins, for
// `local` mode. A short-lived runner process reads them
// (`packages/runner/src/computer-usage.ts`) with the environment a run gets,
// so the agent SDKs and the credentials stay out of this process, and only the
// finished usage comes back.
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { nodeEnv } from "@apex/agent/node";
import type { ComputerUsageProviderId, ProviderUsage } from "@apex/protocol/model-usage";
import { allowlistedEnv, killTree } from "@apex/provider-local";
import type { ComputerUsageAnswer } from "@apex/runner/computer-usage";

import { findRunner } from "../worker.ts";
import { runnerEntry } from "./config.ts";

/** Longer than each request a reader makes; a cold start alone takes a few seconds. */
const TIMEOUT_MS = 30_000;

const NAMES: Record<ComputerUsageProviderId, string> = { anthropic: "Claude", openai: "Codex", "opencode-go": "OpenCode Go" };

/** The processes at work, to end them with the server. */
const running = new Set<number>();

export async function stopComputerUsage(): Promise<void> {
  for (const pid of running) killTree(pid);
  // Each deletes its folder at its end.
  await Promise.allSettled(reads);
}

/** The reads that aren't over. */
const reads = new Set<Promise<unknown>>();

/** The usage behind the computer's own sign-in for `provider`. Never throws. */
export function readComputerUsage(
  provider: ComputerUsageProviderId,
  { timeoutMs = TIMEOUT_MS }: { timeoutMs?: number } = {}
): Promise<ComputerUsageAnswer> {
  const reading = read(provider, timeoutMs).finally(() => reads.delete(reading));
  reads.add(reading);
  return reading;
}

async function read(provider: ComputerUsageProviderId, timeoutMs: number): Promise<ComputerUsageAnswer> {
  const failed = (message: string): ComputerUsageAnswer => ({
    usage: {
      provider,
      name: NAMES[provider],
      state: "error",
      source: "computer",
      plan: null,
      windows: [],
      message,
      checkedAt: new Date().toISOString(),
    },
    probed: false,
  });
  const entry = runnerEntry() ?? findRunner();
  if (!entry) return failed("The limits can't be read: this installation has no runner.");

  let dir: string | undefined;
  try {
    // Claude Code looks at its working directory, so it gets an empty one.
    dir = await mkdtemp(path.join(tmpdir(), "apex-usage-"));
    const answer = await ask(entry, provider, dir, timeoutMs);
    if (answer.usage?.provider === provider) return answer;
    throw new Error("it gave no usage");
  } catch (err) {
    console.error(`[usage] Reading ${NAMES[provider]}'s limits failed: ${err instanceof Error ? err.message : err}.`);
    return err instanceof TimeoutError
      ? failed(`Reading ${NAMES[provider]}'s limits took too long. Try again later.`)
      : failed(`${NAMES[provider]}'s limits couldn't be read with this computer's sign-in. Try again later.`);
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
  }
}

class TimeoutError extends Error {}

/** Start the runner's job and wait for its answer and its end. */
function ask(entry: string, provider: ComputerUsageProviderId, dir: string, timeoutMs: number): Promise<ComputerUsageAnswer> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [entry, "model-usage", provider], {
      cwd: dir,
      env: { ...allowlistedEnv(process.env), TMPDIR: dir, TMP: dir, TEMP: dir, ...nodeEnv() },
      // What it prints isn't masked, so nobody reads it.
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      windowsHide: true,
      // A process group, for `killTree`.
      detached: process.platform !== "win32",
    });
    const { pid } = child;
    if (pid) running.add(pid);
    let answer: ComputerUsageAnswer | undefined;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      if (pid) killTree(pid);
    }, timeoutMs);
    child.on("message", (message) => (answer = message as ComputerUsageAnswer));
    child.on("error", (err) => {
      clearTimeout(timer);
      if (pid) running.delete(pid);
      reject(err);
    });
    child.on("exit", () => {
      if (!pid) return;
      running.delete(pid);
      try {
        // What it started ends with it, as after a run.
        if (process.platform !== "win32") process.kill(-pid, "SIGKILL");
      } catch {
        // Nothing was left.
      }
    });
    // An answer may still be in the channel when the process has ended.
    let open = 2;
    const ended = () => {
      if (--open) return;
      clearTimeout(timer);
      if (answer) resolve(answer);
      else if (timedOut) reject(new TimeoutError(`it took longer than ${timeoutMs / 1000} s`));
      else reject(new Error(`its process ended with ${child.signalCode ?? `code ${child.exitCode}`}`));
    };
    child.on("exit", ended);
    child.on("disconnect", ended);
  });
}
