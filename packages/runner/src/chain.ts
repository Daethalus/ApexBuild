// An agent can have several models, each with the runtime that runs it. They
// come in the order to try them: the backend sorted them by priority and chose
// whose turn it is among those with the same one. A runtime that isn't available in this runner, or that
// fails before writing any of the reply (bad credentials, an unknown model,
// a missing binary), hands the run over to the next one. When the user has
// several model secrets a runtime can use, it is first tried with each of them,
// in the order the backend chose: a used-up plan or a revoked key shouldn't
// cost the run its model. Once a reply has
// started, a failure ends the run: the user has already seen part of it.
import type { Agent, AgentOutcome, Confinement } from "@apex/agent";
import type { ModelSecretChoice } from "@apex/protocol/model-secrets";
import type { AssignedRuntime } from "@apex/protocol/runner";

import type { LoadedRuntime } from "./runtimes.ts";

export type ChainHooks = {
  load(id: string): Promise<LoadedRuntime>;
  /** The secrets to try the runtime at `index` with, best first. None: what is in the environment. */
  secrets?(index: number): readonly ModelSecretChoice[];
  /**
   * One attempt with a fresh reply. `started` says whether the attempt wrote
   * anything the user can see.
   */
  run(
    agent: Agent,
    runtime: AssignedRuntime,
    secret?: ModelSecretChoice
  ): Promise<{ outcome: AgentOutcome; started: boolean }>;
  /** About to try `runtime`; `index` 0 is the first. */
  onAttempt(runtime: AssignedRuntime, index: number): void;
  /**
   * `runtime` failed before replying and the run moves on to `next`. The run
   * may still succeed, so this is the only trace of it.
   */
  onNextRuntime?(runtime: AssignedRuntime, error: string, next: AssignedRuntime): void;
  /** The same, when `runtime` is tried again with the secret `next`. */
  onNextSecret?(runtime: AssignedRuntime, error: string, secret: ModelSecretChoice, next: ModelSecretChoice): void;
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
      const secrets = hooks.secrets?.(index) ?? [];
      const errors: string[] = [];
      for (const [i, secret] of (secrets.length ? secrets : [undefined]).entries()) {
        const { outcome, started } = await hooks.run(loaded.agent, runtime, secret);
        if (outcome.status !== "failed" || started || hooks.signal.aborted) return outcome;
        errors.push(outcome.error);
        const next = secrets[i + 1];
        if (!secret || !next) break;
        hooks.log(
          `${runtimeLabel(runtime)} failed before replying with the model secret "${secret.label}": ${outcome.error} ` +
            `Trying "${next.label}".`
        );
        hooks.onNextSecret?.(runtime, outcome.error, secret, next);
      }
      error =
        new Set(errors).size === 1 ? errors[0] : errors.map((each, i) => `With "${secrets[i].label}": ${each}`).join(" ");
    }
    const next = runtimes[index + 1];
    hooks.log(
      `${runtimeLabel(runtime)} failed before replying: ${error}` +
        (next ? ` Trying ${runtimeLabel(next)}.` : "")
    );
    if (next && !hooks.signal.aborted) hooks.onNextRuntime?.(runtime, error, next);
    failures.push({ runtime, error });
  }
  return { status: "failed", error: summarize(failures) };
}

/** The run's error once every runtime failed. With a single runtime, just its error. */
function summarize(failures: { runtime: AssignedRuntime; error: string }[]) {
  if (failures.length === 1) return failures[0].error;
  if (!failures.length) return "The agent has no runtime to run with.";
  return failures.map(({ runtime, error }) => `${runtimeLabel(runtime)}: ${error}`).join(" ");
}
