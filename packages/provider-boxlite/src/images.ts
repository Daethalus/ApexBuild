// Images for the boxes: made in the engine, then handed to the helper once.
import { createHash } from "node:crypto";

import type { ImageRequest, ImageStore } from "@apex/provider";
import { type ContainerEngine, EngineError } from "@apex/provider/engine";

import type { Helper } from "./helper.ts";
import type { EngineImage } from "./parts.ts";

type Hooks = { log(text: string): void };

export class Images implements ImageStore {
  readonly #engine: ContainerEngine;
  readonly #helper: Helper;

  constructor(engine: ContainerEngine, helper: Helper) {
    this.#engine = engine;
    this.#helper = helper;
  }

  async list() {
    // None while the helper is away: no run could start from one.
    const images = await this.#helper.requestIfUp({ type: "image.list" }).catch(() => []);
    return images
      .filter(({ key }) => !key.startsWith(DEFAULT))
      .map(({ key, commit, sizeBytes }) => ({ id: key, ...(commit && { commit }), sizeBytes }));
  }

  async prepare(request: ImageRequest, hooks: Hooks, signal: AbortSignal) {
    const image = await this.#helper.parts.prepareImage(request, hooks, signal);
    try {
      await this.#bring(request.id, image, request.kind === "dockerfile" ? request.commit : undefined, hooks, signal);
    } finally {
      await image.release();
    }
    const sizeBytes = (await this.list()).find(({ id }) => id === request.id)?.sizeBytes;
    return { ...(sizeBytes && { sizeBytes }) };
  }

  async prune(keep: ReadonlySet<string>) {
    await this.#helper.requestIfUp({ type: "image.prune", keep: [...keep, ...this.#helper.defaultImages.values()] });
  }

  /** The image of runs that name none. Returns its key, and whether it was tried out just now. */
  async prepareDefault(owner: object, reference: string, apexImage: string, hooks: Hooks): Promise<{ key: string; tried: boolean }> {
    const known = await this.#source(reference).catch(() => null);
    const image: EngineImage =
      known || reference === apexImage
        ? { reference, release: async () => {} }
        : await this.#helper.parts.prepareImage({ id: "default", kind: "registry", image: reference }, hooks, new AbortController().signal);
    try {
      const key = DEFAULT + createHash("sha256").update(await this.#source(image.reference)).digest("hex").slice(0, 32);
      this.#helper.defaultImages.set(owner, key);
      const tried = await this.#bring(key, image, undefined, hooks);
      return { key, tried };
    } finally {
      await image.release();
    }
  }

  async #source(reference: string, signal?: AbortSignal) {
    const { stdout } = await this.#engine.run(["image", "inspect", "--format", "{{.Id}}", reference], { signal });
    return stdout.trim();
  }

  /** Give the helper the image under `key`. True when it didn't have it. */
  async #bring(key: string, { reference }: EngineImage, commit: string | undefined, hooks: Hooks, signal?: AbortSignal): Promise<boolean> {
    const source = await this.#source(reference, signal);
    const named = { key, source, ...(commit && { commit }) };
    if (await this.#helper.request({ type: "image.assign", ...named }, { signal })) return false;
    const abort = new AbortController();
    try {
      await this.#helper.request(
        { type: "image.import", ...named },
        {
          payload: this.#save(reference, abort.signal),
          signal,
          onEvent: (event) => event.type === "progress" && hooks.log(`${event.text}\n`),
        },
      );
    } catch (error) {
      signal?.throwIfAborted();
      throw error;
    } finally {
      abort.abort();
    }
    return true;
  }

  async *#save(reference: string, signal: AbortSignal): AsyncGenerator<Uint8Array> {
    // Docker writes an OCI layout by itself; Podman's own command has to be told.
    const format = this.#engine.name === "podman" ? ["--format", "oci-archive"] : [];
    const process = this.#engine.start(["save", ...format, reference]);
    const kill = () => process.kill();
    signal.addEventListener("abort", kill, { once: true });
    let stderr = "";
    process.stderr.on("data", (chunk) => (stderr = (stderr + chunk).slice(-2_000)));
    process.stdin.on("error", () => {});
    process.stdin.end();
    try {
      yield* process.stdout as AsyncIterable<Uint8Array>;
      const { code } = await process.exited;
      if (code !== 0) {
        throw new EngineError(`The image couldn't be read from the engine: ${stderr.trim().split("\n").at(-1)}`, code, stderr);
      }
    } finally {
      signal.removeEventListener("abort", kill);
      kill();
    }
  }
}

/** Never the start of a workspace image's id. */
const DEFAULT = "default-";
