// Names and labels of everything a worker makes, and the removal of what an
// earlier process of it left. Both labels have to match before anything is
// removed; names alone are only a way to find things.
import { createHash, randomBytes } from "node:crypto";

import { INSTALL_LABEL, INSTANCE_ID, INSTANCE_LABEL, ROLE_LABEL, WORKER_LABEL, type ContainerEngine, type EngineRole } from "@apex/provider/engine";

import { delay, errorText, inspect, isMissing } from "./engine.ts";

export const RUN_LABEL = "build.apex.run";
export const SESSION_LABEL = "build.apex.session";
export const SESSION_KIND_LABEL = "build.apex.session-kind";
export const COMMIT_LABEL = "build.apex.commit";

export type Log = (...args: unknown[]) => void;

export type Owner = { installId: string; workerId: string };

/** Short and the same every time: container, volume and image names start with it. */
export function prefixOf({ installId, workerId }: Owner): string {
  return `apex-${createHash("sha256").update(`${installId}\0${workerId}`).digest("hex").slice(0, 12)}`;
}

export const uniqueName = (owner: Owner, what: string): string =>
  `${prefixOf(owner)}-${what}-${randomBytes(4).toString("hex")}`;

const labelArgs = (labels: Record<string, string>): string[] =>
  Object.entries(labels).flatMap(([name, value]) => ["--label", `${name}=${value}`]);

/** For a volume or an image. */
export const ownerLabels = (owner: Owner, labels: Record<string, string> = {}): string[] =>
  labelArgs({ [INSTALL_LABEL]: owner.installId, [WORKER_LABEL]: owner.workerId, ...labels });

/** For a container: it also says which process made it. */
export const containerLabels = (owner: Owner, role: EngineRole, labels: Record<string, string> = {}): string[] =>
  ownerLabels(owner, { [ROLE_LABEL]: role, [INSTANCE_LABEL]: INSTANCE_ID, ...labels });

/** For a volume, which has no process: it outlives them. */
export const volumeLabels = (role: EngineRole, labels: Record<string, string> = {}): Record<string, string> => ({ [ROLE_LABEL]: role, ...labels });

export const ownerFilters = (owner: Owner): string[] => [
  "--filter",
  `label=${INSTALL_LABEL}=${owner.installId}`,
  "--filter",
  `label=${WORKER_LABEL}=${owner.workerId}`,
];

/** The filters aren't trusted with a removal: engines differ in how they combine two of them. */
export const isOwn = (owner: Owner, labels: Record<string, string> | null | undefined): boolean =>
  labels?.[INSTALL_LABEL] === owner.installId && labels[WORKER_LABEL] === owner.workerId;

export const lines = (text: string): string[] => text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);

type ContainerJson = { Id: string; Created?: string; Config?: { Labels?: Record<string, string> | null } };

/** This worker's containers, whichever process made them, of one role or all. */
export async function ownContainers(engine: ContainerEngine, owner: Owner, role?: EngineRole): Promise<{ id: string; labels: Record<string, string>; created: number }[]> {
  const { stdout } = await engine.run(["ps", "--all", "--no-trunc", ...ownerFilters(owner), "--format", "{{.ID}}"]);
  const found = [];
  for (const id of lines(stdout)) {
    // One that can't be looked at isn't known to be ours.
    const container = await inspect<ContainerJson>(engine, "container", id).catch(() => null);
    const labels = container?.Config?.Labels;
    if (!container || !labels || !isOwn(owner, labels) || (role && labels[ROLE_LABEL] !== role)) continue;
    found.push({ id, labels, created: Date.parse(container.Created ?? "") });
  }
  return found;
}

/**
 * Remove the containers an earlier process of this worker left, whichever
 * provider made them: runs, helpers, relays and BoxLite's. Those of this
 * process stay: another provider may use them.
 */
export async function removeLeftovers(engine: ContainerEngine, owner: Owner, log: Log, signal?: AbortSignal): Promise<void> {
  const processStart = Date.now() - process.uptime() * 1000;
  let removed = 0;
  for (const { id, labels, created } of await ownContainers(engine, owner)) {
    signal?.throwIfAborted();
    const instance = labels[INSTANCE_LABEL];
    if (instance === INSTANCE_ID) continue;
    // Made without the label: only what is older than this process.
    if (!instance && !(created < processStart)) continue;
    try {
      await removeContainer(engine, id);
      removed++;
    } catch (error) {
      // What it still uses can't be removed either, so nothing is damaged.
      log(`Couldn't remove the leftover container ${id.slice(0, 12)}: ${errorText(error)}`);
    }
  }
  if (removed) log(`Removed ${removed} container${removed === 1 ? "" : "s"} an earlier worker process left.`);
}

/** Kill and delete a container. One that doesn't exist counts as removed. */
export async function removeContainer(engine: ContainerEngine, name: string): Promise<void> {
  // Podman waits 10 s for a container to stop by itself, unless told not to.
  const now = engine.name === "podman" ? ["--time", "0"] : [];
  for (let attempt = 1; ; attempt++) {
    try {
      await engine.run(["rm", "--force", ...now, "--volumes", name], { timeoutMs: 30_000 });
      return;
    } catch (error) {
      if (isMissing(error)) return;
      if (attempt === 3) throw error;
      await delay(attempt * 500);
    }
  }
}

/**
 * The same, and when the engine doesn't manage it now, again until it does.
 * Resolves after the first tries; `onGone` is called once it is really gone.
 */
export async function removeForSure(
  engine: ContainerEngine,
  name: string,
  log: Log,
  onGone: () => void = () => {},
  retryMs = 30_000
): Promise<void> {
  try {
    await removeContainer(engine, name);
    onGone();
  } catch (error) {
    log(`Couldn't remove container ${name}, trying again: ${errorText(error)}`);
    setTimeout(() => void removeForSure(engine, name, () => {}, onGone, retryMs), retryMs).unref();
  }
}

export type VolumeJson = { Name: string; Labels?: Record<string, string> | null };

/** Make a volume with this worker's labels. One that is there already is fine when it is its own. */
export async function createVolume(engine: ContainerEngine, owner: Owner, name: string, labels: Record<string, string>): Promise<void> {
  try {
    await engine.run(["volume", "create", ...ownerLabels(owner, labels), name]);
  } catch (error) {
    if (!(await ownVolume(engine, owner, name))) throw error;
  }
}

/** Whether the volume exists. Throws when it is somebody else's. */
export async function ownVolume(engine: ContainerEngine, owner: Owner, name: string): Promise<boolean> {
  const volume = await inspect<VolumeJson>(engine, "volume", name);
  if (volume && !isOwn(owner, volume.Labels)) throw new Error(`The volume ${name} isn't this worker's.`);
  return volume !== null;
}

/** Delete one of this worker's volumes. A missing one counts as deleted; one in use isn't forced. */
export async function removeVolume(engine: ContainerEngine, owner: Owner, name: string, attempts = 4): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    if (!(await ownVolume(engine, owner, name))) return;
    try {
      await engine.run(["volume", "rm", name], { timeoutMs: 5 * 60_000 });
      return;
    } catch (error) {
      if (isMissing(error)) return;
      if (attempt >= attempts) throw error;
      // The engine lets go of a volume a moment after its container is gone.
      await delay(attempt * 300);
    }
  }
}

export async function listVolumes(engine: ContainerEngine, owner: Owner): Promise<string[]> {
  const { stdout } = await engine.run(["volume", "ls", ...ownerFilters(owner), "--format", "{{.Name}}"]);
  return lines(stdout).filter((name) => name.startsWith(`${prefixOf(owner)}-`));
}
