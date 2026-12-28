// The real providers. Docker's, Podman's and BoxLite's packages are loaded
// when they are needed first.
import { createLocalProvider } from "@apex/provider-local";
import type { EngineProviderOptions } from "@apex/provider/engine";

import type { ProviderSource } from "./runtimes.ts";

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
