// What the worker and the helper container say to each other. One request per
// connection: the worker starts the client command with `exec --interactive`
// and it passes its stdin and stdout on to the daemon's Unix socket unchanged.
//
// To the daemon: frames, each a 4-byte length (big endian) and that many bytes.
// The first is the request as JSON. After it only two requests send more: an
// import sends the image's tar and then an empty frame, an attachment sends a
// sign of life every few seconds. **The end of the input always means that the
// worker is gone or gave up**, never "that was all", so a dead worker can't be
// mistaken for a short answer.
//
// From the daemon: one JSON object per line, the last one `result` or `error`.
//
// Shared by both sides, so it depends on nothing.

export type RunRequest = {
  /** The box's name: `[a-z0-9-]`, unique per run and attempt. */
  box: string;
  /** Whose files are mounted at `/workspace`. Absent: a directory of the box's own. */
  sessionId?: string;
  /** Ids of repositories whose copies the box may read, as far as they are there. */
  repositories?: string[];
  /** Which image, by the key it was given. */
  image: string;
  cpus: number;
  memoryMib: number;
  timeoutMs: number;
  /** For the runner. May hold credentials, like `token`: neither is ever logged or written down. */
  env: Record<string, string>;
  token: string;
  /** A company's own certificate authorities (PEM), which the runner trusts too. */
  extraCa?: string;
};

export type SessionAction = { sessionId: string; action: "compact" | "delete" };

export type HelperRequest =
  /** Held open as long as the worker lives. Without one the helper ends its boxes, then itself. */
  | { type: "attach" }
  | { type: "health" }
  /** Boot a box from an image and end it again. */
  | { type: "probe"; image: string }
  | { type: "run"; run: RunRequest }
  /** For a run whose own connection doesn't answer; otherwise closing that ends the box. */
  | { type: "destroy"; box: string }
  /** Followed by the output of `docker save` or `podman save`. `source` is the engine's id of the image. */
  | { type: "image.import"; key: string; source: string; commit?: string }
  /** Let `key` name an image that was imported before. `false`: it wasn't. */
  | { type: "image.assign"; key: string; source: string; commit?: string }
  | { type: "image.list" }
  | { type: "image.prune"; keep: string[] }
  | { type: "session.list" }
  | { type: "session.apply"; actions: SessionAction[] };

export type Health = {
  boxlite: string;
  boxes: number;
  /** Why no box can run here, for a person. */
  problem?: string;
};

export type HelperImage = { key: string; source: string; commit?: string; sizeBytes: number };
export type HelperSession = { sessionId: string; state: "ready" | "compacted"; bytes?: number; busy?: true };

/** How a run's box ended. */
export type BoxExit = {
  /**
   * - `runner`: the runner ended by itself
   * - `memory`: it was killed because the box had no memory left
   * - `deadline`: the run's time was over
   * - `vm`: the VM went away under it
   * - `destroyed`: the worker asked for it, or went away
   */
  cause: "runner" | "memory" | "deadline" | "vm" | "destroyed";
  code: number | null;
  signal: string | null;
  /** What BoxLite said about it. */
  detail?: string;
};

export type HelperEvent =
  /** For a person: what is being done. */
  | { type: "progress"; text: string }
  /** The runner has started. */
  | { type: "started" }
  | { type: "output"; stream: "stdout" | "stderr"; text: string }
  | { type: "result"; value: unknown }
  | { type: "error"; message: string };

/** Which answer belongs to which request. */
export type HelperResults = {
  attach: null;
  health: Health;
  probe: null;
  run: BoxExit;
  destroy: null;
  "image.import": null;
  "image.assign": boolean;
  "image.list": HelperImage[];
  "image.prune": null;
  "session.list": { sessions: HelperSession[]; freeBytes: number };
  "session.apply": null;
};

/** Environment of the helper container. Nothing in it is secret. */
export const HELPER_CONFIG_ENV = "APEX_BOXLITE_CONFIG";

export type HelperConfig = {
  /** Addresses and ranges boxes must not reach besides the private ones: the machine's own. */
  deny: string[];
  /** The socket to which the helper passes on what runners ask of the server. */
  relay: string;
  runtime: BoxRuntime;
};

/** What a box gets to run the runner with, and where it is in the helper. */
export type BoxRuntime = {
  /** Read-only directories: `host` in the helper, `guest` in the box, below `BOX_SHARED`. */
  mounts: { host: string; guest: string }[];
  /** Paths in the box. */
  node: string;
  runner: string;
  /** Certificate authorities for an image that has none. */
  certificates: string;
  /** More for the runner's environment, e.g. where the agents' files are. */
  env: Record<string, string>;
};

/** Places in the helper container. The sessions' files are a volume of their own, in `sessions` below this one. */
export const HELPER_VOLUME = "/boxlite";
export const HELPER_SOCKET = "/run/apex-boxlite/helper.sock";
export const HELPER_HOST_DIR = "/app/boxlite";
/** The copies of repositories, read-only: `<id>/repository.git`. */
export const HELPER_COPIES = "/run/apex-repositories";

/** In a box: everything it can only read is below this, in one mount (../host/shared.ts). */
export const BOX_SHARED = "/opt/apex";
/** There, the copies of repositories the run got. */
export const BOX_COPIES = `${BOX_SHARED}/repositories`;

/** Where the workspace's image has repositories ready, as in a container (provider-container/guest/launch.mjs). */
export const BOX_PREPARED = "/opt/apex-workspace";

/** How often the worker gives a sign of life, and how long the helper goes on without one. */
export const BEAT_MS = 5_000;
export const WORKER_GRACE_MS = 30_000;

/** The largest single frame. A longer one is not from our worker. */
export const MAX_FRAME_BYTES = 16 * 1024 * 1024;

export function frame(data: string | Uint8Array): Buffer {
  const body = Buffer.from(data as Uint8Array);
  const head = Buffer.allocUnsafe(4);
  head.writeUInt32BE(body.length);
  return Buffer.concat([head, body]);
}

/** Cut a byte stream into frames. Ends quietly at the end of the stream, also within a frame. */
export async function* readFrames(stream: AsyncIterable<Uint8Array>): AsyncGenerator<Buffer> {
  // Kept as a list: joining on every chunk would copy a large frame many times.
  let chunks: Buffer[] = [];
  let size = 0;
  const take = (count: number) => {
    const all = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
    chunks = all.length > count ? [all.subarray(count)] : [];
    size -= count;
    return all.subarray(0, count);
  };
  let wanted = -1;
  for await (const chunk of stream) {
    chunks.push(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength));
    size += chunk.byteLength;
    for (;;) {
      if (wanted < 0) {
        if (size < 4) break;
        wanted = take(4).readUInt32BE();
        if (wanted > MAX_FRAME_BYTES) throw new Error("The message is too large.");
      }
      if (size < wanted) break;
      const body = wanted ? take(wanted) : Buffer.alloc(0);
      wanted = -1;
      yield body;
    }
  }
}

/** Cut a text stream into lines, without the empty ones. */
export async function* readLines(stream: AsyncIterable<string | Uint8Array>): AsyncGenerator<string> {
  // A line without an end, from a box that was taken over, must not fill the memory.
  const decoder = new TextDecoder();
  let rest = "";
  for await (const chunk of stream) {
    const lines = (rest + (typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true }))).split("\n");
    rest = lines.pop()!;
    if (rest.length > MAX_FRAME_BYTES) throw new Error("The line is too long.");
    for (const line of lines) if (line.trim()) yield line;
  }
  if (rest.trim()) yield rest;
}
