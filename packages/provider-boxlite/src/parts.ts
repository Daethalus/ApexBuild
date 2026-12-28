// What the helper container stands on, all from provider-container: ApexBuild's
// image, the volume with Node and the runner, and the relay to the server.
import {
  ensureApexImage, fillRuntimeVolume, type HelperContext, type ImageInfo, inspectImage, openRuntimeVolume, RELAY_SOCKET, type Relay, type RelayOptions,
  RUNTIME_DIR, RUNTIME_MOUNT, runtimePaths, type RuntimeVolume, startRelay,
} from "@apex/provider-container";

import type { BoxRuntime } from "./protocol.ts";

export type HelperPartsOptions = HelperContext &
  Pick<RelayOptions, "backendUrl" | "self" | "platform"> & {
    /** ApexBuild's image: what it is called, and what that was when the provider was made. */
    reference: string;
    apexImage: ImageInfo;
  };

export type HelperSetup = {
  image: string;
  /** More `create` options, which mount what the rest is about. */
  args: string[];
  /** The worker's relay, a socket in the helper. */
  relay: string;
  runtime: BoxRuntime;
};

/** Of one helper, however many providers share it and however often it starts. */
export class HelperParts {
  readonly #options: HelperPartsOptions;
  #runtime: RuntimeVolume | undefined;
  #relay: Relay | undefined;

  constructor(options: HelperPartsOptions) {
    this.#options = options;
  }

  /** For every start of the helper: somebody may have deleted an image or a volume since the last. */
  async setup(signal: AbortSignal): Promise<HelperSetup> {
    const { engine, log, reference, apexImage } = this.#options;
    if (!(await inspectImage(engine, apexImage.id))) {
      const again = await ensureApexImage(engine, reference, log, signal);
      if (again.id !== apexImage.id) throw new Error("ApexBuild's image was deleted from this machine and has changed since. Restart the worker.");
    }
    if (this.#runtime) await fillRuntimeVolume(this.#options, apexImage, this.#runtime.name, signal);
    else this.#runtime = await openRuntimeVolume(this.#options, apexImage, signal);
    this.#relay ??= await startRelay({ ...this.#options, image: apexImage.id, runtime: this.#runtime.options, signal });
    return {
      image: apexImage.id,
      args: [...this.#runtime.options, ...this.#relay.options],
      relay: RELAY_SOCKET,
      runtime: {
        mounts: [{ host: RUNTIME_MOUNT, guest: RUNTIME_MOUNT }],
        certificates: `${RUNTIME_DIR}/ca-certificates.crt`,
        ...runtimePaths(apexImage),
      },
    };
  }

  async close(): Promise<void> {
    await this.#relay?.close();
    this.#runtime?.release();
  }
}
