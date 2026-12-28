// The way from the boxes to the server: an HTTP proxy on the helper's loopback,
// which BoxLite shows every box as one address (./network.ts). It passes on
// `/api/runner/*` and nothing else, to the worker's relay, whose socket is
// mounted here. A box is hostile, so the filter is here too and not only there.
import type { Server } from "node:http";
import { connect } from "node:net";

import { createRelayServer } from "@apex/provider-container/relay-server";

export async function startRelay(socket: string, port: number, log: (...args: unknown[]) => void): Promise<Server> {
  const server = createRelayServer({ target: { socket }, log });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  return server;
}

/** Whether something answers at the socket. Null when it does, else why not. */
export function checkRelay(path: string, timeoutMs = 10_000): Promise<string | null> {
  return new Promise((resolve) => {
    const socket = connect({ path });
    const end = (problem: string | null) => {
      socket.destroy();
      resolve(problem);
    };
    socket.setTimeout(timeoutMs, () => end("no answer"));
    socket.once("connect", () => end(null));
    socket.once("error", (error: NodeJS.ErrnoException) => end(error.code ?? error.message));
  });
}
