// Reports the model catalog this runner offers, including the thinking or
// effort levels each model supports. The agent model pickers and the
// workers page use it, so a model is only offered when a worker in this
// environment actually reports it. A run's runner reports at startup and then
// once a minute; a model check's runner reports once and exits.
import type { AssignedEndpoint } from "@apex/protocol/model-endpoints";
import type { DiscoveryAssignment, RuntimeModelsReport } from "@apex/protocol/runner";

import type { Backend } from "./backend.ts";
import { errorMessage } from "./backend.ts";
import { log } from "./log.ts";
import { endpointReader } from "./model-endpoints.ts";
import { applyModelSecrets } from "./model-secrets.ts";
import { listRuntimeModels } from "./runtimes.ts";

/** What the runtimes offer here, and what the user's own endpoints do. */
function catalogReader(endpoints: readonly AssignedEndpoint[]): () => Promise<RuntimeModelsReport> {
  const readEndpoints = endpointReader(endpoints);
  return async () => {
    const [report, own] = await Promise.all([listRuntimeModels(), readEndpoints()]);
    return own.length ? { ...report, endpoints: own } : report;
  };
}

/**
 * A model check: discover every runtime's models with the workspace's model
 * secrets and report them once. The report ends the check, also when it is
 * empty (every runtime's discovery failed; the log above says why).
 */
export async function runModelCheck(backend: Backend, job: DiscoveryAssignment): Promise<void> {
  const secrets = applyModelSecrets(job.modelSecrets);
  log(
    `Model check ${job.discoveryId}${secrets.length ? ` with the workspace's ${secrets.join(", ")}` : ""}.`
  );
  const catalog = await catalogReader(job.modelEndpoints ?? [])();
  for (const endpoint of catalog.endpoints ?? []) {
    log(`${endpoint.baseUrl}: ${"error" in endpoint ? endpoint.error : `${endpoint.models.length} models`}`);
  }
  const summary = catalog.runtimes.map((r) => `${r.id} (${r.models.length})`).join(", ");
  log(summary ? `Reporting ${summary}.` : "No runtime reported its models.");
  if (!(await backend.reportRuntimeModels(catalog, true))) {
    log("The backend no longer accepts this model check.");
  }
}

/** How often the catalog is refreshed. New models and credentials show up within a minute. */
export const MODEL_REPORT_INTERVAL_MS = 60_000;

/**
 * Start reporting. Returns a function that stops the timer; an in-flight
 * report finishes, but its result is still safe to send.
 */
export function startModelReporter(backend: Backend, endpoints: readonly AssignedEndpoint[] = []): () => void {
  const readCatalog = catalogReader(endpoints);
  let stopped = false;
  let reporting = false;

  const report = async () => {
    if (stopped || reporting) return;
    reporting = true;
    try {
      const catalog = await readCatalog();
      if (!catalog.runtimes.length && !catalog.endpoints) return;
      if (!(await backend.reportRuntimeModels(catalog))) stopped = true;
    } catch (err) {
      // A transient failure is retried on the next tick; the last report
      // stays in place in the meantime.
      log("Could not report the runtime models:", errorMessage(err));
    } finally {
      reporting = false;
    }
  };

  void report();
  const timer = setInterval(() => void report(), MODEL_REPORT_INTERVAL_MS);
  timer.unref();

  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
