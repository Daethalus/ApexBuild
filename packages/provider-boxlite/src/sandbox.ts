// One run's sandbox, as the worker sees it: a request to the helper that lasts
// as long as the box.
import { createHash } from "node:crypto";

import { MODEL_CREDENTIAL_ENV } from "@apex/protocol/model-secrets";
import { type Sandbox, SANDBOX_OUTPUT_TAIL_CHARS, type SandboxExitInfo, type SandboxSpec } from "@apex/provider";
import { allowlistedEnv } from "@apex/provider-local";

import type { Helper } from "./helper.ts";
import type { BoxExit, HelperEvent } from "./protocol.ts";

const STDERR_TAIL_CHARS = 4_096;
/** The helper ends the box at the deadline. This long after it, this side stops waiting for that. */
const DEADLINE_GRACE_MS = 30_000;
/** `destroy` gives up waiting after this: a stuck helper must not hold the worker. */
const DESTROY_WAIT_MS = 45_000;

/**
 * What of the allowlist means something in a VM. Not PATH, HOME or a
 * certificate's file: those are places on the worker's machine.
 */
const FROM_WORKER = new Set([
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "TZ",
  "APEX_SHELL_ALLOWED_DOMAINS",
  "APEX_GIT_ALLOWED_PROTOCOLS",
  "APEX_ENABLE_SCRIPTED_RUNTIME",
  ...MODEL_CREDENTIAL_ENV,
]);

export function boxEnv(workerEnv: Readonly<Record<string, string | undefined>>, specEnv: Record<string, string>): Record<string, string> {
  return {
    ...Object.fromEntries(Object.entries(allowlistedEnv(workerEnv)).filter(([name]) => FROM_WORKER.has(name))),
    APEX_CREDENTIAL_ENV: MODEL_CREDENTIAL_ENV.join(","),
    ...specEnv,
  };
}

export type StartOptions = {
  helper: Helper;
  spec: SandboxSpec;
  signal: AbortSignal;
  image: string;
  cpus: number;
  memoryMib: number;
  env: Record<string, string>;
  log(...args: unknown[]): void;
};

export async function startSandbox({ helper, spec, signal, image, cpus, memoryMib, env, log }: StartOptions): Promise<Sandbox> {
  const aborted = () => new Error("The sandbox creation was aborted.");
  if (signal.aborted) throw aborted();
  const tag = `[run ${spec.runId.slice(0, 12)}/${spec.attempt}]`;
  // A run's id may hold what a box's name can't.
  const id = `run-${createHash("sha256").update(spec.runId).digest("hex").slice(0, 20)}-${spec.attempt}`;

  let output = "";
  let stderr = "";
  let started!: () => void;
  const begun = new Promise<"started">((resolve) => (started = () => resolve("started")));
  const onEvent = (event: HelperEvent) => {
    if (event.type === "started") started();
    else if (event.type === "progress") log(tag, event.text);
    else if (event.type === "output") {
      output = (output + event.text).slice(-SANDBOX_OUTPUT_TAIL_CHARS);
      if (event.stream === "stderr") stderr = (stderr + event.text).slice(-STDERR_TAIL_CHARS);
      for (const line of event.text.split(/\r?\n/)) if (line) log(tag, line);
    }
  };

  // Ending the request is what ends the box.
  const stop = new AbortController();
  const ended: Promise<{ exit: BoxExit } | { error: Error }> = helper
    .request(
      {
        type: "run",
        run: {
          box: id,
          image,
          cpus,
          memoryMib,
          timeoutMs: spec.timeoutMs,
          env,
          token: spec.runToken,
          ...(spec.session && { sessionId: spec.session.id }),
        },
      },
      { signal: stop.signal, onEvent },
    )
    .then((exit) => ({ exit }), (error) => ({ error }));

  const onAbort = () => stop.abort();
  signal.addEventListener("abort", onAbort, { once: true });
  const first = await Promise.race([begun, ended]);
  signal.removeEventListener("abort", onAbort);
  if (first !== "started" || signal.aborted) {
    stop.abort();
    // Gone before the worker hears of it, so it can start the run again.
    const result = await ended;
    if (signal.aborted) throw aborted();
    throw "error" in result ? result.error : new Error("The sandbox ended before the runner started.");
  }

  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<SandboxExitInfo>((resolve) => {
    timer = setTimeout(
      () => {
        stop.abort();
        resolve(describe({ cause: "deadline", code: null, signal: null }));
      },
      Math.min(spec.timeoutMs + DEADLINE_GRACE_MS, 2 ** 31 - 1),
    );
    timer.unref();
  });
  const over = ended.then((result): SandboxExitInfo => {
    clearTimeout(timer);
    if ("exit" in result) return describe(result.exit);
    // The connection broke, and the helper ends a box that lost its own.
    return {
      ok: false,
      reason: stop.signal.aborted ? STOPPED : `The sandbox was lost: ${result.error.message}`,
      ...(output && { output }),
    };
  });

  function describe({ cause, code, signal, detail }: BoxExit): SandboxExitInfo {
    if (cause === "runner" && code === 0) return { ok: true, exitCode: 0, signal: null };
    const reasons = {
      runner: lastLine(stderr) ?? (signal ? `The runner was killed (${signal}).` : `The runner exited with code ${code}.`),
      memory: `The run needed more than the ${memoryMib} MiB of memory a sandbox has on this worker.`,
      deadline: "The sandbox exceeded its time limit.",
      vm: `The sandbox's VM stopped unexpectedly${detail ? ` (${detail.slice(0, 200)})` : ""}.`,
      destroyed: STOPPED,
    };
    return { ok: false, reason: reasons[cause], exitCode: code, signal, ...(output && { output }) };
  }

  let destroyed: Promise<void> | undefined;
  return {
    id,
    runId: spec.runId,
    attempt: spec.attempt,
    exited: Promise.race([over, late]),
    output: () => output,
    destroy: () =>
      (destroyed ??= (async () => {
        stop.abort();
        let wait: NodeJS.Timeout | undefined;
        await Promise.race([ended, new Promise((resolve) => (wait = setTimeout(resolve, DESTROY_WAIT_MS)))]);
        clearTimeout(wait);
      })()),
  };
}

const STOPPED = "The sandbox was stopped.";

/** The last line on stderr, as a short reason for a person. */
function lastLine(text: string): string | undefined {
  const line = text.trim().split(/\r?\n/).at(-1)!.replace(/^Fatal:\s*/, "").trim();
  if (!line) return undefined;
  return line.length > 300 ? `${line.slice(0, 299)}…` : line;
}
