// The images boxes start from. An image is known by its `source`, the engine's
// own id of it, and is brought here and converted once: BoxLite makes a disk of
// it, and every box gets a copy-on-write layer on top. Keys (a workspace image's
// id, or the default image) name a source, so a rebuild that changed nothing
// costs nothing.
//
//   images.json               what there is, and what the keys name
//   layouts/<hash of source>  its OCI layout, without the layers once converted
//
// BoxLite keeps the disks (`images/disk-images` in its home) and never deletes
// one, so this does, by the name it gives them.
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import type { Readable } from "node:stream";

import type { HelperImage } from "../src/protocol.ts";
import { BOXLITE_VERSION } from "./boxlite.ts";
import { messageOf, remove, run, writeJson } from "./files.ts";
import { normalizeLayout } from "./oci.ts";

type Source = { disk: string; sizeBytes: number };
type State = { boxlite: string; sources: Record<string, Source>; keys: Record<string, { source: string; commit?: string }> };

export type ImportedImage = { key: string; source: string; commit?: string };

export type ImageCacheOptions = {
  root: string;
  boxliteHome: string;
  /** Boots a box from a layout, which also converts it, and checks that the runner's Node runs in it. */
  tryOut(directory: string, signal: AbortSignal): Promise<void>;
  log(...args: unknown[]): void;
};

export class ImageCache {
  readonly #options: ImageCacheOptions;
  #state: State = { boxlite: BOXLITE_VERSION, sources: {}, keys: {} };
  /** How many boxes run on a source: its disk is under theirs. */
  readonly #used = new Map<string, number>();
  /** One change at a time. */
  #turn: Promise<unknown> = Promise.resolve();

  private constructor(options: ImageCacheOptions) {
    this.#options = options;
  }

  static async open(options: ImageCacheOptions): Promise<ImageCache> {
    const cache = new ImageCache(options);
    await mkdir(path.join(options.root, "layouts"), { recursive: true });
    await remove(path.join(options.root, "incoming"));
    try {
      const state = JSON.parse(await readFile(path.join(options.root, "images.json"), "utf8")) as State;
      // Another BoxLite may convert differently, and the layers are no longer here.
      if (state.boxlite === BOXLITE_VERSION) cache.#state = state;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") options.log(`The list of images was damaged: ${messageOf(error)}`);
    }
    await cache.#sweep();
    return cache;
  }

  list(): HelperImage[] {
    return Object.entries(this.#state.keys).map(([key, { source, commit }]) => ({
      key,
      source,
      ...(commit && { commit }),
      sizeBytes: this.#state.sources[source].sizeBytes,
    }));
  }

  /** Read an image from an engine's `save`, convert it, and let `key` name it. */
  import({ key, source, commit }: ImportedImage, tar: Readable, signal: AbortSignal, progress: (text: string) => void): Promise<void> {
    return this.#inTurn(async () => {
      const name = () => {
        this.#state.keys[key] = { source, ...(commit && { commit }) };
        return this.#save();
      };
      if (this.#state.sources[source]) {
        tar.destroy();
        return name();
      }
      const incoming = path.join(this.#options.root, "incoming");
      const directory = this.#layout(source);
      try {
        await remove(incoming);
        await mkdir(incoming, { recursive: true });
        progress("Copying the image into the sandbox helper");
        await run("tar", ["--extract", "--file=-", "--no-same-owner", "--directory", incoming], { input: tar, signal });
        const { layers } = await normalizeLayout(incoming);
        await remove(directory);
        await rename(incoming, directory);
        signal.throwIfAborted();
        progress("Converting the image to a sandbox's disk");
        await this.#options.tryOut(directory, signal);
        const disk = diskName(layers);
        this.#state.sources[source] = { disk, sizeBytes: await this.#diskSize(disk) };
        // With the disk made, a box needs only the manifest and the config. If the
        // disk isn't where it was expected, keep them: BoxLite may need them again.
        if (this.#state.sources[source].sizeBytes) {
          for (const digest of layers) await rm(path.join(directory, "blobs", "sha256", digest.slice(7)), { force: true });
        } else {
          this.#options.log(`BoxLite didn't keep the disk of an image as ${disk}. Its layers stay.`);
        }
        // In the same turn, or a prune could take it before it has a name.
        await name();
      } catch (error) {
        delete this.#state.sources[source];
        await remove(incoming).catch(() => {});
        await remove(directory).catch(() => {});
        signal.throwIfAborted();
        throw error;
      } finally {
        // The unpacked layers, which BoxLite keeps as well.
        await remove(path.join(this.#options.boxliteHome, "images", "local")).catch(() => {});
      }
    });
  }

  /** Let `key` name an image that is here already. False when it isn't. */
  assign(key: string, source: string, commit?: string): Promise<boolean> {
    return this.#inTurn(async () => {
      if (!this.#state.sources[source]) return false;
      this.#state.keys[key] = { source, ...(commit && { commit }) };
      await this.#save();
      return true;
    });
  }

  prune(keep: ReadonlySet<string>): Promise<void> {
    return this.#inTurn(async () => {
      for (const key of Object.keys(this.#state.keys)) if (!keep.has(key)) delete this.#state.keys[key];
      await this.#sweep();
    });
  }

  /** The layout for a box. Its disk stays until `release`, whatever becomes of the key. */
  hold(key: string): { directory: string; release(): void } {
    const source = this.#state.keys[key]?.source;
    if (!source) throw new Error("The image isn't in the sandbox helper.");
    this.#used.set(source, (this.#used.get(source) ?? 0) + 1);
    let released = false;
    return {
      directory: this.#layout(source),
      release: () => {
        if (released) return;
        released = true;
        const left = this.#used.get(source)! - 1;
        if (left) this.#used.set(source, left);
        else this.#used.delete(source);
      },
    };
  }

  /** Delete what no key names and no box uses. */
  async #sweep() {
    const { sources, keys } = this.#state;
    const wanted = new Set([...Object.values(keys).map((key) => key.source), ...this.#used.keys()]);
    for (const source of Object.keys(sources)) if (!wanted.has(source)) delete sources[source];
    // The list first: it must never name what is gone.
    await this.#save();
    const layouts = path.join(this.#options.root, "layouts");
    const keptLayouts = new Set(Object.keys(sources).map(layoutName));
    for (const name of await readdir(layouts)) if (!keptLayouts.has(name)) await remove(path.join(layouts, name));
    // Two images can have the same layers, and then the same disk.
    const keptDisks = Object.values(sources).map((source) => source.disk);
    for (const name of await this.#disks()) {
      if (!keptDisks.some((disk) => name.startsWith(disk))) await remove(path.join(this.#diskDirectory, name));
    }
  }

  #layout = (source: string) => path.join(this.#options.root, "layouts", layoutName(source));
  get #diskDirectory() {
    return path.join(this.#options.boxliteHome, "images", "disk-images");
  }
  #disks = () => readdir(this.#diskDirectory).catch(() => [] as string[]);
  async #diskSize(disk: string) {
    const name = (await this.#disks()).find((file) => file.startsWith(disk));
    return name ? (await stat(path.join(this.#diskDirectory, name))).blocks * 512 : 0;
  }
  #save = () => writeJson(path.join(this.#options.root, "images.json"), this.#state);

  #inTurn<T>(work: () => Promise<T>): Promise<T> {
    const result = this.#turn.then(work);
    this.#turn = result.catch(() => {});
    return result;
  }
}

const layoutName = (source: string) => createHash("sha256").update(source).digest("hex").slice(0, 32);

/**
 * How BoxLite 0.18 names an image's disk (images/image_disk.rs): the hash of
 * all layer digests, then `-r<reserve>.ext4`.
 */
export const diskName = (layers: readonly string[]) => `sha256-${createHash("sha256").update(layers.join("")).digest("hex")}-r`;
