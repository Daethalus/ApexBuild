// Pi's model runtime, with its model catalog kept current from pi.dev. Pi
// ships a model list frozen at its release, and providers like OpenCode Go add
// and retire models every few days. With network allowed, Pi overlays the newer
// catalog pi.dev publishes for each provider that has credentials; a catalog
// older than Pi's own data is ignored. Pi only adds and updates models this
// way: one the provider retired stays listed until Pi itself is updated.
import { InMemoryModelsStore } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";

/** How long the first runtime waits for pi.dev before going on with Pi's built-in catalog. */
export const CATALOG_TIMEOUT_MS = 3_000;

/** pi.dev's catalogs, shared by every runtime in this process. */
const modelsStore = new InMemoryModelsStore();

/** The first runtime's catalog refresh; the others wait for it, then read the store. */
let catalogRefresh: Promise<unknown> | undefined;

export type ModelRuntimeOptions = {
  /** Where pi.dev's catalog is served (tests point it at a local server). */
  catalogBaseUrl?: string;
};

/**
 * An isolated runtime: no host `models.json`, credentials from the environment
 * (the workspace's model secrets, or the runner's own) or a local Pi login
 * outside a sandbox.
 *
 * Only the first runtime in a process asks pi.dev, with one request per
 * provider that has credentials, for at most `CATALOG_TIMEOUT_MS`. The rest
 * wait for that answer and take the catalogs from the shared store without a
 * request. So the minute model reports, the run and its title fetch once, and
 * an unreachable pi.dev costs one wait, not one per runtime. Pi doesn't record
 * a refresh that timed out, so its own four-hour freshness check alone would
 * wait again every time. A runner serves one job and applies its model secrets
 * before any runtime is made, so the providers worth asking don't change.
 * `PI_OFFLINE` turns the fetch off.
 */
export async function createModelRuntime(options: ModelRuntimeOptions = {}): Promise<ModelRuntime> {
  if (catalogRefresh) {
    await catalogRefresh;
    return ModelRuntime.create({ modelsPath: null, modelsStore });
  }
  const runtime = ModelRuntime.create({
    modelsPath: null,
    modelsStore,
    allowModelNetwork: true,
    modelRefreshTimeoutMs: CATALOG_TIMEOUT_MS,
    catalogBaseUrl: options.catalogBaseUrl,
  }).then(async (created) => {
    // The timeout also cancels Pi's availability pass, which would leave the
    // snapshot `selectModel` reads empty; this one is local and takes ms.
    await created.getAvailable();
    return created;
  });
  catalogRefresh = runtime.catch(() => undefined);
  return runtime;
}

/**
 * The OpenCode Go key a run would use, or undefined without one. Pi resolves it:
 * its own login, where the key can also be a command or a variable's name, then
 * `OPENCODE_API_KEY`. Only as `opencode-go`: a login to OpenCode Zen
 * (`opencode`) isn't the subscription.
 */
export async function openCodeGoKey(): Promise<string | undefined> {
  const runtime = await ModelRuntime.create({ modelsPath: null, modelsStore, refreshOnCreate: false });
  return (await runtime.getAuth("opencode-go"))?.auth.apiKey || undefined;
}
