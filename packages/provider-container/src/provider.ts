// The provider: what is set up once, and a container per run.
import type { ImageStore, Sandbox, SandboxProvider, SandboxSpec, SessionDataStore } from "@apex/provider";
import type { EngineProviderOptions } from "@apex/provider/engine";
import type { GpuLoad } from "@apex/provider/gpu-load";

import { ensureApexImage, inspectImage, type ImageInfo, type SelfSources } from "./apex-image.ts";
import { ABORTED, runOptions, startRun } from "./container.ts";
import { prepareDefaultImage } from "./default-image.ts";
import { containerEnvironment, extraCertificates } from "./environment.ts";
import { containerGpuLoad, GPU_QUERY, gpuOptions, gpuProblem } from "./gpu.ts";
import { runHelper, type HelperContext } from "./helper.ts";
import { ContainerImages } from "./images.ts";
import { removeLeftovers, RUN_LABEL, SESSION_LABEL, uniqueName, type Owner } from "./names.ts";
import { deleteOldRelayVolumes, startRelay, type Relay } from "./relay.ts";
import { RepositoryCopies } from "./repository-copies.ts";
import { deleteOldRuntimeVolumes, fillRuntimeVolume, openRuntimeVolume, type RuntimeVolume } from "./runtime-volume.ts";
import { SandboxVolumes } from "./sandbox-volumes.ts";
import { bothKinds, SessionVolumes } from "./session-data.ts";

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
  readonly repositories: RepositoryCopies;
  readonly gpuPercents?: () => number[] | undefined;
  readonly #gpuLoad: GpuLoad | null;
  readonly #images: ContainerImages;
  readonly #sessions: SessionVolumes;
  readonly #sandboxes: SandboxVolumes;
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
    const images = (this.#images = new ContainerImages({ ...context, arch: apexImage.arch, runtime: runtime.options }));
    const sandboxes = (this.#sandboxes = new SandboxVolumes({ ...context, image: apexImage.id }));
    this.images = {
      list: () => images.list(),
      prepare: (request, hooks, signal) => images.prepare(request, hooks, signal),
      prune: async (keep) => {
        await images.prune(keep);
        await sandboxes.deleteImages();
      },
    };
    this.#sessions = new SessionVolumes({
      ...context,
      image: apexImage.id,
      runtime: runtime.options,
      ...(internals.measureDelayMs !== undefined && { measureDelayMs: internals.measureDelayMs }),
      ...(internals.runWaitMs !== undefined && { runWaitMs: internals.runWaitMs }),
    });
    this.sessionData = bothKinds(this.#sessions, sandboxes);
    this.repositories = new RepositoryCopies({ ...context, image: apexImage.id, runtime: runtime.options, kind: "container", env: options.env });
    const gpuLoad = (this.#gpuLoad = options.settings.gpu ? containerGpuLoad(context, apexImage.id) : null);
    if (gpuLoad) this.gpuPercents = () => gpuLoad.read();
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
      const copies = await this.repositories.use(spec.repositories ?? []);
      held.push(copies.release);
      volumes = [...volumes, ...copies.options];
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
      this.#defaultImage = await prepareDefaultImage(context, defaultImageOptions(options, apexImage, runtime));
    }
    this.#doubt = false;
  }

  async close(): Promise<void> {
    await Promise.all([this.#sessions.close(), this.#sandboxes.close(), this.#gpuLoad?.close()]);
    await this.#parts.relay.close();
    this.#parts.runtime.release();
  }
}

/** Tried with what a run gets. `runOptions` sets the same user and directory as a helper: the last one counts. */
const defaultImageOptions = ({ engine, settings }: EngineProviderOptions, apexImage: ImageInfo, runtime: RuntimeVolume) => ({
  defaultImage: settings.defaultImage,
  apexImage,
  runtime: runtime.options,
  options: runOptions(engine, settings),
});

export async function createContainerProvider(options: EngineProviderOptions, internals: ProviderInternals = {}): Promise<SandboxProvider> {
  const { engine, log, settings, signal } = options;
  const owner: Owner = { installId: options.installId, workerId: options.workerId };
  const context: HelperContext = { engine, owner, log };
  // First: an earlier process's containers could still write to the sessions' files.
  await removeLeftovers(engine, owner, log, signal);
  const apexImage = await ensureApexImage(engine, options.apexImage, log, signal);
  const runtime = await openRuntimeVolume(context, apexImage, signal);
  let relay: Relay | undefined;
  try {
    if (settings.gpu) {
      await runHelper(context, { image: apexImage.id, entrypoint: "nvidia-smi", args: GPU_QUERY, options: gpuOptions(engine), timeoutMs: 45_000, ...(signal && { signal }) }).catch((error) => {
        signal?.throwIfAborted();
        throw new Error(gpuProblem(engine, error));
      });
    }
    const defaultImage = await prepareDefaultImage(context, { ...defaultImageOptions(options, apexImage, runtime), ...(signal && { signal }) });
    relay = await startRelay({
      ...context,
      backendUrl: options.backendUrl,
      image: apexImage.id,
      runtime: runtime.options,
      ...(internals.self && { self: internals.self }),
      ...(internals.platform && { platform: internals.platform }),
      ...(signal && { signal }),
    });
    await deleteOldRuntimeVolumes(context);
    await deleteOldRelayVolumes(context);
    signal?.throwIfAborted();
    return new ContainerProvider({ context, apexImage, runtime, relay, defaultImage, options, internals });
  } catch (error) {
    await relay?.close();
    runtime.release();
    throw error;
  }
}
