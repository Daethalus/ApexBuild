// The provider: what is set up once, and a container per run.
import type { ImageStore, Sandbox, SandboxProvider, SandboxSpec, SessionDataStore } from "@apex/provider";
import type { EngineProviderOptions } from "@apex/provider/engine";
import { IMAGE_REFERENCE } from "@apex/protocol/worker-settings";

import { ensureApexImage, fullReference, inspectImage, pullImage, type ImageInfo, type SelfSources } from "./apex-image.ts";
import { ABORTED, runOptions, startRun } from "./container.ts";
import { errorText } from "./engine.ts";
import { containerEnvironment, extraCertificates } from "./environment.ts";
import { GPU_QUERY, gpuOptions, gpuProblem } from "./gpu.ts";
import { runHelper, type HelperContext } from "./helper.ts";
import { checkImage, ContainerImages } from "./images.ts";
import { removeLeftovers, RUN_LABEL, SESSION_LABEL, uniqueName, type Owner } from "./names.ts";
import { deleteOldRelayVolumes, startRelay, type Relay } from "./relay.ts";
import { deleteOldRuntimeVolumes, fillRuntimeVolume, openRuntimeVolume, type RuntimeVolume } from "./runtime-volume.ts";
import { SessionVolumes } from "./session-data.ts";

/** For tests. */
export type ProviderInternals = { self?: SelfSources; platform?: string; measureDelayMs?: number; runWaitMs?: number; startTimeoutMs?: number; retryMs?: number };

type Parts = {
  context: HelperContext;
  apexImage: ImageInfo;
  runtime: RuntimeVolume;
  relay: Relay;
  defaultImage: ImageInfo;
  options: EngineProviderOptions;
  internals: ProviderInternals;
};

class ContainerProvider implements SandboxProvider {
  readonly name = "container";
  readonly isolation = "container" as const;
  readonly images: ImageStore;
  readonly sessionData: SessionDataStore;
  readonly #images: ContainerImages;
  readonly #sessions: SessionVolumes;
  readonly #parts: Parts;
  readonly #env: Record<string, string>;
  readonly #extraCa: string | undefined;
  #defaultImage: ImageInfo;
  /** Set when a container didn't start: somebody may have deleted what it needs. */
  #doubt = false;
  #repairing: Promise<void> | undefined;

  constructor(parts: Parts) {
    this.#parts = parts;
    const { context, apexImage, runtime, options, internals } = parts;
    this.#defaultImage = parts.defaultImage;
    this.#env = containerEnvironment(options.env);
    this.#extraCa = extraCertificates(options.env, options.log);
    this.images = this.#images = new ContainerImages({ ...context, arch: apexImage.arch, runtime: runtime.options });
    this.sessionData = this.#sessions = new SessionVolumes({
      ...context,
      image: apexImage.id,
      runtime: runtime.options,
      ...(internals.measureDelayMs !== undefined && { measureDelayMs: internals.measureDelayMs }),
      ...(internals.runWaitMs !== undefined && { runWaitMs: internals.runWaitMs }),
    });
  }

  async create(spec: SandboxSpec, signal: AbortSignal): Promise<Sandbox> {
    if (signal.aborted) throw new Error(ABORTED);
    const { context, runtime, relay, options, internals } = this.#parts;
    const { engine, owner, log } = context;
    if (this.#doubt) await (this.#repairing ??= this.#repair().finally(() => (this.#repairing = undefined)));

    // Taken in this order, given back together once the container is gone.
    const held: (() => void)[] = [];
    let givenBack = false;
    const giveBack = () => {
      if (givenBack) return;
      givenBack = true;
      for (const release of held.reverse()) release();
    };
    let image = this.#defaultImage;
    let volumes: string[] = [];
    try {
      if (spec.imageId !== undefined) {
        const used = await this.#images.use(spec.imageId);
        if (!used) throw new Error("The workspace's image isn't on this worker anymore.");
        held.push(used.release);
        image = used.image;
      }
      if (spec.session) {
        const files = await this.#sessions.open(spec.session, signal);
        held.push(files.release);
        volumes = ["--volume", files.volume];
      }
    } catch (error) {
      giveBack();
      throw signal.aborted ? new Error(ABORTED) : error;
    }

    try {
      return await startRun(
        {
          engine,
          owner,
          log,
          name: uniqueName(owner, `run-${spec.runId.replace(/[^A-Za-z0-9]/g, "").slice(0, 24)}-${spec.attempt}`),
          image: image.id,
          runId: spec.runId,
          attempt: spec.attempt,
          options: [...runOptions(engine, options.settings), ...runtime.options, ...relay.options, ...volumes],
          labels: { [RUN_LABEL]: spec.runId, ...(spec.session && { [SESSION_LABEL]: spec.session.id }) },
          memoryMib: options.settings.memoryMib,
          input: {
            token: spec.runToken,
            env: { ...this.#env, ...spec.env },
            relay: true,
            ...(this.#extraCa && { extraCa: this.#extraCa }),
          },
          timeoutMs: spec.timeoutMs,
          onGone: giveBack,
          ...(internals.startTimeoutMs !== undefined && { startTimeoutMs: internals.startTimeoutMs }),
          ...(internals.retryMs !== undefined && { retryMs: internals.retryMs }),
        },
        signal
      );
    } catch (error) {
      if (!signal.aborted) this.#doubt = true;
      throw error;
    }
  }

  /** After `docker system prune` the volume or the default image may be gone. */
  async #repair(): Promise<void> {
    const { context, apexImage, runtime, options } = this.#parts;
    if (!(await inspectImage(context.engine, apexImage.id))) {
      const again = await ensureApexImage(context.engine, options.apexImage, context.log);
      if (again.id !== apexImage.id) throw new Error("ApexBuild's image was deleted from this machine and has changed since. Restart the worker.");
    }
    await fillRuntimeVolume(context, apexImage, runtime.name);
    if (!(await inspectImage(context.engine, this.#defaultImage.id))) {
      this.#defaultImage = await prepareDefaultImage(context, options, apexImage, runtime);
    }
    this.#doubt = false;
  }

  async close(): Promise<void> {
    await this.#sessions.close();
    await this.#parts.relay.close();
    this.#parts.runtime.release();
  }
}

/** The image of runs without one of their workspace, tried with what a run gets. */
async function prepareDefaultImage(context: HelperContext, options: EngineProviderOptions, apexImage: ImageInfo, runtime: RuntimeVolume): Promise<ImageInfo> {
  const { engine, log } = context;
  const { defaultImage } = options.settings;
  let image = apexImage;
  if (defaultImage) {
    if (!IMAGE_REFERENCE.test(defaultImage)) throw new Error(`"${defaultImage}" isn't an image name.`);
    log(`Pulling the default image, ${defaultImage}.`);
    // Also when it is here: its tag may have moved on. Without a connection,
    // or for an image that was only built here, the one there is will do.
    const failed = await pullImage(engine, defaultImage).then(
      () => null,
      (error: unknown) => error
    );
    const found = (await inspectImage(engine, fullReference(defaultImage))) ?? (await inspectImage(engine, defaultImage));
    if (!found) throw failed ?? new Error(`${defaultImage} isn't there after pulling it.`);
    if (failed) log(`Using the ${defaultImage} that is already here. ${errorText(failed)}`);
    image = found;
  }
  await checkImage(context, {
    image,
    name: defaultImage ?? "ApexBuild's image",
    arch: apexImage.arch,
    runtime: runtime.options,
    // `runOptions` sets the same user and directory as a helper: the last one counts.
    options: runOptions(engine, options.settings),
  });
  return image;
}

export async function createContainerProvider(options: EngineProviderOptions, internals: ProviderInternals = {}): Promise<SandboxProvider> {
  const { engine, log, settings } = options;
  const owner: Owner = { installId: options.installId, workerId: options.workerId };
  const context: HelperContext = { engine, owner, log };
  // First: an earlier process's containers could still write to the sessions' files.
  await removeLeftovers(engine, owner, log);
  const apexImage = await ensureApexImage(engine, options.apexImage, log);
  const runtime = await openRuntimeVolume(context, apexImage);
  let relay: Relay | undefined;
  try {
    if (settings.gpu) {
      await runHelper(context, { image: apexImage.id, entrypoint: "nvidia-smi", args: GPU_QUERY, options: gpuOptions(engine), timeoutMs: 45_000 }).catch((error) => {
        throw new Error(gpuProblem(engine, error));
      });
    }
    const defaultImage = await prepareDefaultImage(context, options, apexImage, runtime);
    relay = await startRelay({
      ...context,
      backendUrl: options.backendUrl,
      image: apexImage.id,
      runtime: runtime.options,
      ...(internals.self && { self: internals.self }),
      ...(internals.platform && { platform: internals.platform }),
    });
    await deleteOldRuntimeVolumes(context);
    await deleteOldRelayVolumes(context);
    return new ContainerProvider({ context, apexImage, runtime, relay, defaultImage, options, internals });
  } catch (error) {
    await relay?.close();
    runtime.release();
    throw error;
  }
}
