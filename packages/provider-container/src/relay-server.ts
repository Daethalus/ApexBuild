// The filter between agents and the server: an HTTP proxy that passes on
// `/api/runner/*` and nothing else. The worker has one, and BoxLite's helper
// another in front of it (docs/runtimes.md §3, §6). Whoever talks to it may be
// hostile: an agent is root where it runs, and doesn't need the runner to ask.
//
// Uses only Node, because BoxLite's helper bundles it.
import http from "node:http";
import https from "node:https";
import type { Socket } from "node:net";
import type { Duplex } from "node:stream";

const PREFIX = "/api/runner/";
/**
 * Requests at once with one token. A runner has an event stream, and one per
 * tool call and upload. What a run opens beyond that is refused, or it could
 * take the connections of the others.
 */
const MAX_PER_TOKEN = 256;
/** Connections without a request. The one idle for longest is closed for a new one. */
const MAX_IDLE = 512;

/** Headers that belong to one connection, not to the request (RFC 9110 §7.6.1). */
const HOP_BY_HOP = ["connection", "keep-alive", "proxy-connection", "proxy-authenticate", "proxy-authorization", "te", "trailer", "upgrade", "expect"];
/** Who asks: a run doesn't get to say. */
const ABOUT_THE_CLIENT = ["host", "forwarded", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-forwarded-port", "x-real-ip"];
/**
 * How long the body is. `Connection: transfer-encoding` would make a proxy that
 * follows the RFC drop it. The body then goes out without any framing, and the
 * server takes it for the next request: one that nobody filtered, on a
 * connection that others use.
 */
const FRAMING = ["content-length", "transfer-encoding"];

/** The path to forward, or null when it isn't clearly the runner API's. */
export function runnerPath(target: string): string | null {
  if (!target.startsWith(PREFIX)) return null;
  const path = target.split(/[?#]/, 1)[0]!;
  let decoded: string;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    return null;
  }
  // Whatever could lead out of the prefix, however the server reads it. An
  // encoded slash alone is fine: a tool's name may have one.
  if (path.includes("//") || /[\u0000-\u0020\u007f\\]|%5c|%2e/i.test(decoded) || /%5c|%2e/i.test(path)) return null;
  if (decoded.split("/").some((part) => part === "." || part === "..")) return null;
  return target;
}

function forwardable(headers: readonly string[], drop: readonly string[]): string[] {
  const dropped = new Set([...HOP_BY_HOP, ...drop]);
  for (let index = 0; index < headers.length; index += 2) {
    if (headers[index]!.toLowerCase() !== "connection") continue;
    for (const name of headers[index + 1]!.split(",")) dropped.add(name.trim().toLowerCase());
  }
  for (const name of FRAMING) dropped.delete(name);
  const result: string[] = [];
  for (let index = 0; index < headers.length; index += 2) {
    if (!dropped.has(headers[index]!.toLowerCase())) result.push(headers[index]!, headers[index + 1]!);
  }
  return result;
}

export type RelayServerOptions = {
  /** The server's URL, or the socket of another relay. */
  target: { url: string } | { socket: string };
  /** The answer to `/apex-relay`, by which a probe knows that it got here. */
  word?: string;
  log(...args: unknown[]): void;
};

/** The HTTP server, not listening yet. */
export function createRelayServer({ target, word, log }: RelayServerOptions): http.Server {
  const base = "url" in target ? new URL(target.url) : null;
  const client = base?.protocol === "https:" ? https : http;
  const agent = new client.Agent({ keepAlive: true, maxSockets: Infinity });
  const prefix = base?.pathname.replace(/\/+$/, "") ?? "";
  const where: http.RequestOptions = base
    ? // An IPv6 address without its brackets.
      { protocol: base.protocol, hostname: base.hostname.replace(/^\[|\]$/g, ""), port: base.port }
    : { socketPath: (target as { socket: string }).socket };
  const active = new Map<string, number>();
  let lastProblem = "";

  const server = http.createServer((request, response) => {
    // An answer that comes before the end of the request ends the connection,
    // or a body that never ends would hold it for ever.
    const ending = () => (request.complete ? [] : ["Connection", "close"]);
    const refuse = (status: number, text: string) => void response.writeHead(status, ending()).end(`${text}\n`);
    if (word && request.url === "/apex-relay") return void response.end(word);
    const path = runnerPath(request.url ?? "");
    if (!path) return refuse(403, "The relay only passes on the runner API.");
    const token = request.headers.authorization ?? "";
    const now = active.get(token) ?? 0;
    if (now >= MAX_PER_TOKEN) return refuse(503, "This run has too many requests open.");
    active.set(token, now + 1);

    const headers = forwardable(request.rawHeaders, ABOUT_THE_CLIENT);
    headers.push("Host", base?.host ?? "apexbuild");
    const upstream = client.request({ ...where, path: prefix + path, method: request.method, headers, agent }, (answer) => {
      lastProblem = "";
      response.writeHead(answer.statusCode ?? 502, answer.statusMessage, [...forwardable(answer.rawHeaders, []), ...ending()]);
      // An event stream's headers go out before its first event.
      response.flushHeaders();
      answer.pipe(response);
      // Cut off: the runner must see that, not a short answer that looks whole.
      answer.on("error", () => response.destroy());
      answer.on("close", () => {
        if (!answer.complete) response.destroy();
      });
    });
    upstream.setNoDelay(true);
    upstream.on("error", (error) => {
      if (response.destroyed || response.writableEnded) return;
      // Once per outage: every runner tries again and again.
      if (error.message !== lastProblem) log(`The relay can't reach the server: ${error.message}`);
      lastProblem = error.message;
      if (response.headersSent) response.destroy();
      // Without ApexBuild's own header, so the runner tries again.
      else refuse(502, "The worker can't reach the server.");
    });
    response.on("close", () => {
      const left = active.get(token)! - 1;
      if (left) active.set(token, left);
      else active.delete(token);
      // The runner went away, and with it an event stream; or the server
      // answered without reading the rest.
      if (!response.writableFinished || !request.complete) upstream.destroy();
    });
    request.on("error", () => upstream.destroy());
    // Not only with the first of the body.
    upstream.flushHeaders();
    request.pipe(upstream);
  });

  // In the order they became idle.
  const idle = new Set<Socket>();
  const rest = (socket: Socket) => {
    if (socket.destroyed) return;
    idle.add(socket);
    if (idle.size > MAX_IDLE) for (const oldest of idle) return void oldest.destroy();
  };
  server.on("connection", (socket) => {
    socket.setNoDelay(true);
    socket.on("close", () => idle.delete(socket));
    rest(socket);
  });
  server.prependListener("request", ({ socket }, response) => {
    idle.delete(socket);
    response.on("close", () => rest(socket));
  });
  server.on("clientError", (_error, socket: Duplex) => socket.destroy());
  // An upload takes as long as it takes. Idle connections stay open for the
  // runner's next request, longer than its own client keeps them.
  server.requestTimeout = 0;
  server.keepAliveTimeout = 60_000;
  server.on("close", () => agent.destroy());
  return server;
}
