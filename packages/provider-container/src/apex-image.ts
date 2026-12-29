// Finding and getting images. ApexBuild's own is where the runner's files and
// the helper containers come from (docs/runtimes.md §3).
import { readFile } from "node:fs/promises";
import { hostname } from "node:os";

import { IMAGE_REFERENCE } from "@apex/protocol/worker-settings";
import type { ContainerEngine } from "@apex/provider/engine";

import { errorText, inspect } from "./engine.ts";
import type { Log } from "./names.ts";

/** The variable that marks ApexBuild's image, from the root `Dockerfile`. */
const RUNNER_ENTRY = "APEX_RUNNER_ENTRY";
export const RELEASED_IMAGE = "ghcr.io/daethalus/apexbuild";
export const CHECKOUT_IMAGE = "apexbuild:dev";
/** Several GB over a slow line. */
export const PULL_TIMEOUT_MS = 60 * 60_000;

type ImageJson = {
  Id: string;
  Os?: string;
  Architecture?: string;
  Size?: number;
  RepoTags?: string[] | null;
  Config?: { Env?: string[] | null; Labels?: Record<string, string> | null } | null;
};

export type ImageInfo = {
  /** Its id, which stays the same image when a tag moves on. */
  id: string;
  os: string;
  arch: string;
  sizeBytes?: number;
  env: Record<string, string>;
  labels: Record<string, string>;
};

/**
 * The full name: Podman's own command asks or fails for a short one. `docker.io`
 * is what Docker means by it.
 */
export function fullReference(reference: string): string {
  const [first = "", ...rest] = reference.split("/");
  if (rest.length && (/[.:]/.test(first) || first === "localhost")) return reference;
  return `docker.io/${rest.length ? "" : "library/"}${reference}`;
}

/** What the engine has under a name, or null. An image that was built here is `localhost/…` to Podman. */
export async function inspectImage(engine: ContainerEngine, reference: string): Promise<ImageInfo | null> {
  const names = /^(sha256:)?[0-9a-f]{64}$/.test(reference) || fullReference(reference) === reference ? [reference] : [reference, `localhost/${reference}`];
  for (const name of names) {
    const image = await inspect<ImageJson>(engine, "image", name);
    if (!image) continue;
    const env: Record<string, string> = {};
    for (const entry of image.Config?.Env ?? []) {
      const at = entry.indexOf("=");
      if (at > 0) env[entry.slice(0, at)] = entry.slice(at + 1);
    }
    return {
      id: image.Id.startsWith("sha256:") ? image.Id : `sha256:${image.Id}`,
      os: image.Os ?? "",
      arch: image.Architecture ?? "",
      ...(typeof image.Size === "number" && { sizeBytes: image.Size }),
      env,
      labels: image.Config?.Labels ?? {},
    };
  }
  return null;
}

export async function pullImage(
  engine: ContainerEngine,
  reference: string,
  options: { signal?: AbortSignal; onOutput?(text: string): void } = {}
): Promise<void> {
  if (!IMAGE_REFERENCE.test(reference)) throw new Error(`"${reference}" isn't an image name.`);
  try {
    await engine.run(["pull", fullReference(reference)], { timeoutMs: PULL_TIMEOUT_MS, ...options });
  } catch (error) {
    throw new Error(`Couldn't pull ${reference}: ${errorText(error)}`, { cause: error });
  }
}

/** ApexBuild's image, pulled when it isn't there. Rejects with what a person can do. */
export async function ensureApexImage(engine: ContainerEngine, reference: string, log: Log, signal?: AbortSignal): Promise<ImageInfo> {
  let image = await inspectImage(engine, reference);
  if (!image) {
    if (reference === CHECKOUT_IMAGE) {
      throw new Error(`The image ${CHECKOUT_IMAGE} isn't there. Build it once with "npm run image".`);
    }
    log(`Pulling ApexBuild's image, ${reference}.`);
    await pullImage(engine, reference, { ...(signal && { signal }) }).catch((error: unknown) => {
      if (signal?.aborted) throw error;
      // The engine's own words last: the settings page cuts long messages.
      throw new Error(
        `Couldn't pull ApexBuild's image, ${reference}. It may not be public, or this machine can't reach it. "Build the image yourself" in docs/deploy.md says what to do. (${errorText((error as Error).cause ?? error)})`
      );
    });
    image = await inspectImage(engine, fullReference(reference));
    if (!image) throw new Error(`${reference} isn't there after pulling it.`);
  }
  if (!image.env[RUNNER_ENTRY]) throw new Error(`${reference} isn't ApexBuild's image. Check APEX_IMAGE.`);
  return image;
}

export type SelfContainer = { id: string; image: string };

/** What tells a process in a container which one it is in. Replaced by tests. */
export type SelfSources = { platform: string; hostname: string; read(file: string): Promise<string> };
const HERE: SelfSources = { platform: process.platform, hostname: hostname(), read: (file) => readFile(file, "utf8") };

/**
 * The container this process runs in, when `engine` runs it. Null on an
 * ordinary machine, and when the engine is another machine's.
 */
export async function findSelf(engine: ContainerEngine, sources: SelfSources = HERE): Promise<SelfContainer | null> {
  if (sources.platform !== "linux") return null;
  const read = (file: string) => sources.read(file).catch(() => "");
  const candidates = new Set<string>();
  // Engines mount these three files from the container's own folder, whose name
  // is its id. Only these: a machine that runs containers sees theirs elsewhere.
  for (const line of (await read("/proc/self/mountinfo")).split("\n")) {
    if (!/ \/etc\/(hostname|hosts|resolv\.conf) /.test(line)) continue;
    const id = /\/(?:overlay-)?containers\/([0-9a-f]{64})\//.exec(line)?.[1];
    if (id) candidates.add(id);
  }
  const podman = /^id="([0-9a-f]{64})"/m.exec(await read("/run/.containerenv"))?.[1];
  if (podman) candidates.add(podman);
  if (/^[0-9a-f]{12}$/.test(sources.hostname)) candidates.add(sources.hostname);
  for (const id of candidates) {
    const container = await inspect<{ Id: string; Image: string; State?: { Running?: boolean } }>(engine, "container", id).catch(() => null);
    if (container?.State?.Running) return { id: container.Id, image: container.Image };
  }
  return null;
}

/** Which image is ApexBuild's: `APEX_IMAGE`, this container's own, the release's, or a checkout's. */
export async function resolveApexImage(
  engine: ContainerEngine | null,
  options: { override: string | null; release: string | null; self?: SelfSources }
): Promise<string> {
  const override = options.override?.trim();
  if (override) return override;
  if (engine) {
    const self = await findSelf(engine, options.self).catch(() => null);
    // A development container runs a worker too, from another image.
    const image = self && (await inspectImage(engine, self.image).catch(() => null));
    if (image?.env[RUNNER_ENTRY]) return image.id;
  }
  return options.release ? `${RELEASED_IMAGE}:${options.release}` : CHECKOUT_IMAGE;
}
