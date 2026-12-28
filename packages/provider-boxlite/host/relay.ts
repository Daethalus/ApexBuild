// The way from the boxes to the server: an HTTP proxy on the helper's loopback,
// which BoxLite shows every box as one address (./network.ts). It passes on
// `/api/runner/*` and nothing else, to the relay of provider-container or to
// the server itself. A box is hostile, so the filter is here too and not only
// at the other end.
import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  request as httpRequest,
  type Server,
  type ServerResponse,
} from "node:http";
import { request as httpsRequest } from "node:https";
import { connect } from "node:net";

import type { RelayTarget } from "../src/protocol.ts";

const PREFIX = "/api/runner/";
/** Between two hops only, or about who asks: not the box's to say. */
const DROPPED = [
  "connection",
  "forwarded",
  "keep-alive",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-real-ip",
];

/** Whether the relay passes a request for this path on. */
export function isRunnerPath(target: string): boolean {
  if (!target.startsWith(PREFIX)) return false;
  const path = target.split("?", 1)[0];
  let decoded: string;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    return false;
  }
  // Whatever could lead out of the prefix, however the server reads it.
  return !/\\|\/\/|(^|\/)\.\.?(\/|$)|%2f|%5c|%2e/i.test(`${decoded}\n${path}`) && !/[\u0000-\u0020\u007f]/.test(decoded);
}

export async function startRelay(target: RelayTarget, port: number, log: (...args: unknown[]) => void): Promise<Server> {
  const base = "url" in target ? new URL(target.url) : null;
  const send = base?.protocol === "https:" ? httpsRequest : httpRequest;

  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const fail = (status: number) => {
      if (response.headersSent) response.destroy();
      else response.writeHead(status, { "content-type": "text/plain", connection: "close" }).end();
    };
    if (!isRunnerPath(request.url ?? "")) return fail(404);
    const headers: IncomingHttpHeaders = { ...request.headers, host: base?.host ?? "apexbuild" };
    for (const name of DROPPED) delete headers[name];
    // Without a length the body needs this, or it would be read as a second
    // request, which nobody filtered. Node adds it by itself only for a POST.
    if (request.headers["transfer-encoding"]) headers["transfer-encoding"] = "chunked";
    const upstream = send({
      ...("socket" in target
        ? { socketPath: target.socket }
        : { host: base!.hostname.replace(/^\[|\]$/g, ""), port: base!.port || undefined }),
      method: request.method,
      path: `${base?.pathname.replace(/\/+$/, "") ?? ""}${request.url}`,
      headers,
    });
    upstream.on("response", (answer) => {
      response.writeHead(answer.statusCode ?? 502, answer.headers);
      // Events are sent one by one: the head must not wait for the first.
      response.flushHeaders();
      answer.pipe(response);
      answer.on("error", () => response.destroy());
    });
    upstream.on("error", (error: NodeJS.ErrnoException) => {
      log(`The relay couldn't reach the server (${error.code ?? error.message}).`);
      fail(502);
    });
    request.on("error", () => upstream.destroy());
    response.on("close", () => upstream.destroy());
    // Not only with the first of the body.
    upstream.flushHeaders();
    request.pipe(upstream);
  });
  // A runner waits for messages for as long as there are none.
  server.requestTimeout = 0;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  return server;
}

/** Whether something answers at the target. Null when it does, else why not. */
export function checkRelay(target: RelayTarget, timeoutMs = 10_000): Promise<string | null> {
  return new Promise((resolve) => {
    const base = "url" in target ? new URL(target.url) : null;
    const socket = connect(
      "socket" in target
        ? { path: target.socket }
        : { host: base!.hostname.replace(/^\[|\]$/g, ""), port: Number(base!.port) || (base!.protocol === "https:" ? 443 : 80) },
    );
    const end = (problem: string | null) => {
      socket.destroy();
      resolve(problem);
    };
    socket.setTimeout(timeoutMs, () => end("no answer"));
    socket.once("connect", () => end(null));
    socket.once("error", (error: NodeJS.ErrnoException) => end(error.code ?? error.message));
  });
}
