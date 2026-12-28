// What a worker is told about itself with every heartbeat's answer: its name,
// the installation it belongs to and its settings. Design: docs/runtimes.md §2.
import type { HeartbeatResponse } from "@apex/protocol/dispatch";
import { defaultWorkerSettings, MAX_WORKER_SLOTS, type WorkerSettings } from "@apex/protocol/worker-settings";

export type WorkerConfig = {
  installId: string;
  /** This worker's name. */
  workerId: string;
  revision: number;
  settings: WorkerSettings;
};

/** A worker's name is also a folder and part of labels. */
const WORKER_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

// REMOVE AFTER THE MERGE with the server that sends `settings`: until then a
// worker that gets none runs agents as processes, four at once, as it used to.
const WITHOUT_SETTINGS: WorkerConfig = {
  installId: "unknown",
  workerId: "worker",
  // Below every real one, so the first settings a server sends count.
  revision: -1,
  settings: { ...defaultWorkerSettings("local"), slots: 4 },
};

/** The configuration in a heartbeat's answer; null when it says nothing new to a worker that has one. */
export function configFrom(response: HeartbeatResponse, current: WorkerConfig | null): WorkerConfig | null {
  if (!response.settings) return current ? null : WITHOUT_SETTINGS;
  const { revision, value } = response.settings;
  const installId = response.installId ?? current?.installId ?? WITHOUT_SETTINGS.installId;
  const workerId = response.workerId ?? current?.workerId ?? WITHOUT_SETTINGS.workerId;
  if (!WORKER_ID.test(workerId)) throw new Error(`The server gave this worker a name it can't use: "${workerId}".`);
  // An answer that was overtaken by a later one. Another installation or name
  // starts to count anew.
  const same = current?.installId === installId && current.workerId === workerId;
  if (same && revision <= current.revision) return null;
  const slots = Math.min(MAX_WORKER_SLOTS, Math.max(1, Math.trunc(value.slots) || 1));
  return { installId, workerId, revision, settings: { ...value, slots } };
}

/**
 * What a provider depends on. Two configurations with the same key can share
 * one: the rest (`enabled`, `slots`, `sessionData`) counts without a new one.
 */
export function providerKey({ installId, workerId, settings }: WorkerConfig): string {
  const { runtime, engine, sandbox, gpu, defaultImage, cpus, memoryMib } = settings;
  return JSON.stringify(
    runtime === "local"
      ? [installId, workerId, runtime]
      : [installId, workerId, runtime, engine, sandbox, gpu, defaultImage, cpus, memoryMib]
  );
}
