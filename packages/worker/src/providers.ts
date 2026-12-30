// The real providers. Docker's, Podman's and BoxLite's packages are loaded
// when they are needed first.
import { createLocalProvider } from "@apex/provider-local";
import type { EngineProviderOptions } from "@apex/provider/engine";

import type { ProviderSource } from "./runtimes.ts";
import type { SelfUpdate } from "./updater.ts";

export type ProviderSourceOptions = {
  backendUrl: string;
  sandboxRoot: string;
  runnerEntry: string;
  denyRead?: readonly string[];
  apexImage: string | null;
  release: string | null;
  env: Readonly<Record<string, string | undefined>>;
  log(...args: unknown[]): void;
};

export function realProviders(options: ProviderSourceOptions): ProviderSource {
  const { env, log } = options;
  return {
    async detect(engine) {
      const { detect } = await import("@apex/provider-container");
      return detect({ engine, apexImage: options.apexImage, release: options.release, env, log });
    },
    async leftOn(name, { installId, workerId }, free) {
      const container = await import("@apex/provider-container");
      const { engine, apexImage, capabilities } = await container.detect({ engine: name, apexImage: options.apexImage, release: options.release, env, log });
      const owner = { installId, workerId };
      const { reason } = capabilities[name];
      if (!engine && !/isn't installed|command here is Podman's/.test(reason ?? "")) throw new Error(reason);
      if (!engine || !free(engine)) return null;
      const volumes = await container.listVolumes(engine, owner);
      if (!volumes.length || !free(engine)) return null;
      const context = { engine, owner, log };
      const image = await container.inspectImage(engine, apexImage);
      await container.removeLeftovers(engine, owner, log);
      if (!free(engine)) return null;
      const sandboxFiles = container.sandboxVolumes(owner).files;
      const files = volumes.some((volume) => volume === sandboxFiles || /-(files|archive)-/.test(volume));
      const runtime = files && image ? await container.openRuntimeVolume(context, image) : null;
      const store = container.SessionVolumes.leftOn({ ...context, image: image?.id ?? null, runtime: runtime?.options ?? [] });
      // Pulled, built or converted again when they are needed.
      if (free(engine)) {
        await new container.ContainerImages({ ...context, arch: image?.arch ?? "", runtime: [] }).prune(new Set());
        await store.deleteImages();
        await container.deleteOldRelayVolumes(context);
        await container.deleteOldRuntimeVolumes(context);
      }
      if (!files) {
        if (free(engine)) await store.deleteCopies();
        await store.close();
        return null;
      }
      return {
        ...store,
        engine,
        close: async () => {
          await store.close();
          runtime?.release();
        },
      };
    },
    async create({ installId, workerId, settings }, detected, signal) {
      if (settings.runtime === "local") {
        return createLocalProvider({
          runnerEntry: options.runnerEntry,
          sandboxRoot: options.sandboxRoot,
          owner: workerId,
          ...(options.denyRead && { denyRead: options.denyRead }),
          env,
          log,
        });
      }
      // Never another runtime instead of the one that was chosen.
      if (settings.runtime !== "container") {
        throw new Error(`This worker doesn't know the runtime "${String(settings.runtime)}". Update it.`);
      }
      if (!detected?.engine) throw new Error("Neither Docker nor Podman answers on this machine.");
      const engineOptions: EngineProviderOptions = {
        engine: detected.engine,
        installId,
        workerId,
        apexImage: detected.apexImage,
        settings,
        backendUrl: options.backendUrl,
        env,
        log,
        signal,
      };
      if (settings.sandbox) return (await import("@apex/provider-boxlite")).createBoxliteProvider(engineOptions);
      return (await import("@apex/provider-container")).createContainerProvider(engineOptions);
    },
  };
}

/** The container this process runs in, replaced by one of another build. */
export function realSelfUpdate(build: string, env: Readonly<Record<string, string | undefined>>): SelfUpdate {
  const container = () => import("@apex/provider-container");
  return {
    build,
    problem: async (engine) => (await container()).whyNotUpdatable(engine, { env }),
    download: async (engine, next, signal) => (await container()).downloadBuild(engine, next, signal),
    replace: async (engine, next) => (await container()).startReplacement(engine, next, { env }),
  };
}

/** What the helper container of an update does: `replaceContainer` of `@apex/provider-container`. */
export async function replaceWorkerContainer(id: string, build: string, log: (...args: unknown[]) => void): Promise<void> {
  const { CliEngine, replaceContainer } = await import("@apex/provider-container");
  // ApexBuild's image has Docker's client alone, which drives Podman too.
  await replaceContainer(new CliEngine({ name: "docker", env: process.env }), id, build, log);
}
