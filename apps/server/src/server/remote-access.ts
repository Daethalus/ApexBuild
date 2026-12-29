// Other devices on the desktop app's server (docs/architecture.md §5.9): which
// networks it answers in besides this computer, and their connections. Who may
// sign in there is in `devices.ts`.
//
// The server of the app itself stays on 127.0.0.1. Each address of a chosen
// network gets a listener of its own on the same port, so every request says by
// the way it came whether it is another device's.
import type { Server } from "node:http";
import type { Socket } from "node:net";
import { networkInterfaces } from "node:os";

import {
  REMOTE_NETWORKS,
  type RemoteAccessSettings,
  type RemoteAddress,
  type RemoteNetwork,
} from "@apex/protocol/remote-access";

import { AuthError } from "./auth-store.ts";
import { isLocalMode } from "./config.ts";
import { db } from "./db/index.ts";
import { serverSettings } from "./db/schema.ts";

/** Tailscale alone at first: it encrypts, and only the user's own devices are in it. */
const DEFAULTS: RemoteAccessSettings = { enabled: false, tailscale: true, lan: false };

/** How often to look for addresses that came or went: a laptop changes networks. */
const LOOK_MS = 10_000;

/**
 * Networks inside this computer: of containers and virtual machines. Agents run
 * in some of them, and nobody's phone does.
 */
const INSIDE =
  /^(docker|br-|veth|virbr|podman|cni|lxc|lxd|incus|vmnet|vboxnet|bridge\d{3}|vEthernet \((WSL|Default Switch|nat|Docker)|VirtualBox|VMware)/;
/** A phone company gives out addresses of the range Tailscale uses, too. */
const MODEM = /^(wwan|ppp|rmnet)/;

/**
 * The network an IPv4 address of this computer is in; null for one the server
 * never answers on, such as a public address.
 */
export function networkOf(name: string, address: string): RemoteNetwork | null {
  const [a, b] = address.split(".").map(Number);
  if (a === 100 && b >= 64 && b <= 127) return MODEM.test(name) ? null : "tailscale";
  const isPrivate = a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  return isPrivate && !INSIDE.test(name) ? "lan" : null;
}

/** This computer's addresses that other devices could use, each with its network. */
function findAddresses(): Map<string, RemoteNetwork> {
  const found = new Map<string, RemoteNetwork>();
  for (const [name, infos] of Object.entries(networkInterfaces())) {
    for (const { address, family } of infos ?? []) {
      const network = family === "IPv4" ? networkOf(name, address) : null;
      if (network) found.set(address, network);
    }
  }
  return found;
}

let addresses = findAddresses;

/** Tests only: other addresses than the computer's. */
export function setAddresses(find: typeof findAddresses): void {
  addresses = find;
}

// ---- Settings ---------------------------------------------------------------

/** As stored, for the checks every request goes through. Off while the server isn't running. */
let current: RemoteAccessSettings = { ...DEFAULTS };

export const remoteAccessSettings = (): RemoteAccessSettings => current;

/** Whether another device could pair now. */
export const remoteAccessOn = (): boolean =>
  isLocalMode() && current.enabled && REMOTE_NETWORKS.some((network) => current[network]);

/** Change the settings: what `patch` names. It counts at once, also for devices that are connected. */
export async function changeRemoteAccess(patch: unknown): Promise<void> {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw new AuthError("Invalid JSON body", 400);
  for (const [name, value] of Object.entries(patch)) {
    if (!Object.hasOwn(DEFAULTS, name)) throw new AuthError(`Unknown setting "${name}".`, 400);
    if (typeof value !== "boolean") throw new AuthError(`"${name}" must be true or false.`, 400);
  }
  const next = await db().transaction(async (tx) => {
    const [row] = await tx.select({ value: serverSettings.remoteAccess }).from(serverSettings);
    const value: RemoteAccessSettings = { ...DEFAULTS, ...row?.value, ...patch };
    await tx
      .insert(serverSettings)
      .values({ id: 1, remoteAccess: value })
      .onConflictDoUpdate({ target: serverSettings.id, set: { remoteAccess: value, updatedAt: new Date() } });
    return value;
  });
  const before = current;
  current = next;
  // Not every connection is one of a listener here (`tailscale serve`).
  if (REMOTE_NETWORKS.some((network) => before.enabled && before[network] && !(next.enabled && next[network]))) {
    dropRemoteConnections();
  }
  await look();
}

// ---- Connections ------------------------------------------------------------

const connections = new Set<Socket>();

/** Remember a connection another device's request came on. */
export function trackRemoteConnection(socket: Socket): void {
  if (connections.has(socket)) return;
  connections.add(socket);
  socket.once("close", () => connections.delete(socket));
}

/**
 * End every connection of other devices, with the event streams on them. Those
 * that may still come connect again by themselves; nobody else gets another
 * word.
 */
export function dropRemoteConnections(): void {
  for (const socket of connections) socket.destroy();
  connections.clear();
}

// ---- Listeners --------------------------------------------------------------

type Listener = { network: RemoteNetwork; server: Server | null; error: string | null };

/** By address. */
const listeners = new Map<string, Listener>();
let making: { createServer: () => Server; port: () => number } | null = null;
let timer: NodeJS.Timeout | undefined;
let queue: Promise<void> = Promise.resolve();

/** Answer in the chosen networks from now on. `createServer` makes a server for other devices' requests. */
export async function startRemoteAccess(options: { createServer: () => Server; port: () => number }): Promise<void> {
  const [row] = await db().select({ value: serverSettings.remoteAccess }).from(serverSettings);
  current = { ...DEFAULTS, ...row?.value };
  making = options;
  timer = setInterval(() => void look(), LOOK_MS);
  timer.unref();
  await look();
}

/** Close the listeners. Requests get `graceMs` to finish. */
export async function stopRemoteAccess(graceMs = 0): Promise<void> {
  clearInterval(timer);
  making = null;
  await queue;
  const open = [...listeners.values()];
  listeners.clear();
  await Promise.all(open.map(({ server }) => close(server, graceMs)));
  dropRemoteConnections();
  current = { ...DEFAULTS };
}

/** The addresses now. */
export async function remoteAddresses(): Promise<RemoteAddress[]> {
  await look();
  const port = making?.port();
  return [...addresses()]
    .map(([address, network]) => {
      const listener = listeners.get(address);
      const url = `http://${address}:${port}`;
      return { network, url, open: Boolean(listener?.server), error: listener?.error ?? null };
    })
    .sort((a, b) => REMOTE_NETWORKS.indexOf(a.network) - REMOTE_NETWORKS.indexOf(b.network));
}

/** Open and close listeners until they match the settings and the networks. One at a time. */
function look(): Promise<void> {
  return (queue = queue.then(update).catch((err) => console.error("[remote-access] Looking for networks failed:", err)));
}

async function update(): Promise<void> {
  const wanted = new Map(
    making && current.enabled ? [...addresses()].filter(([, network]) => current[network]) : []
  );
  for (const [address, { server }] of listeners) {
    if (wanted.has(address)) continue;
    listeners.delete(address);
    await close(server);
    if (server) console.log(`[remote-access] No longer answering on ${address}.`);
  }
  for (const [address, network] of wanted) {
    const known = listeners.get(address);
    if (known?.server) continue;
    try {
      listeners.set(address, { network, server: await open(address), error: null });
      console.log(`[remote-access] Other devices can connect to ${address}.`);
    } catch (err) {
      const error =
        (err as NodeJS.ErrnoException).code === "EADDRINUSE"
          ? `Another program uses port ${making?.port()} there.`
          : (err as Error).message;
      // Tried again and again: said once.
      if (known?.error !== error) console.error(`[remote-access] Can't answer on ${address}: ${error}`);
      listeners.set(address, { network, server: null, error });
    }
  }
}

async function open(address: string): Promise<Server> {
  const server = making!.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(making!.port(), address, () => {
      server.off("error", reject);
      resolve();
    });
  });
  server.on("error", (err) => console.error(`[remote-access] ${address}:`, err));
  return server;
}

async function close(server: Server | null, graceMs = 0): Promise<void> {
  if (!server) return;
  const closed = new Promise<void>((resolve) => server.close(() => resolve()));
  server.closeIdleConnections();
  const force = setTimeout(() => server.closeAllConnections(), graceMs);
  await closed;
  clearTimeout(force);
}
