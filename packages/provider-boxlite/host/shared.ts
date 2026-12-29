// What a box may only read, as one directory: the runtime, our scripts and the
// copies of repositories its run gets. One, because each directory a box gets
// is a device of its VM with an interrupt line of its own, and on x86 the lines
// are used up by the third (`IrqsExhausted` in BoxLite's log): the VM then
// doesn't start. So the parts are bound into one here, where the helper may.
import { execFile } from "node:child_process";
import { mkdir, rmdir } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

import { messageOf } from "./files.ts";

const run = promisify(execFile);

export type SharedPart = {
  /** A directory in the helper. */
  host: string;
  /** Its path in the shared one, e.g. `repositories/<id>`. */
  at: string;
};

export type Shared = { directory: string; /** After the box is gone. */ release(): Promise<void> };

/** Make the directory `root/name` with the parts in it, none of which can be written to through it. */
export async function shareParts(root: string, name: string, parts: readonly SharedPart[], log: (...args: unknown[]) => void): Promise<Shared> {
  const directory = path.join(root, name);
  const made: string[] = [];
  const mounted: string[] = [];
  const release = async () => {
    for (const place of mounted.splice(0).reverse()) {
      // Lazily, should something still look at it: it goes when that ends.
      await run("umount", [place]).catch(() => run("umount", ["--lazy", place])).catch((error) => log(`Couldn't unmount ${place}: ${messageOf(error)}`));
    }
    // Never recursively: that would go into a part that is still mounted.
    for (const place of made.splice(0).reverse()) await rmdir(place).catch(() => {});
  };
  const make = async (place: string) => {
    if (made.includes(place)) return;
    if (place !== directory) await make(path.dirname(place));
    await mkdir(place, { mode: 0o755 });
    made.push(place);
  };
  try {
    await mkdir(root, { recursive: true });
    await make(directory);
    for (const { host, at } of parts) {
      const place = path.join(directory, at);
      await make(place);
      await run("mount", ["--options", "bind,ro", host, place]);
      mounted.push(place);
    }
  } catch (error) {
    await release();
    throw new Error(`The sandbox's files couldn't be put together: ${messageOf(error)}`);
  }
  return { directory, release };
}
