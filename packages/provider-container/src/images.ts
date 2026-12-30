// The workspaces' images on this machine (docs/runtimes.md §4). An image that
// can run agents gets the tag `localhost/<prefix>:<image id>`; nothing else is
// remembered, so what is ready is what the engine has. The name holds the
// installation and the worker, because a pulled image can't get labels.
import { randomBytes } from "node:crypto";
import path from "node:path";

import type { ImageRequest, ImageStore } from "@apex/provider";

import { fullReference, inspectImage, pullImage, type ImageInfo } from "./apex-image.ts";
import { errorText, inspect, isPodman } from "./engine.ts";
import { runHelper, type HelperContext } from "./helper.ts";
import { GUEST_FILES } from "./guest-files.ts";
import { COMMIT_LABEL, isOwn, lines, ownerFilters, ownerLabels, prefixOf } from "./names.ts";

/** For `git -c`-like settings in the environment, which the runner uses. */
const MIN_GIT = [2, 31] as const;
const BUILD_TIMEOUT_MS = 6 * 60 * 60_000;
/** On what Podman keeps of a build's steps, its cache. One value for both ids: Podman's prune takes filters, and one can't be misread. */
const LAYER_LABEL = "build.apex.layer";
/** A step this old that no image stands on any more is deleted, and made again if a build needs it. */
const LAYER_KEEP = "336h";
/**
 * The newest base image and no step from the cache. Podman's bare `--pull` means
 * another thing in each version, and its `newer` was ignored up to 5.4.
 */
const FRESH = { docker: ["--pull", "--no-cache"], podman: ["--pull=always", "--no-cache"] } as const;
const IMAGE_ID = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}$/;

export type CheckOptions = {
  image: ImageInfo;
  /** For messages. */
  name: string;
  /** The machine's processor, as ApexBuild's own image has it. */
  arch: string;
  runtime: readonly string[];
  /** More `create` options, to try them as a run would get them. */
  options?: readonly string[];
  signal?: AbortSignal;
};

/** Where an image has repositories ready for new clones (packages/runner/src/git/prepared.ts). */
const PREPARED = "/opt/apex-workspace";

/** What an image's author should know of the repositories in it. */
function preparedNotes(said: string[]): string[] {
  return said.flatMap((line) => {
    const [, state, name] = /^apex-prepared (ready|no-git|hidden) (.+)$/.exec(line) ?? [];
    if (state === "ready") return [`New clones of ${name} start from ${PREPARED}/${name}.`];
    if (state === "no-git") {
      return [`Warning: ${PREPARED}/${name} has no .git, so no clone starts from it. If a .dockerignore leaves .git out, let it in.`];
    }
    return state ? [`Warning: sessions don't see /workspace/${name}, as their own files are there. Move it to ${PREPARED}/${name}.`] : [];
  });
}

/** Try whether the runner works in an image. Rejects with what is missing. Returns what its author should know. */
export async function checkImage(context: HelperContext, options: CheckOptions): Promise<string[]> {
  const { image, name, arch } = options;
  if (image.os && image.os !== "linux") throw new Error(`${name} is a ${image.os} image. Runs need a Linux one.`);
  if (image.arch && arch && image.arch !== arch) {
    throw new Error(`${name} is for ${image.arch} processors, and this worker's machine has ${arch}.`);
  }
  let said: string;
  let notes: string[];
  try {
    const { stdout } = await runHelper(context, {
      image: image.id,
      entrypoint: "/bin/sh",
      args: ["-c", GUEST_FILES["check.sh"]!],
      options: [...options.runtime, ...(options.options ?? [])],
      ...(options.signal && { signal: options.signal }),
    });
    said = lines(stdout).findLast((line) => line.startsWith("apex-check ")) ?? "";
    notes = preparedNotes(lines(stdout));
  } catch (error) {
    if (/\/bin\/sh.*(no such file|not found)|no such file.*\/bin\/sh/is.test(errorText(error))) {
      throw new Error(`${name} has no shell (/bin/sh). Agents need an image with the usual command line tools.`);
    }
    if (/catatonit|container-init/i.test(errorText(error))) {
      throw new Error("Podman can't start containers with an init process. Install its package catatonit on the machine.");
    }
    throw new Error(`A container of ${name} didn't start: ${errorText(error)}`);
  }
  const [, result, ...rest] = said.split(" ");
  const detail = rest.join(" ");
  if (result === "musl") {
    throw new Error(`${name} is built on musl (Alpine). The agents need glibc: use a Debian, Ubuntu or Fedora based image.`);
  }
  if (result === "node") {
    throw new Error(
      /GLIBC/.test(detail)
        ? `${name} is too old: the agents need glibc 2.28 or newer (Debian 10, Ubuntu 20.04).`
        : `The runner doesn't start in ${name}. It needs glibc 2.28 and libstdc++: ${detail.slice(0, 150)}`
    );
  }
  if (result === "no-git") throw new Error(`${name} has no git. Install it in the image, version ${MIN_GIT.join(".")} or newer.`);
  const version = /(\d+)\.(\d+)/.exec(detail);
  if (result !== "ok" || !version) throw new Error(`Couldn't check ${name}: the container said nothing.`);
  const [major, minor] = [Number(version[1]), Number(version[2])];
  if (major < MIN_GIT[0] || (major === MIN_GIT[0] && minor < MIN_GIT[1])) {
    throw new Error(`${name} has git ${version[0]}. It needs ${MIN_GIT.join(".")} or newer.`);
  }
  return notes;
}

/** An image under a name of its own, which nobody else moves or deletes until `release`. */
export type MadeImage = { image: ImageInfo; reference: string; release(): Promise<void> };

export type ContainerImagesOptions = HelperContext & {
  arch: string;
  runtime: readonly string[];
};

export class ContainerImages implements ImageStore {
  readonly #context: ContainerImagesOptions;
  readonly #repository: string;
  /** Images runs use now, and those being made: `prune` leaves them. */
  static readonly #used = new Map<string, number>();

  constructor(context: ContainerImagesOptions) {
    this.#context = context;
    // With `localhost/`: Podman adds it to a short name, and Docker's side of
    // Podman would look the name up at docker.io.
    this.#repository = `localhost/${prefixOf(context.owner)}`;
  }

  #reference(id: string): string {
    if (!IMAGE_ID.test(id)) throw new Error(`"${id}" isn't an image id.`);
    return `${this.#repository}:${id}`;
  }

  /** The image of a run, which stays until `release`. Null when it isn't here. */
  async use(id: string): Promise<{ image: ImageInfo; release(): void } | null> {
    const reference = this.#reference(id);
    const used = ContainerImages.#used;
    used.set(reference, (used.get(reference) ?? 0) + 1);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      const left = used.get(reference)! - 1;
      if (left) used.set(reference, left);
      else used.delete(reference);
    };
    try {
      const image = await inspectImage(this.#context.engine, reference);
      if (image) return { image, release };
    } catch (error) {
      release();
      throw error;
    }
    release();
    return null;
  }

  async #tags(): Promise<string[]> {
    const { stdout } = await this.#context.engine.run(["image", "ls", "--format", "{{.Repository}}:{{.Tag}}", this.#repository]);
    return lines(stdout)
      .filter((line) => line.startsWith(`${this.#repository}:`))
      .map((line) => line.slice(this.#repository.length + 1))
      .filter((tag) => IMAGE_ID.test(tag));
  }

  async list(): Promise<{ id: string; commit?: string; sizeBytes?: number }[]> {
    const result = [];
    for (const id of await this.#tags()) {
      if (id.startsWith("making-")) continue;
      const image = await inspectImage(this.#context.engine, this.#reference(id));
      if (!image) continue;
      const commit = image.labels[COMMIT_LABEL];
      result.push({
        id,
        ...(commit && { commit }),
        ...(image.sizeBytes !== undefined && { sizeBytes: image.sizeBytes }),
      });
    }
    return result;
  }

  async prepare(request: ImageRequest, hooks: { log(text: string): void }, signal: AbortSignal): Promise<{ sizeBytes?: number }> {
    const reference = this.#reference(request.id);
    const { image, reference: making, release } = await this.make(request, hooks, signal);
    try {
      if (signal.aborted) throw new Error("Stopped.");
      await this.#context.engine.run(["tag", making, reference]);
      hooks.log("The image is ready.\n");
      return image.sizeBytes === undefined ? {} : { sizeBytes: image.sizeBytes };
    } finally {
      // Only the name: the image has its real one.
      await release();
    }
  }

  /** A name for `making`, and what drops it again. */
  #temporary(): { making: string; release(): Promise<void> } {
    const making = this.#reference(`making-${randomBytes(4).toString("hex")}`);
    ContainerImages.#used.set(making, 1);
    return {
      making,
      release: async () => {
        await this.#context.engine.run(["image", "rm", making], { timeoutMs: 5 * 60_000 }).catch(() => {});
        ContainerImages.#used.delete(making);
      },
    };
  }

  /** An image that is here already, under a name for the time it is needed. */
  async borrow(image: ImageInfo): Promise<MadeImage> {
    const { making, release } = this.#temporary();
    try {
      await this.#context.engine.run(["tag", image.id, making]);
    } catch (error) {
      await release();
      throw error;
    }
    return { image, reference: making, release };
  }

  /** Pull or build an image and check it. It isn't in `list`: only `prepare` gives it its id. */
  async make(request: ImageRequest, hooks: { log(text: string): void }, signal: AbortSignal): Promise<MadeImage> {
    const { engine } = this.#context;
    const { making, release } = this.#temporary();
    let forget: (() => Promise<void>) | null = null;
    try {
      const name = request.kind === "registry" ? request.image : "The image";
      forget = request.kind === "registry" ? await this.#pull(request.image, making, hooks, signal) : null;
      if (request.kind === "dockerfile") await this.#build(request, making, hooks, signal);
      const image = await inspectImage(engine, making);
      if (!image) throw new Error("The engine doesn't have the image it just made.");
      hooks.log("Checking that agents can run in it.\n");
      const notes = await checkImage(this.#context, { ...this.#context, image, name, signal });
      for (const note of notes) hooks.log(`${note}\n`);
      if (signal.aborted) throw new Error("Stopped.");
      return { image, reference: making, release };
    } catch (error) {
      await release();
      throw error;
    } finally {
      await forget?.();
    }
  }

  /** Returns what drops the pulled image's own name, unless the machine had it before. */
  async #pull(image: string, making: string, hooks: { log(text: string): void }, signal: AbortSignal) {
    const { engine } = this.#context;
    const full = fullReference(image);
    const before = await inspectImage(engine, full);
    hooks.log(`Pulling ${full}\n`);
    await pullImage(engine, image, { signal, onOutput: (text) => hooks.log(text) });
    await engine.run(["tag", full, making]);
    return async () => {
      if (!before) await engine.run(["image", "rm", full]).catch(() => {});
    };
  }

  async #build(
    request: Extract<ImageRequest, { kind: "dockerfile" }>,
    making: string,
    hooks: { log(text: string): void },
    signal: AbortSignal
  ): Promise<void> {
    const { engine, owner } = this.#context;
    const command = await this.#buildCommand();
    const started = Date.now();
    try {
      await engine.run(
        [
          ...command,
          ...(request.fresh ? FRESH[engine.name] : []),
          ...ownerLabels(owner, { [COMMIT_LABEL]: request.commit }),
          "--tag",
          making,
          "--file",
          path.resolve(request.directory, request.dockerfile),
          path.resolve(request.directory, request.context),
        ],
        { timeoutMs: BUILD_TIMEOUT_MS, signal, onOutput: (text) => hooks.log(text) }
      );
    } catch (error) {
      // BuildKit's own words for it come before the reason.
      throw new Error(`The build failed: ${errorText(error).replace(/^(ERROR: )?(failed to build: )?(failed to solve: )?/, "")}`);
    }
    // Podman takes any step that matches, not the newest: the next build could
    // go back to what this one replaced.
    if (request.fresh) await this.#pruneLayers(`${Math.ceil((Date.now() - started) / 1000)}s`);
  }

  async #buildCommand(): Promise<string[]> {
    const { engine } = this.#context;
    if (engine.name === "podman") return ["build", "--layers", "--layer-label", `${LAYER_LABEL}=${prefixOf(this.#context.owner)}`];
    // Podman behind Docker's client has no BuildKit. The classic builder's
    // request reaches Podman's own builder, which knows newer Dockerfiles too.
    if (isPodman(engine)) return ["build"];
    const buildx = await engine.run(["buildx", "version"]).then(
      () => true,
      () => false
    );
    // `--load`: with another builder than Docker's own, the result would stay in its cache.
    return buildx ? ["buildx", "build", "--load", "--progress", "plain"] : ["build"];
  }

  /**
   * What Podman kept of builds that no image stands on, once it is `age` old.
   * Docker's BuildKit has one cache for everybody on the engine and doesn't say
   * whose a record is, so nothing of it is deleted here: the engine limits it
   * itself (docs/runtimes.md §3).
   */
  async #pruneLayers(age = LAYER_KEEP): Promise<void> {
    const { engine, owner } = this.#context;
    if (engine.name !== "podman") return;
    const filters = ["--filter", `label=${LAYER_LABEL}=${prefixOf(owner)}`, "--filter", `until=${age}`];
    await engine.run(["image", "prune", "--force", ...filters], { timeoutMs: 5 * 60_000 }).catch(() => {});
  }

  async prune(keep: ReadonlySet<string>): Promise<void> {
    const { engine, owner, log } = this.#context;
    for (const id of await this.#tags()) {
      const reference = this.#reference(id);
      if (keep.has(id) || ContainerImages.#used.has(reference)) continue;
      // Never forced: a container that uses it keeps it until a later time.
      await engine.run(["image", "rm", reference], { timeoutMs: 5 * 60_000 }).then(
        () => log(`Deleted the workspace image ${id}.`),
        () => {}
      );
    }
    // Builds that were replaced or didn't pass the check.
    const { stdout } = await engine.run([
      "image", "ls", "--no-trunc", "--filter", "dangling=true", ...ownerFilters(owner), "--format", "{{.ID}}",
    ]);
    for (const id of new Set(lines(stdout))) {
      const image = await inspect<{ RepoTags?: string[] | null; Config?: { Labels?: Record<string, string> | null } | null }>(engine, "image", id).catch(() => null);
      if (!image || image.RepoTags?.length || !isOwn(owner, image.Config?.Labels)) continue;
      await engine.run(["image", "rm", id], { timeoutMs: 5 * 60_000 }).catch(() => {});
    }
    await this.#pruneLayers();
  }
}

