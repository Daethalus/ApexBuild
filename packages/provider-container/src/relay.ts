// How a sandbox reaches the server: through the worker (docs/runtimes.md §3,
// "Reaching the server"). The worker listens, and forwards `/api/runner/*`
// and nothing else. A sandbox always finds it as a Unix socket in a mounted
// directory, /run/apex/relay.sock. That socket is
//
// - the worker's own, in a directory of this machine, where a container can
//   use it: a worker that is a process on the engine's own Linux machine;
// - else one in a named volume, held by a helper container that passes on to the
//   worker's loopback port. When the worker is itself in a container, the
//   helper joins that container's network, so nothing about how the worker was
//   started has to change. With Docker Desktop it goes to the machine.
//
// Which one works is tried with a container, never assumed.
import { randomBytes } from "node:crypto";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Duplex } from "node:stream";

import { INSTANCE_ID, type ContainerEngine, type EngineProcess } from "@apex/provider/engine";

import { findSelf, type SelfSources } from "./apex-image.ts";
import { delay, errorText, failureText } from "./engine.ts";
import { CREATE_TIMEOUT_MS, guestFile, runHelper, RUNTIME_NODE, type HelperContext } from "./helper.ts";
import { containerLabels, createVolume, listVolumes, prefixOf, removeForSure, removeVolume, ROLE_LABEL, uniqueName } from "./names.ts";

/** The directory in every container that mounts the relay, and the socket in it. */
export const RELAY_MOUNT = "/run/apex";
export const RELAY_SOCKET = `${RELAY_MOUNT}/relay.sock`;

/** Headers that belong to one connection, not to the request (RFC 9110 §7.6.1). */
const HOP_BY_HOP = new Set(["connection", "keep-alive", "proxy-connection", "proxy-authenticate", "proxy-authorization", "te", "trailer", "upgrade", "expect"]);

/** The path to forward, or null when it isn't the runner API's. */
export function runnerPath(target: string): string | null {
  let url: URL;
  try {
    // Resolves "..", also as %2e%2e, and drops a host in the request line.
    url = new URL(target, "http://relay");
    // An encoded slash could still hide a step up from a server that decodes it.
    if (decodeURIComponent(url.pathname).split(/[/\\]/).includes("..")) return null;
  } catch {
    return null;
  }
  return url.pathname.startsWith("/api/runner/") ? url.pathname + url.search : null;
}

function forwardable(headers: string[], drop: readonly string[] = []): string[] {
  const named = new Set<string>(drop);
  for (let index = 0; index < headers.length; index += 2) {
    if (headers[index]!.toLowerCase() !== "connection") continue;
    for (const name of headers[index + 1]!.split(",")) named.add(name.trim().toLowerCase());
  }
  const result: string[] = [];
  for (let index = 0; index < headers.length; index += 2) {
    const name = headers[index]!.toLowerCase();
    if (!HOP_BY_HOP.has(name) && !named.has(name)) result.push(headers[index]!, headers[index + 1]!);
  }
  return result;
}

/** The worker's side: an HTTP server that isn't listening yet. */
export function createRelayServer(backendUrl: string, word: string, log: (...args: unknown[]) => void): http.Server {
  const backend = new URL(backendUrl);
  const client = backend.protocol === "https:" ? https : http;
  const agent = new client.Agent({ keepAlive: true, maxSockets: Infinity });
  const base = backend.pathname.replace(/\/+$/, "");
  let lastProblem = "";

  const server = http.createServer((request, response) => {
    if (request.url === "/apex-relay") return void response.end(word);
    const target = runnerPath(request.url ?? "");
    if (!target) return void response.writeHead(403).end("The relay only passes on the runner API.\n");
    const headers = forwardable(request.rawHeaders, ["host"]);
    headers.push("Host", backend.host);
    const upstream = client.request(
      {
        protocol: backend.protocol,
        // An IPv6 address without its brackets.
        hostname: backend.hostname.replace(/^\[|\]$/g, ""),
        port: backend.port,
        path: base + target,
        method: request.method,
        headers,
        agent,
      },
      (answer) => {
        lastProblem = "";
        response.writeHead(answer.statusCode ?? 502, answer.statusMessage, forwardable(answer.rawHeaders));
        // An event stream's headers go out before its first event.
        response.flushHeaders();
        answer.pipe(response);
        // Cut off: the runner must see that, not a short answer that looks whole.
        answer.on("error", () => response.destroy());
        answer.on("close", () => {
          if (!answer.complete) response.destroy();
        });
      }
    );
    upstream.setNoDelay(true);
    upstream.on("error", (error) => {
      if (response.destroyed) return;
      // Once per outage: every runner tries again and again.
      if (error.message !== lastProblem) log(`The relay can't reach the server: ${error.message}`);
      lastProblem = error.message;
      if (response.headersSent) response.destroy();
      // Without ApexBuild's own header, so the runner tries again.
      else response.writeHead(502).end("The worker can't reach the server.\n");
    });
    // The runner went away: so does the request, and with it an event stream.
    response.on("close", () => {
      if (!response.writableFinished) upstream.destroy();
    });
    request.on("error", () => upstream.destroy());
    request.pipe(upstream);
  });
  server.on("connection", (socket) => socket.setNoDelay(true));
  server.on("clientError", (_error, socket: Duplex) => socket.destroy());
  // An upload takes as long as it takes. Idle connections stay open for the
  // runner's next request, longer than its own client keeps them.
  server.requestTimeout = 0;
  server.keepAliveTimeout = 60_000;
  server.on("close", () => agent.destroy());
  return server;
}

export type Relay = {
  /** `create` options that mount it into a container at `RELAY_MOUNT`. */
  options: string[];
  /** For the log, e.g. "a socket shared with the containers". */
  description: string;
  close(): Promise<void>;
};

export type RelayOptions = HelperContext & {
  /** Where this process reaches the server. */
  backendUrl: string;
  /** ApexBuild's image, by id. */
  image: string;
  /** `RuntimeVolume.options`: the helper's code is on it. */
  runtime: readonly string[];
  /** Tests replace how the worker finds its own container. */
  self?: SelfSources;
  platform?: string;
};

const listen = (server: http.Server, where: string | { host: string; port: number }) =>
  new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(where, () => {
      server.off("error", reject);
      server.on("error", () => {});
      resolve();
    });
  });

const closeServer = (server: http.Server) =>
  new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });

/** Start it, and see that a container gets through. Rejects with a message for a person. */
export async function startRelay(options: RelayOptions): Promise<Relay> {
  const { engine, log } = options;
  const word = randomBytes(16).toString("hex");
  const server = () => createRelayServer(options.backendUrl, word, log);
  const probe = async (relay: Relay) => {
    try {
      await runHelper(options, {
        image: options.image,
        entrypoint: RUNTIME_NODE,
        args: [guestFile("probe.mjs"), word],
        options: [...options.runtime, ...relay.options],
        timeoutMs: 45_000,
      });
      return relay;
    } catch (error) {
      await relay.close();
      throw error;
    }
  };

  const problems: string[] = [];
  const attempt = async (what: string, start: () => Promise<Relay>): Promise<Relay | null> => {
    try {
      const relay = await probe(await start());
      log(`Runs reach the server through ${relay.description}.`);
      return relay;
    } catch (error) {
      problems.push(`${what}: ${errorText(error)}`);
      return null;
    }
  };

  const local = (options.platform ?? process.platform) === "linux" && !engine.desktop;
  const self = await findSelf(engine, options.self);
  let relay: Relay | null = null;
  if (self) {
    relay = await attempt("in the worker's network", () => helperRelay(options, server(), `container:${self.id}`, ["127.0.0.1"], "a helper in this container's network"));
  } else if (local) {
    relay =
      (await attempt("over a shared socket", () => socketRelay(server()))) ??
      // SELinux, or an engine that sees another /tmp (Docker as a snap).
      (await attempt("over the machine's loopback", () => helperRelay(options, server(), "host", ["127.0.0.1"], "a helper in this machine's network")));
  } else {
    // Each engine knows its own name; Podman's Docker-compatible side knows both.
    const hosts = engine.name === "podman" ? ["host.containers.internal", "host.docker.internal"] : ["host.docker.internal", "host.containers.internal"];
    relay = await attempt(`over ${hosts[0]}`, () => helperRelay(options, server(), undefined, hosts, `a helper and ${hosts[0]}`));
  }
  if (!relay) throw new Error(`Containers can't reach this worker (${problems.join("; ")}).`);
  return relay;
}

/** The worker's own socket, in a directory containers mount. */
async function socketRelay(server: http.Server): Promise<Relay> {
  // Short: a socket's path has at most 107 characters.
  const directory = await mkdtemp(path.join(tmpdir(), "apex-relay-"));
  const close = async () => {
    await closeServer(server);
    await rm(directory, { recursive: true, force: true }).catch(() => {});
  };
  try {
    await listen(server, path.join(directory, "relay.sock"));
    // Root in a rootless engine's container is another user here. Whoever
    // connects still needs a run's token.
    await chmod(directory, 0o755);
    await chmod(path.join(directory, "relay.sock"), 0o666);
  } catch (error) {
    await close();
    throw error;
  }
  return {
    // `--mount`, because `--volume` makes a directory that isn't there, e.g. on another machine.
    options: ["--mount", `type=bind,source=${directory},target=${RELAY_MOUNT}`],
    description: "a socket shared with the containers",
    close,
  };
}

const volumeStart = (context: HelperContext) => `${prefixOf(context.owner)}-relay-`;

/** A loopback port of the worker, and a helper container that puts it on a socket in a volume. */
async function helperRelay(
  options: RelayOptions,
  server: http.Server,
  network: string | undefined,
  hosts: readonly string[],
  description: string
): Promise<Relay> {
  const { engine, owner, log } = options;
  const volume = `${volumeStart(options)}${INSTANCE_ID}-${randomBytes(3).toString("hex")}`;
  const mount = ["--volume", `${volume}:${RELAY_MOUNT}`];
  let closed = false;
  let current: { name: string; process: EngineProcess } | undefined;

  /** One helper, until it ends. Calls `onReady` once it listens; returns what it said last. */
  const runOnce = async (onReady: () => void): Promise<string> => {
    const name = uniqueName(owner, "relay");
    try {
      await engine.run(
        [
          "create",
          "--name",
          name,
          "--pull",
          "never",
          "--interactive",
          "--no-healthcheck",
          "--user",
          "0:0",
          // SELinux lets confined containers connect to an unconfined one's
          // socket, but not to each other's. The helper runs only our own code.
          "--security-opt",
          "label=disable",
          ...(network ? ["--network", network] : []),
          ...containerLabels(owner, "relay"),
          ...options.runtime,
          ...mount,
          "--entrypoint",
          RUNTIME_NODE,
          options.image,
          guestFile("relay.mjs"),
          String((server.address() as AddressInfo).port),
          ...hosts,
        ],
        { timeoutMs: CREATE_TIMEOUT_MS }
      );
      if (closed) return "closed";
      const process = engine.start(["start", "--attach", "--interactive", name]);
      current = { name, process };
      let said = "";
      process.stdout.on("data", (chunk) => {
        if (String(chunk).includes("APEX-READY")) onReady();
      });
      process.stderr.on("data", (chunk) => (said = (said + String(chunk)).slice(-2_000)));
      const { code } = await process.exited;
      return failureText(said) || `the relay's helper container ended (${code})`;
    } catch (error) {
      return errorText(error);
    } finally {
      current = undefined;
      await removeForSure(engine, name, log);
    }
  };

  let running: Promise<void> = Promise.resolve();
  const close = async () => {
    closed = true;
    await closeServer(server);
    current?.process.kill();
    await running;
    await removeVolume(engine, owner, volume).catch((error) => log(`Couldn't delete the relay's volume: ${errorText(error)}`));
  };

  try {
    await listen(server, { host: "127.0.0.1", port: 0 });
    await createVolume(engine, owner, volume, { [ROLE_LABEL]: "relay" });
    await new Promise<void>((resolve, reject) => {
      running = (async () => {
        let ready = false;
        while (!closed) {
          const why = await runOnce(() => {
            ready = true;
            resolve();
          });
          if (!ready) return reject(new Error(why));
          if (closed) return;
          // Runners try again for minutes, so a new one is in time.
          log(`Starting the relay's helper container again: ${why}`);
          await delay(1_000);
        }
      })();
    });
  } catch (error) {
    await close();
    throw error;
  }
  return { options: mount, description, close };
}

/** What earlier processes left. One that is still in use stays. */
export async function deleteOldRelayVolumes(context: HelperContext): Promise<void> {
  const start = volumeStart(context);
  for (const name of await listVolumes(context.engine, context.owner)) {
    if (!name.startsWith(start) || name.startsWith(start + INSTANCE_ID)) continue;
    await removeVolume(context.engine, context.owner, name, 1).catch(() => {});
  }
}
