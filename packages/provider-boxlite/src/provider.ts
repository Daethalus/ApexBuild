// Puts the parts together.
import { SANDBOX_DEFAULT_CPUS, SANDBOX_DEFAULT_MEMORY_MIB } from "@apex/protocol/worker-settings";
import type { SandboxProvider } from "@apex/provider";
import type { EngineProviderOptions } from "@apex/provider/engine";

import { type HelperOptions, shareHelper } from "./helper.ts";
import { Images } from "./images.ts";
import type { ContainerParts } from "./parts.ts";
import { boxEnv, startSandbox } from "./sandbox.ts";
import { sessionData } from "./session-data.ts";

export async function connectProvider(
  options: EngineProviderOptions,
  parts: ContainerParts,
  tuning: Pick<HelperOptions, "readyTimeoutMs" | "restartDelaysMs"> = {},
): Promise<SandboxProvider> {
  const { engine, settings, apexImage, log } = options;
  const { helper, release } = shareHelper({ ...options, parts, ...tuning });
  const closed = new AbortController();
  // Who this is, among the providers that share the helper.
  const owner = {};
  const close = async () => {
    closed.abort();
    helper.defaultImages.delete(owner);
    await release();
  };

  const images = new Images(engine, helper);
  let defaultImage: string;
  try {
    await helper.ready();
    const { key, tried } = await images.prepareDefault(owner, settings.defaultImage ?? apexImage, apexImage, {
      log: (text) => text.trim() && log(text.trim()),
    });
    // The first claim would find out too, but by failing somebody's run.
    if (!tried) await helper.request({ type: "probe", image: key });
    defaultImage = key;
  } catch (error) {
    await close().catch((problem) => log(`Couldn't remove the sandbox helper: ${problem.message}`));
    throw error;
  }

  return {
    name: "boxlite",
    isolation: "vm",
    images,
    sessionData: sessionData(helper, closed.signal, log),
    create: (spec, signal) =>
      startSandbox({
        helper,
        spec,
        signal,
        image: spec.imageId ?? defaultImage,
        cpus: settings.cpus ?? SANDBOX_DEFAULT_CPUS,
        memoryMib: settings.memoryMib ?? SANDBOX_DEFAULT_MEMORY_MIB,
        env: boxEnv(options.env, spec.env),
        log,
      }),
    close,
  };
}
