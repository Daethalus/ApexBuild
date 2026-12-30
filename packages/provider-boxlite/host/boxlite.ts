// The only file that touches BoxLite's SDK. BoxLite is at 0.x and changes its
// API every few weeks: a new version is a deliberate commit that changes the
// pin in package.json, `BOXLITE_VERSION` and, if need be, this file. Everything
// else uses `BoxliteClient`, which the tests fake.
import { readFileSync } from "node:fs";

import type { Boxlite } from "@boxlite-ai/boxlite";

/** Also marks the converted images: another version makes them anew. */
export const BOXLITE_VERSION = "0.18.0";

export type BoxOptions = {
  name: string;
  /** An OCI image layout on this machine. */
  imageDirectory: string;
  /** The main command. BoxLite powers the VM off when it ends. */
  command: string[];
  cpus: number;
  memoryMib: number;
  mounts: { host: string; guest: string; readOnly: boolean }[];
  /** Never empty: BoxLite takes that for "everything". */
  allowNet: readonly string[];
};

export interface Box {
  exec(command: string, args: string[], input: string): Promise<BoxExec>;
  /** Whether the VM still runs. */
  running(): Promise<boolean>;
  /** Stop and delete it with its disk. A box that is gone counts as deleted. */
  destroy(): Promise<void>;
}

export interface BoxExec {
  readonly stdout: AsyncIterable<string>;
  readonly stderr: AsyncIterable<string>;
  /** Rejects or gives a negative code when the VM went away. */
  readonly exited: Promise<{ code: number; message?: string }>;
}

export interface BoxliteClient {
  start(options: BoxOptions): Promise<Box>;
  /** Delete every box in the home directory. Only at the start: a predecessor's. */
  removeAll(): Promise<void>;
}

/** An agent installs packages and builds in its box. The file is sparse, so this is only a ceiling. */
const DISK_GB = 64;
/** A VM that doesn't react to being stopped is deleted by force after this. */
const STOP_TIMEOUT_MS = 15_000;

/**
 * The VM's process on this machine keeps a file open for each one that the box has
 * in its cache, so this is how many of them the box can use, not how many it opens. A project
 * with its packages and a build has more than 65,536, and then every program in the box
 * fails with "Too many open files", whatever its own limit says.
 */
const MAX_OPEN_FILES = 1_048_576;

/** As many as wanted, or as this process may have: a rootless engine gives less. `limits` is `/proc/self/limits`. */
export function openFiles(limits: string): number {
  const hard = /^Max open files\s+\S+\s+(\d+|unlimited)/m.exec(limits)?.[1];
  return hard === undefined || hard === "unlimited" ? MAX_OPEN_FILES : Math.min(MAX_OPEN_FILES, Number(hard));
}

/** Load the SDK and take the home directory. Throws when it can't work here, e.g. without KVM. */
export async function openBoxlite(homeDir: string): Promise<BoxliteClient> {
  // Lazy: the addon is a 126 MB file for one platform, and logs from the moment it is loaded.
  const { JsBoxlite, errorCode } = await import("@boxlite-ai/boxlite");
  const runtime = new JsBoxlite({ homeDir });

  const remove = async (id: string) => {
    try {
      await runtime.remove(id, true);
    } catch (error) {
      if (errorCode(error) !== "not_found") throw error;
    }
  };

  return {
    async removeAll() {
      for (const box of await runtime.listInfo()) await remove(box.id);
    },

    async start(options) {
      if (!options.allowNet.length) throw new Error("A box without network rules would reach everything.");
      const native = await runtime.create(
        {
          rootfsPath: options.imageDirectory,
          entrypoint: options.command,
          user: "0:0",
          cpus: options.cpus,
          memoryMib: options.memoryMib,
          diskSizeGb: DISK_GB,
          workingDir: "/",
          volumes: options.mounts.map(({ host, guest, readOnly }) => ({ hostPath: host, guestPath: guest, readOnly })),
          network: {
            outbound: { mode: "enabled", allowNet: [...options.allowNet] },
            inbound: { mode: "disabled" },
          },
          // The box ends with this process, however that ends.
          detach: false,
          security: {
            // On, though the helper is privileged. A guest that breaks out of
            // its VM is then in a namespace of its own, without the container's
            // capabilities, seeing nothing but this box's files; not root on
            // the machine. BoxLite refuses to start a box where it can't.
            jailerEnabled: true,
            seccompEnabled: true,
            // Naming any of these takes the defaults away from the others.
            maxOpenFiles: openFiles(readFileSync("/proc/self/limits", "utf8")),
            maxProcesses: 1_024,
          },
        },
        options.name,
      );
      // `native` stays in these closures: BoxLite itself holds a box only weakly.
      const box: Box = {
        running: async () => (await native.info()).state.running,
        async destroy() {
          // In good order first, so the guest writes back what it still has.
          await Promise.race([
            native.stop().catch(() => {}),
            new Promise((resolve) => setTimeout(resolve, STOP_TIMEOUT_MS).unref()),
          ]);
          await remove(native.id);
        },
        async exec(command, args, input) {
          const execution = await native.exec(command, args, null, false, null, null, "/");
          // Before anything is written, or what comes early could be missed.
          const [stdout, stderr] = await Promise.all([execution.stdout(), execution.stderr()]);
          const exited = execution.wait().then(({ exitCode, errorMessage }) => ({
            code: exitCode,
            ...(errorMessage && { message: errorMessage }),
          }));
          exited.catch(() => {});
          const stdin = await execution.stdin();
          await stdin.writeString(input);
          await stdin.close();
          return { stdout: chunks(stdout), stderr: chunks(stderr), exited };
        },
      };
      try {
        await native.start();
      } catch (error) {
        await remove(native.id).catch(() => {});
        throw error;
      }
      return box;
    },
  };
}

type Stream = Awaited<ReturnType<Awaited<ReturnType<Awaited<ReturnType<Boxlite["create"]>>["exec"]>>["stdout"]>>;

async function* chunks(stream: Stream): AsyncGenerator<string> {
  for (let text = await stream.next(); text !== null; text = await stream.next()) yield text;
}
