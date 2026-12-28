// The read-only volume with Node, the runner and the agent runtimes, mounted
// into every run at /opt/apex. One per version of ApexBuild's image and of the
// guest files, so a run that goes on keeps what it started with.
import { createHash } from "node:crypto";

import { errorText } from "./engine.ts";
import { GUEST_FILES } from "./guest-files.ts";
import { runHelper, RUNTIME_MOUNT, type HelperContext } from "./helper.ts";
import { createVolume, listVolumes, prefixOf, removeVolume, ROLE_LABEL } from "./names.ts";
import type { ImageInfo } from "./apex-image.ts";

/** Volumes that providers of this process use, so a new one doesn't delete another's. */
const inUse = new Map<string, number>();

export type RuntimeVolume = { name: string; /** `create` options that mount it. */ options: string[]; release(): void };

function volumeName(context: HelperContext, image: ImageInfo): string {
  const key = createHash("sha256").update(image.id).update(JSON.stringify(GUEST_FILES)).digest("hex").slice(0, 12);
  return `${prefixOf(context.owner)}-runtime-${key}`;
}

/** Fill it, if it isn't. Cheap when it is; safe to interrupt and to do twice at once. */
export async function fillRuntimeVolume(context: HelperContext, image: ImageInfo, name: string): Promise<void> {
  await createVolume(context.engine, context.owner, name, { [ROLE_LABEL]: "runtime" });
  const { "fill.mjs": fill, ...files } = GUEST_FILES;
  try {
    await runHelper(context, {
      image: image.id,
      entrypoint: "node",
      args: ["--input-type=module", "-"],
      options: ["--volume", `${name}:${RUNTIME_MOUNT}`],
      input: `const FILES = ${JSON.stringify(files)};\n${fill}`,
      timeoutMs: 15 * 60_000,
    });
  } catch (error) {
    throw new Error(`Couldn't copy the runner out of ApexBuild's image: ${errorText(error)}`);
  }
}

export async function openRuntimeVolume(context: HelperContext, image: ImageInfo): Promise<RuntimeVolume> {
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
    await fillRuntimeVolume(context, image, name);
  } catch (error) {
    release();
    throw error;
  }
  return { name, options: ["--volume", `${name}:${RUNTIME_MOUNT}:ro`], release };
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
