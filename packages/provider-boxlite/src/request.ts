// One request to the helper: the client command, started in its container
// (./protocol.ts has what is said).
import type { ContainerEngine } from "@apex/provider/engine";

import {
  BEAT_MS,
  frame,
  HELPER_HOST_DIR,
  type HelperEvent,
  type HelperRequest,
  type HelperResults,
  readLines,
} from "./protocol.ts";

export type RequestOptions = {
  engine: ContainerEngine;
  container: string;
  /** An image's tar, for an import. */
  payload?: AsyncIterable<Uint8Array>;
  /** Gives up: the helper stops what it does for this request. */
  signal?: AbortSignal;
  onEvent?(event: HelperEvent): void;
};

/** The helper gave no answer: it, or the way to it, is gone. */
export class HelperGone extends Error {}

/** After giving up, how long the helper may take to answer before its connection is cut. */
const LET_GO_MS = 30_000;

export function sendRequest<T extends HelperRequest>(request: T, options: RequestOptions): Promise<HelperResults[T["type"]]> {
  return exchange(request, options) as Promise<HelperResults[T["type"]]>;
}

async function exchange(request: HelperRequest, { engine, container, payload, signal, onEvent }: RequestOptions): Promise<unknown> {
  if (signal?.aborted) throw new Error("Aborted.");
  const process = engine.start(["exec", "--interactive", container, "node", `${HELPER_HOST_DIR}/client.js`]);
  const { stdin, stdout, stderr } = process;
  // Whatever breaks, the end of its output tells.
  stdin.on("error", () => {});
  let complaint = "";
  stderr.on("data", (chunk) => (complaint = (complaint + chunk).slice(-2_000)));

  const write = async (data: Buffer) => {
    if (stdin.writable && !stdin.write(data)) {
      await new Promise<void>((resolve) => {
        const done = () => {
          for (const event of ["drain", "close", "error"]) stdin.off(event, done);
          resolve();
        };
        for (const event of ["drain", "close", "error"]) stdin.on(event, done);
      });
    }
  };

  let cut: NodeJS.Timeout | undefined;
  const giveUp = () => {
    // The end of the input is what tells the helper to stop. Not a kill: that
    // ends only the engine's command here, and this waits until it did stop.
    stdin.end();
    cut ??= setTimeout(() => process.kill(), LET_GO_MS);
  };
  signal?.addEventListener("abort", giveUp, { once: true });
  // The connection would otherwise be silent for hours, and a stuck one unnoticed.
  const beat = request.type === "attach" ? setInterval(() => void write(frame("\n")), BEAT_MS) : undefined;

  let sendError: unknown;
  try {
    // The token goes this way: never as an argument, which every user of the machine can read.
    await write(frame(JSON.stringify(request)));
    if (payload) {
      void (async () => {
        for await (const chunk of payload) {
          if (!stdin.writable) return;
          await write(frame(chunk));
        }
        await write(frame(""));
      })().catch((error) => {
        // Without the last frame the helper won't take it for a whole image.
        sendError = error;
        giveUp();
      });
    }
    for await (const line of readLines(stdout as AsyncIterable<Uint8Array>)) {
      let event: HelperEvent;
      try {
        event = JSON.parse(line);
      } catch {
        continue;
      }
      if (event.type === "result") return event.value;
      if (event.type === "error") throw sendError ?? new Error(event.message);
      onEvent?.(event);
    }
    await process.exited;
    throw sendError ?? new HelperGone(complaint.trim().split("\n").at(-1) || "The sandbox helper stopped.");
  } finally {
    signal?.removeEventListener("abort", giveUp);
    clearInterval(beat);
    // It ends by itself now that it has answered. If not, it is ended.
    stdin.end();
    cut ??= setTimeout(() => process.kill(), 5_000);
    void process.exited.then(() => clearTimeout(cut));
  }
}

