// How a sandbox reaches the server: through the worker (docs/runtimes.md §3,
// "Reaching the server"). The worker listens, and forwards `/api/runner/*`
// and nothing else (relay-server.ts). A sandbox always finds it as a Unix socket in a mounted
// directory, /run/apex/relay.sock. That socket is
//
// - the worker's own, in a directory of this machine, where a container can
//   use it: a worker that is a process on the engine's own Linux machine;
// - else one in a named volume, held by a helper container that passes on to the
//   worker's loopback port. When the worker is itself in a container, the
//   helper joins that container's network, so nothing about how the worker was
//   started has to change. With Docker Desktop it goes to the machine;
// - or, where no network leads from the engine's virtual machine to the worker's
//   loopback, the same helper without any: it passes on over its own stdin and
//   stdout, which the worker holds (guest/tunnel.mjs).
//
// Which one works is tried with a container, never assumed.
import { randomBytes } from "node:crypto";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import type http from "node:http";
import net, { type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

import { INSTANCE_ID, type ContainerEngine, type EngineProcess } from "@apex/provider/engine";

import { createTunnel } from "../guest/tunnel.mjs";
import { findSelf, type SelfSources } from "./apex-image.ts";
import { delay, errorText, failureText, isPodman } from "./engine.ts";
import { CREATE_TIMEOUT_MS, guestFile, runHelper, RUNTIME_NODE, type HelperContext } from "./helper.ts";
import { containerLabels, createVolume, listVolumes, prefixOf, removeForSure, removeVolume, uniqueName, volumeLabels } from "./names.ts";
import { createRelayServer } from "./relay-server.ts";
import { SHARED_VOLUME } from "./runtime-volume.ts";

/** The directory in every container that mounts the relay, and the socket in it. */
export const RELAY_MOUNT = "/run/apex";
export const RELAY_SOCKET = `${RELAY_MOUNT}/relay.sock`;

export type Relay = {
  /**
   * `create` options that mount it into a container at `RELAY_MOUNT`,
   * read-only. That doesn't keep anybody from connecting. But an agent is root
   * in its container: in a writable directory it could put a socket of its own
   * in this one's place, and all other runs would hand it their tokens.
   */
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
  signal?: AbortSignal;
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
  const { engine, log, signal } = options;
  const word = randomBytes(16).toString("hex");
  const server = () => createRelayServer({ target: { url: options.backendUrl }, word, log });
  const probe = async (relay: Relay) => {
    try {
      await runHelper(options, {
        image: options.image,
        entrypoint: RUNTIME_NODE,
        args: [guestFile("probe.mjs"), word],
        options: [...options.runtime, ...relay.options],
        timeoutMs: 45_000,
        ...(signal && { signal }),
      });
      return relay;
    } catch (error) {
      await relay.close();
      throw error;
    }
  };

  const problems: string[] = [];
  const attempt = async (what: string, start: () => Promise<Relay>): Promise<Relay | null> => {
    signal?.throwIfAborted();
    try {
      const relay = await probe(await start());
      log(`Runs reach the server through ${relay.description}.`);
      return relay;
    } catch (error) {
      signal?.throwIfAborted();
      problems.push(`${what}: ${errorText(error)}`);
      return null;
    }
  };

  const local = (options.platform ?? process.platform) === "linux" && !engine.desktop;
  const self = await findSelf(engine, options.self);
  let relay: Relay | null = null;
  if (self) {
    relay = await attempt("in the worker's network", () => helperRelay(options, server(), { network: `container:${self.id}`, hosts: ["127.0.0.1"] }, "a helper in this container's network"));
  } else if (local) {
    relay =
      (await attempt("over a shared socket", () => socketRelay(server()))) ??
      // SELinux, or an engine that sees another /tmp (Docker as a snap).
      (await attempt("over the machine's loopback", () => helperRelay(options, server(), { network: "host", hosts: ["127.0.0.1"] }, "a helper in this machine's network")));
  } else {
    // Each engine knows its own name; Podman's Docker-compatible side knows both.
    const hosts = engine.name === "podman" ? ["host.containers.internal", "host.docker.internal"] : ["host.docker.internal", "host.containers.internal"];
    const byName = () => attempt(`over ${hosts[0]}`, () => helperRelay(options, server(), { hosts }, `a helper and ${hosts[0]}`));
    const byPipes = () => attempt("over the helper's input and output", () => helperRelay(options, server(), "pipes", "a helper's input and output"));
    // Docker Desktop leads its name to this machine's loopback. Podman's, on
    // Windows, is by default the address of WSL's switch: nothing listens
    // there, and a firewall may let the attempt wait until it gives up.
    relay = isPodman(engine) ? ((await byPipes()) ?? (await byName())) : ((await byName()) ?? (await byPipes()));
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
    options: ["--mount", `type=bind,source=${directory},target=${RELAY_MOUNT},readonly`],
    description: "a socket shared with the containers",
    close,
  };
}

const volumeStart = (context: HelperContext) => `${prefixOf(context.owner)}-relay-`;

/** How the helper reaches the worker's port: by these hosts in this network (else the engine's default), or over its stdin and stdout. */
type HelperWay = { network?: string; hosts: readonly string[] } | "pipes";

/** A loopback port of the worker, and a helper container that puts it on a socket in a volume. */
async function helperRelay(options: RelayOptions, server: http.Server, way: HelperWay, description: string): Promise<Relay> {
  const { engine, owner, log } = options;
  const volume = `${volumeStart(options)}${INSTANCE_ID}-${randomBytes(3).toString("hex")}`;
  let closed = false;
  let current: { name: string; process: EngineProcess } | undefined;

  /** One helper, until it ends. Calls `onReady` once it listens; returns what it said last. */
  const runOnce = async (onReady: () => void): Promise<string> => {
    const name = uniqueName(owner, "relay");
    try {
      const { port } = server.address() as AddressInfo;
      const [network, args] = way === "pipes" ? ["none", []] : [way.network, [String(port), ...way.hosts]];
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
          // Its output is the runs' traffic, with their tokens. Never into a file.
          ...(way === "pipes" ? ["--log-driver", "none"] : []),
          ...containerLabels(owner, "relay"),
          ...options.runtime,
          "--volume",
          `${volume}:${RELAY_MOUNT}`,
          "--entrypoint",
          RUNTIME_NODE,
          options.image,
          guestFile("relay.mjs"),
          ...args,
        ],
        { timeoutMs: CREATE_TIMEOUT_MS }
      );
      if (closed) return "closed";
      const process = engine.start(["start", "--attach", "--interactive", name]);
      current = { name, process };
      let said = "";
      const accept = () => net.connect({ host: "127.0.0.1", port, allowHalfOpen: true });
      const tunnel = way === "pipes" ? createTunnel(process.stdin, accept) : null;
      process.stdout.setEncoding("latin1").on("data", (text: string) => {
        // Not a frame: the tunnel passes over it.
        if (text.includes("APEX-READY")) onReady();
        tunnel?.receive(text);
      });
      process.stderr.on("data", (chunk) => (said = (said + String(chunk)).slice(-2_000)));
      const { code } = await process.exited;
      tunnel?.close();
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
    await createVolume(engine, owner, volume, volumeLabels("relay"));
    await new Promise<void>((resolve, reject) => {
      const stop = () => reject(new Error("Stopped."));
      if (options.signal?.aborted) return stop();
      options.signal?.addEventListener("abort", stop, { once: true });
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
  return { options: ["--volume", `${volume}:${RELAY_MOUNT}:${SHARED_VOLUME}`], description, close };
}

/** What earlier processes left. One that is still in use stays. */
export async function deleteOldRelayVolumes(context: HelperContext): Promise<void> {
  const start = volumeStart(context);
  for (const name of await listVolumes(context.engine, context.owner)) {
    if (!name.startsWith(start) || name.startsWith(start + INSTANCE_ID)) continue;
    await removeVolume(context.engine, context.owner, name, 1).catch(() => {});
  }
}
