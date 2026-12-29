// The helper's daemon: answers requests on a Unix socket (../src/protocol.ts).
import { chmod, mkdir, rm } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import path from "node:path";
import { PassThrough } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";

import {
  type Health,
  type HelperEvent,
  type HelperRequest,
  readFrames,
  WORKER_GRACE_MS,
} from "../src/protocol.ts";
import type { Boxes } from "./boxes.ts";
import { BOXLITE_VERSION } from "./boxlite.ts";
import { messageOf } from "./files.ts";
import type { ImageCache } from "./images.ts";
import type { SessionFiles } from "./session-files.ts";

/** What answers the requests. Without KVM there is none of it, only the reason. */
export type Services = { boxes: Boxes; images: ImageCache; sessions: SessionFiles };

/** Ending the boxes in good order may take this long. Then they end with the helper. */
const END_MS = 20_000;

export type DaemonOptions = {
  socketPath: string;
  services: Services | { problem: string };
  /** Checked again for every `health`: why boxes couldn't work now. */
  check?(): Promise<string | null>;
  /** No worker for this long: end the boxes, then `onAbandoned`. */
  graceMs?: number;
  onAbandoned(): void;
  /** Tests make it short. */
  endMs?: number;
  log(...args: unknown[]): void;
};

export async function startDaemon(options: DaemonOptions): Promise<Server> {
  const { services, log } = options;
  await mkdir(path.dirname(options.socketPath), { recursive: true, mode: 0o700 });
  await rm(options.socketPath, { force: true });

  // The worker's signs of life. Its runs end with their own connections; this
  // is for when those hang, and for a helper nobody needs any more.
  let abandoned: NodeJS.Timeout | undefined;
  const beat = () => {
    clearTimeout(abandoned);
    abandoned = setTimeout(async () => {
      log("The worker is gone. Ending the sandboxes.");
      if ("boxes" in services) await Promise.race([services.boxes.destroyAll(), sleep(options.endMs ?? END_MS)]);
      options.onAbandoned();
    }, options.graceMs ?? WORKER_GRACE_MS);
  };
  beat();

  const answer = async (request: HelperRequest, call: Call): Promise<unknown> => {
    if (request.type === "attach") {
      // The frames that follow are the signs of life; the end of them says nothing more.
      await new Promise<void>((resolve) => call.signal.addEventListener("abort", () => resolve(), { once: true }));
      return null;
    }
    if (request.type === "health") {
      const problem = "problem" in services ? services.problem : await options.check?.();
      const boxes = "problem" in services ? 0 : services.boxes.size;
      return { boxlite: BOXLITE_VERSION, boxes, ...(problem && { problem }) } satisfies Health;
    }
    if ("problem" in services) throw new Error(services.problem);
    const { boxes, images, sessions } = services;
    const progress = (text: string) => void call.send({ type: "progress", text });
    switch (request.type) {
      case "probe": {
        const image = images.hold(request.image);
        try {
          await boxes.probe(image.directory, call.signal);
        } finally {
          image.release();
        }
        return null;
      }
      case "run":
        return boxes.run(request.run, { images, sessions, signal: call.signal, send: call.send });
      case "destroy":
        await boxes.destroy(request.box);
        return null;
      case "image.import":
        await images.import(request, call.payload!, call.signal, progress);
        return null;
      case "image.assign":
        return images.assign(request.key, request.source, request.commit);
      case "image.list":
        return images.list();
      case "image.prune":
        await images.prune(new Set(request.keep));
        return null;
      case "session.list":
        return { sessions: sessions.list(), freeBytes: await sessions.freeBytes() };
      case "session.apply":
        await sessions.apply(request.actions, call.signal);
        return null;
      default:
        throw new Error("The sandbox helper doesn't know this request.");
    }
  };

  const server = createServer({ allowHalfOpen: true }, (socket) => {
    void serve(socket, answer, beat).catch(() => socket.destroy());
  });
  server.on("close", () => clearTimeout(abandoned));
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.socketPath, resolve);
  });
  await chmod(options.socketPath, 0o600);
  return server;
}

type Call = {
  /** The image's tar, for an import. */
  payload?: PassThrough;
  /** The other side is gone, or gave up. */
  signal: AbortSignal;
  /** Resolves when there is room for more. */
  send(event: HelperEvent): Promise<void>;
};

async function serve(socket: Socket, answer: (request: HelperRequest, call: Call) => Promise<unknown>, beat: () => void) {
  const gone = new AbortController();
  socket.on("error", () => {});
  socket.on("close", () => gone.abort());

  const send = async (event: HelperEvent) => {
    if (socket.destroyed || socket.writableEnded || socket.write(`${JSON.stringify(event)}\n`)) return;
    await new Promise<void>((resolve) => {
      const done = () => {
        socket.off("drain", done);
        socket.off("close", done);
        resolve();
      };
      socket.on("drain", done);
      socket.on("close", done);
    });
  };

  // Not the socket itself: that would be destroyed at the end of its input, before the answer.
  const frames = readFrames(socket.iterator({ destroyOnReturn: false }));
  const first = await frames.next();
  if (first.done) return void socket.destroy();
  let request: HelperRequest;
  try {
    request = JSON.parse(first.value.toString());
  } catch {
    // Not what was wrong with it: a request may hold a token.
    await send({ type: "error", message: "The request was damaged." });
    return void socket.end();
  }

  const payload = request.type === "image.import" ? new PassThrough() : undefined;
  payload?.on("error", () => {});
  // Goes on beside the answer: the end of the input ends the work.
  void (async () => {
    for await (const frame of frames) {
      if (request.type === "attach") beat();
      if (!payload || payload.writableEnded || payload.destroyed) continue;
      if (!frame.length) payload.end();
      else if (!payload.write(frame)) {
        await new Promise<void>((resolve) => {
          payload.once("drain", resolve);
          payload.once("close", resolve);
        });
      }
    }
  })()
    .catch(() => {})
    .finally(() => {
      if (payload && !payload.writableEnded) payload.destroy(new Error("The image's transfer was cut short."));
      gone.abort();
    });

  try {
    if (request.type === "attach") beat();
    const value = await answer(request, { payload, signal: gone.signal, send });
    await send({ type: "result", value: value ?? null });
  } catch (error) {
    await send({ type: "error", message: messageOf(error) });
  }
  // The other side ends too: its client has nothing more to wait for.
  socket.end(() => socket.destroy());
}
