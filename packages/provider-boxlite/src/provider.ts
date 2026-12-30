// Puts the parts together.
import { SANDBOX_DEFAULT_CPUS, SANDBOX_DEFAULT_MEMORY_MIB } from "@apex/protocol/worker-settings";
import type { Sandbox, SandboxProvider, SandboxSpec } from "@apex/provider";
import type { EngineProviderOptions } from "@apex/provider/engine";
import {
  bothKinds, containerEnvironment, ContainerImages, deleteOldRelayVolumes, deleteOldRuntimeVolumes, ensureApexImage, extraCertificates,
  type HelperContext, openRuntimeVolume, prepareDefaultImage, removeLeftovers, RepositoryCopies, type SelfSources, SessionVolumes,
} from "@apex/provider-container";

import { type HelperOptions, shareHelper } from "./helper.ts";
import { Images } from "./images.ts";
import { HelperParts } from "./parts.ts";
import { BOX_COPIES, BOX_PREPARED } from "./protocol.ts";
import { privateProxies } from "./proxies.ts";
import { startSandbox } from "./sandbox.ts";
import { sessionData } from "./session-data.ts";

/** For tests. */
export type ProviderInternals = Pick<HelperOptions, "readyTimeoutMs" | "restartDelaysMs"> & {
  self?: SelfSources;
  platform?: string;
  measureDelayMs?: number;
};

/** Rejects, with a message for a person, when sandboxes couldn't work. */
export async function createBoxliteProvider(options: EngineProviderOptions, internals: ProviderInternals = {}): Promise<SandboxProvider> {
  const { engine, settings, backendUrl, log, signal = new AbortController().signal } = options;
  const { self, platform, measureDelayMs, ...tuning } = internals;
  const context: HelperContext = { engine, owner: { installId: options.installId, workerId: options.workerId }, log };
  // First: an earlier process's containers could still write to the sessions' files.
  await removeLeftovers(engine, context.owner, log, signal);
  const apexImage = await ensureApexImage(engine, options.apexImage, log, signal);
  const runtime = await openRuntimeVolume(context, apexImage, signal);

  const parts = () =>
    new HelperParts({ ...context, backendUrl, reference: options.apexImage, apexImage, ...(self && { self }), ...(platform && { platform }) });
  const { helper, release } = shareHelper({ ...context, parts, ...tuning });
  const maker = new ContainerImages({ ...context, arch: apexImage.arch, runtime: runtime.options });
  const images = new Images(engine, helper, maker);
  // Those of containers, from before the sandbox was turned on.
  const volumes = new SessionVolumes({
    ...context,
    image: apexImage.id,
    runtime: runtime.options,
    unused: true,
    ...(measureDelayMs !== undefined && { measureDelayMs }),
  });
  const closed = new AbortController();
  // Who this is, among the providers that share the helper.
  const user = {};
  const close = async () => {
    closed.abort();
    await volumes.close();
    helper.defaultImages.delete(user);
    await release();
    runtime.release();
  };

  const prepare = async () => {
    await helper.ready();
    signal.throwIfAborted();
    const image = await prepareDefaultImage(context, { defaultImage: settings.defaultImage, apexImage, runtime: runtime.options, signal });
    const hooks = { log: (text: string) => text.trim() && log(text.trim()) };
    const { key, tried } = await images.prepareDefault(user, image, hooks, signal);
    // The first claim would find out too, but by failing somebody's run.
    if (!tried) await helper.request({ type: "probe", image: key }, { signal });
    await deleteOldRuntimeVolumes(context);
    await deleteOldRelayVolumes(context);
    signal.throwIfAborted();
    return key;
  };
  const preparing = prepare();
  let defaultImage: string;
  try {
    defaultImage = await unlessAborted(preparing, signal);
  } catch (error) {
    // Ends the helper, unless another provider has it, and with it whatever is under way there.
    await close();
    await preparing.catch(() => {});
    throw error;
  }

  const proxies = privateProxies(options.env);
  if (proxies.length) log(`Sandboxes can't use ${proxies.join(" and ")}: they reach public addresses only, and that proxy has a private one.`);
  const env = containerEnvironment(options.env);
  const extraCa = extraCertificates(options.env, log);
  const repositories = new RepositoryCopies({ ...context, image: apexImage.id, runtime: runtime.options, kind: "vm", env: options.env });
  const create = async (spec: SandboxSpec, creation: AbortSignal): Promise<Sandbox> => {
    const copies = await repositories.use(spec.repositories ?? []);
    try {
      const sandbox = await startSandbox({
        helper,
        spec,
        repositories: copies.ids,
        signal: creation,
        image: spec.imageId ?? defaultImage,
        cpus: settings.cpus ?? SANDBOX_DEFAULT_CPUS,
        memoryMib: settings.memoryMib ?? SANDBOX_DEFAULT_MEMORY_MIB,
        env: { ...env, ...spec.env, APEX_REPOSITORY_COPIES: BOX_COPIES, APEX_PREPARED_WORKSPACE: BOX_PREPARED },
        ...(extraCa && { extraCa }),
        log,
      });
      void sandbox.exited.then(copies.release);
      return sandbox;
    } catch (error) {
      copies.release();
      throw error;
    }
  };
  return {
    name: "boxlite",
    isolation: "vm",
    images,
    sessionData: bothKinds(sessionData(helper, closed.signal, log), volumes),
    repositories,
    create,
    close,
  };
}

function unlessAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const stop = () => reject(new Error("Stopped."));
    if (signal.aborted) stop();
    signal.addEventListener("abort", stop, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}
