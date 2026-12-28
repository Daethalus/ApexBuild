// Runtime fallback: an agent lists the runtimes to run it with in order, the
// primary first. A runtime that isn't available in this runner, or that
// fails before writing any of the reply (bad credentials, an unknown model,
// a missing binary), hands the run over to the next one. Once a reply has
// started, a failure ends the run: the user has already seen part of it.
import type { Agent, AgentOutcome, Confinement } from "@apex/agent";
import type { AssignedRuntime } from "@apex/protocol/runner";

import type { LoadedRuntime } from "./runtimes.ts";

export type ChainHooks = {
  load(id: string): Promise<LoadedRuntime>;
  /**
   * One attempt with a fresh reply. `started` says whether the attempt wrote
   * anything the user can see.
   */
  run(agent: Agent, runtime: AssignedRuntime): Promise<{ outcome: AgentOutcome; started: boolean }>;
  /** About to try `runtime`; `index` 0 is the primary. */
  onAttempt(runtime: AssignedRuntime, index: number): void;
  /**
   * `runtime` failed before replying and the run moves on to `next`. The run
   * may still succeed, so this is the only trace of it.
   */
  onFallback?(runtime: AssignedRuntime, error: string, next: AssignedRuntime): void;
  /** What this run's sandbox allows; a runtime must be able to enforce it. */
  confinement: Confinement;
  /** `AgentRequest.guardedAdvice`. */
  guardedAdvice?: string;
  signal: AbortSignal;
  log(...args: unknown[]): void;
};

export const runtimeLabel = (r: AssignedRuntime) => `${r.name} · ${r.model.name}`;

export async function runChain(
  runtimes: AssignedRuntime[],
  hooks: ChainHooks
): Promise<AgentOutcome> {
  const failures: { runtime: AssignedRuntime; error: string }[] = [];
  for (const [index, runtime] of runtimes.entries()) {
    if (hooks.signal.aborted) return { status: "aborted" };
    hooks.onAttempt(runtime, index);

    let error: string;
    const loaded = await hooks.load(runtime.id);
    if (loaded.status === "unavailable") {
      error = `${runtime.name} is ${loaded.reason}.`;
    } else if (!(loaded.agent.confinements ?? ["sandbox"]).includes(hooks.confinement)) {
      // Secure by default: a runtime that can't enforce guarded mode can't run
      // on a host that isn't a sandbox.
      error = `${runtime.name} can't run outside a sandbox.${hooks.guardedAdvice ? ` ${hooks.guardedAdvice}` : ""}`;
    } else {
      const { outcome, started } = await hooks.run(loaded.agent, runtime);
      if (outcome.status !== "failed" || started || hooks.signal.aborted) return outcome;
      error = outcome.error;
    }
    const next = runtimes[index + 1];
    hooks.log(
      `${runtimeLabel(runtime)} failed before replying: ${error}` +
        (next ? ` Falling back to ${runtimeLabel(next)}.` : "")
    );
    if (next && !hooks.signal.aborted) hooks.onFallback?.(runtime, error, next);
    failures.push({ runtime, error });
  }
  return { status: "failed", error: summarize(failures) };
}

/** The run's error once every runtime failed. With a single runtime, just its error. */
function summarize(failures: { runtime: AssignedRuntime; error: string }[]) {
  if (failures.length === 1) return failures[0].error;
  if (!failures.length) return "The agent has no runtime to run with.";
  return failures
    .map(
      ({ runtime, error }, i) =>
        `${i === 0 ? "Primary" : `Fallback ${i}`} (${runtimeLabel(runtime)}): ${error}`
    )
    .join(" ");
}
