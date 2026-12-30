// What a worker is told about itself with every heartbeat's answer: its name,
// the installation it belongs to and its settings. Design: docs/runtimes.md §2.
import type { HeartbeatResponse } from "@apex/protocol/dispatch";
import { MAX_WORKER_SLOTS, type WorkerSettings } from "@apex/protocol/worker-settings";

export type WorkerConfig = {
  installId: string;
  /** This worker's name. */
  workerId: string;
  revision: number;
  settings: WorkerSettings;
};

/** A worker's name is also a folder and part of labels. */
const WORKER_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** The configuration in a heartbeat's answer; null when it says nothing new to a worker that has one. */
export function configFrom(response: HeartbeatResponse, current: WorkerConfig | null): WorkerConfig | null {
  const { installId, workerId } = response;
  if (!response.settings || !installId || !workerId) {
    if (current) return null;
    // Guessing could mean less isolation than was chosen.
    throw new Error("The server didn't say how this worker runs agents. Update the server.");
  }
  const { revision, value } = response.settings;
  if (!WORKER_ID.test(workerId)) throw new Error(`The server gave this worker a name it can't use: "${workerId}".`);
  // Not only a higher one: a server that got an older backup back counts on from
  // there, and what it says is what holds. Answers never overtake each other.
  const same = current?.installId === installId && current.workerId === workerId;
  if (same && revision === current.revision) return null;
  const slots = Math.min(MAX_WORKER_SLOTS, Math.max(1, Math.trunc(value.slots) || 1));
  return { installId, workerId, revision, settings: { ...value, slots } };
}

/**
 * What a provider depends on. Two configurations with the same key can share
 * one: the rest (`enabled`, `slots`, `priority`, `repositoryCopies`, `sessionData`) counts without a new one.
 */
export function providerKey({ installId, workerId, settings }: WorkerConfig): string {
  const { runtime, engine, sandbox, gpu, defaultImage, cpus, memoryMib } = settings;
  return JSON.stringify(
    runtime === "local"
      ? [installId, workerId, runtime]
      : [installId, workerId, runtime, engine, sandbox, gpu, defaultImage, cpus, memoryMib]
  );
}
