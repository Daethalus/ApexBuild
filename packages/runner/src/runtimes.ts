// Agent runtimes this runner can host, by `AssignedRuntime.id` (the ids the
// backend's runtime catalog uses). Each one is
// a package exporting `createAgent(): Agent` from `@apex/agent`, loaded only
// when a run uses it. To add a runtime, add its package here and its entry
// to the catalog.
import type { Agent } from "@apex/agent";
import type { RuntimeModelsReport } from "@apex/protocol/runner";

import { errorMessage } from "./backend.ts";
import { log } from "./log.ts";

type RuntimeModule = { createAgent(): Agent };

const runtimes: Record<string, () => Promise<RuntimeModule>> = {
  "claude-agent-sdk": () => import("@apex/agent-claude-sdk"),
  "codex-sdk": () => import("@apex/agent-codex"),
  "pi-coding-agent": () => import("@apex/agent-pi"),
};

// Deterministic runtime for integration tests; never registered in a normal
// run.
if (process.env.APEX_ENABLE_SCRIPTED_RUNTIME === "1") {
  runtimes.scripted = () => import("./scripted.ts");
}

export type LoadedRuntime = { status: "ok"; agent: Agent } | { status: "unavailable"; reason: string };

/** The agent for runtime `id`, or why this runner can't provide it. */
export async function loadRuntime(id: string): Promise<LoadedRuntime> {
  const load = Object.hasOwn(runtimes, id) ? runtimes[id] : undefined;
  if (!load) return { status: "unavailable", reason: "not installed in this runner" };
  try {
    return { status: "ok", agent: (await load()).createAgent() };
  } catch (err) {
    return {
      status: "unavailable",
      reason: `failed to load (${err instanceof Error ? err.message : String(err)})`,
    };
  }
}

/**
 * Load every runtime's code before the runner fetches its job. Fetching the
 * job starts the run's lease, and in a fresh sandbox `import()` blocks
 * the event loop for seconds (cold disk, type stripping), long enough for the
 * backend to give the run up before the first heartbeat. A runtime that fails
 * to load says why later, from `loadRuntime`.
 */
export async function preloadRuntimes(): Promise<void> {
  await Promise.allSettled(Object.values(runtimes).map((load) => load()));
}

/**
 * The models every runtime in this runner offers. A runtime whose discovery
 * fails is left out, so the backend keeps the last catalog reported for it
 * instead of replacing it with an empty list.
 */
export async function listRuntimeModels(): Promise<RuntimeModelsReport> {
  const entries = await Promise.all(
    Object.entries(runtimes).map(async ([id, load]): Promise<RuntimeModelsReport["runtimes"][number] | null> => {
      try {
        const models = await (await load()).createAgent().listModels();
        return { id, models };
      } catch (err) {
        log(`Could not discover ${id} models: ${errorMessage(err)}`);
        return null;
      }
    })
  );
  return { runtimes: entries.filter((entry) => entry !== null) };
}
