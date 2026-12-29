// The read-only volume with Node, the runner and the agent runtimes, mounted
// into every run at /opt/apex. One per version of ApexBuild's image and of the
// guest files, so a run that goes on keeps what it started with.
import { createHash } from "node:crypto";

import { errorText } from "./engine.ts";
import { GUEST_FILES } from "./guest-files.ts";
import { runHelper, RUNTIME_DIR, RUNTIME_MOUNT, RUNTIME_NODE, type HelperContext } from "./helper.ts";
import { createVolume, listVolumes, prefixOf, removeVolume, volumeLabels } from "./names.ts";
import type { ImageInfo } from "./apex-image.ts";

/** Volumes that providers of this process use, so a new one doesn't delete another's. */
const inUse = new Map<string, number>();
/** One fills a volume at a time, so what is half done in it is always a leftover. */
const filling = new Map<string, Promise<void>>();

/**
 * How runs mount what they share. `nocopy`: when the volume is gone, the engine
 * makes an empty one and would fill it from the run's image, which could so put
 * its own runner there for everybody.
 */
export const SHARED_VOLUME = "ro,nocopy";

export type RuntimeVolume = { name: string; /** `create` options that mount it. */ options: string[]; release(): void };

function volumeName(context: HelperContext, image: ImageInfo): string {
  const key = createHash("sha256").update(image.id).update(JSON.stringify(GUEST_FILES)).digest("hex").slice(0, 12);
  return `${prefixOf(context.owner)}-runtime-${key}`;
}

/** Fill it, if it isn't. Cheap when it is; safe to interrupt and to do twice at once. */
export async function fillRuntimeVolume(context: HelperContext, image: ImageInfo, name: string, signal?: AbortSignal): Promise<void> {
  const turn = (filling.get(name) ?? Promise.resolve()).then(() => fill(context, image, name, signal));
  const settled = turn.catch(() => {});
  filling.set(name, settled);
  try {
    await turn;
  } finally {
    if (filling.get(name) === settled) filling.delete(name);
  }
}

async function fill(context: HelperContext, image: ImageInfo, name: string, signal: AbortSignal | undefined): Promise<void> {
  signal?.throwIfAborted();
  await createVolume(context.engine, context.owner, name, volumeLabels("runtime"));
  const { "fill.mjs": script, ...files } = GUEST_FILES;
  try {
    await runHelper(context, {
      image: image.id,
      entrypoint: "node",
      args: ["--input-type=module", "-"],
      options: ["--volume", `${name}:${RUNTIME_MOUNT}`],
      input: `const FILES = ${JSON.stringify(files)};\n${script}`,
      timeoutMs: 15 * 60_000,
      ...(signal && { signal }),
    });
  } catch (error) {
    signal?.throwIfAborted();
    throw new Error(`Couldn't copy the runner out of ApexBuild's image: ${errorText(error)}`);
  }
}

/** What is where in a filled volume, as `guest/fill.mjs` writes it into its manifest. For who starts the runner without `guest/launch.mjs`. */
export function runtimePaths(image: ImageInfo): { node: string; runner: string; env: Record<string, string> } {
  const inside = (value: string | undefined) => (value?.startsWith("/app/") ? `${RUNTIME_DIR}/${value.slice(5)}` : undefined);
  const env: Record<string, string> = {};
  for (const name of ["APEX_CLAUDE_PATH", "APEX_CODEX_PATH", "PI_PACKAGE_DIR"]) {
    const place = inside(image.env[name]);
    if (place) env[name] = place;
  }
  const runner = inside(image.env.APEX_RUNNER_ENTRY);
  if (!runner) throw new Error("This isn't ApexBuild's image: APEX_RUNNER_ENTRY is missing.");
  return { node: RUNTIME_NODE, runner, env };
}

export async function openRuntimeVolume(context: HelperContext, image: ImageInfo, signal?: AbortSignal): Promise<RuntimeVolume> {
  const name = volumeName(context, image);
  inUse.set(name, (inUse.get(name) ?? 0) + 1);
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    const left = (inUse.get(name) ?? 1) - 1;
    if (left) inUse.set(name, left);
    else inUse.delete(name);
  };
  try {
    await fillRuntimeVolume(context, image, name, signal);
  } catch (error) {
    release();
    throw error;
  }
  return { name, options: ["--volume", `${name}:${RUNTIME_MOUNT}:${SHARED_VOLUME}`], release };
}

/** Those of earlier versions. One a container still has isn't deleted; a later start does it. */
export async function deleteOldRuntimeVolumes(context: HelperContext): Promise<void> {
  const { engine, owner, log } = context;
  const start = `${prefixOf(owner)}-runtime-`;
  for (const name of await listVolumes(engine, owner)) {
    if (!name.startsWith(start) || inUse.has(name)) continue;
    await removeVolume(engine, owner, name, 1).then(
      () => log(`Deleted an earlier version's runtime volume, ${name}.`),
      () => {}
    );
  }
}
