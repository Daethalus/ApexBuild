// How a worker runs agents: its settings, chosen in the app, and what its
// machine can do. No dependencies: safe to import from the browser, the server
// and the worker. Design: docs/runtimes.md.
//
// The settings live in the server's database. A worker gets them in the answer
// to its heartbeat and applies them without a restart; it needs no environment
// variable for any of them.

/**
 * - `container`: a container per run, made by Docker or Podman. Agents have
 *   every tool inside it. The default online.
 * - `local`: a process on the worker's own machine, guarded (architecture.md
 *   §10). For development, and for the desktop app without Docker.
 */
export type WorkerRuntime = "container" | "local";

/** `auto`: Docker when it answers, else Podman. */
export type WorkerEngine = "auto" | "docker" | "podman";

export type WorkerSettings = {
  /** Off: it takes no new runs. Those it has go on. */
  enabled: boolean;
  /** Runs at once, 1 to `MAX_WORKER_SLOTS`. */
  slots: number;
  /**
   * Who goes first, from `MIN_WORKER_PRIORITY` to `MAX_WORKER_PRIORITY`: a
   * worker takes only what no worker with a higher number is waiting for
   * (architecture.md §5.6). Only the server reads it.
   */
  priority: number;
  runtime: WorkerRuntime;
  /**
   * Runs aren't guarded: agents can do anything the user can on their computer
   * (architecture.md §10.1). `local` only, and only in the desktop app: the
   * server refuses it elsewhere.
   */
  fullAccess: boolean;
  /** Ignored with `local`. */
  engine: WorkerEngine;
  /** Each run in a BoxLite micro-VM of its own instead of a container. Needs `/dev/kvm`. `container` only. */
  sandbox: boolean;
  /** Runs get the machine's NVIDIA GPUs. `container` only, and not with `sandbox`: BoxLite has no GPU. */
  gpu: boolean;
  /** The image of workspaces that didn't choose one. Null: ApexBuild's own. */
  defaultImage: string | null;
  /** CPUs per run, fractions allowed. Null: no limit (a sandbox then gets `SANDBOX_DEFAULT_CPUS`). */
  cpus: number | null;
  /** Memory per run. Null: no limit (a sandbox then gets `SANDBOX_DEFAULT_MEMORY_MIB`). */
  memoryMib: number | null;
  /**
   * Keep a copy of each repository that sessions use, from which new clones
   * take what they need instead of downloading it (docs/runtimes.md §5).
   * Ignored with `local`.
   */
  repositoryCopies: boolean;
  sessionData: SessionDataSettings;
};

/**
 * How long the files of a session stay on the worker when its repositories may
 * have work that couldn't be pushed. All others are deleted once the session is
 * idle. Null: never, or no limit.
 */
export type SessionDataSettings = {
  /** Pack the files of a session that was idle this long into one compressed archive. */
  compactAfterHours: number | null;
  /** Delete the files of a session that was idle this long. */
  keepDays: number | null;
  /** The same for subagents' sessions, which are rarely continued. */
  subagentKeepDays: number | null;
  /** Over this, the longest idle are packed, then deleted. */
  maxGb: number | null;
};

export const MAX_WORKER_SLOTS = 32;
export const MIN_WORKER_PRIORITY = -100;
export const MAX_WORKER_PRIORITY = 100;
/** A VM's size is fixed when it starts, so "no limit" needs a number there. */
export const SANDBOX_DEFAULT_CPUS = 2;
export const SANDBOX_DEFAULT_MEMORY_MIB = 4096;

const DEFAULTS: WorkerSettings = {
  enabled: true,
  slots: 4,
  priority: 0,
  runtime: "container",
  fullAccess: false,
  engine: "auto",
  sandbox: false,
  gpu: false,
  defaultImage: null,
  cpus: null,
  memoryMib: null,
  repositoryCopies: false,
  sessionData: { compactAfterHours: 24, keepDays: 30, subagentKeepDays: 3, maxGb: null },
};

/** A worker nobody has set up. The desktop app starts with `local`: Docker is optional there. */
export function defaultWorkerSettings(mode: "local" | "server"): WorkerSettings {
  return {
    ...DEFAULTS,
    runtime: mode === "local" ? "local" : "container",
    sessionData: { ...DEFAULTS.sessionData },
  };
}

/** What `PATCH /api/workers/:id/settings` takes: only what changes. */
export type WorkerSettingsPatch = Partial<Omit<WorkerSettings, "sessionData">> & {
  sessionData?: Partial<SessionDataSettings>;
};

/** An image reference: `[registry/]name[:tag][@digest]`. Never starts with a dash, so it can't be an option. */
export const IMAGE_REFERENCE = /^[A-Za-z0-9][A-Za-z0-9._\-/:@]{0,254}$/;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const inRange = (value: unknown, min: number, max: number): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= min && value <= max;

/**
 * Apply a patch from outside. A string says, for a person, why it can't be
 * applied. Names the server doesn't know are refused, so a typo isn't lost.
 */
export function applyWorkerSettings(current: WorkerSettings, patch: unknown): WorkerSettings | string {
  if (!isObject(patch)) return "The settings must be an object.";
  const { sessionData, ...rest } = patch;
  if (sessionData !== undefined && !isObject(sessionData)) return "sessionData must be an object.";
  for (const name of Object.keys(rest)) if (!(name in DEFAULTS)) return `There is no setting "${name}".`;
  for (const name of Object.keys(sessionData ?? {})) {
    if (!(name in DEFAULTS.sessionData)) return `There is no setting "sessionData.${name}".`;
  }
  const next = {
    ...current,
    ...rest,
    sessionData: { ...current.sessionData, ...sessionData },
  } as WorkerSettings;
  for (const name of ["enabled", "fullAccess", "sandbox", "gpu", "repositoryCopies"] as const) {
    if (typeof next[name] !== "boolean") return `${name} must be true or false.`;
  }
  if (!Number.isInteger(next.slots) || !inRange(next.slots, 1, MAX_WORKER_SLOTS)) {
    return `Runs at once must be a whole number from 1 to ${MAX_WORKER_SLOTS}.`;
  }
  if (!Number.isInteger(next.priority) || !inRange(next.priority, MIN_WORKER_PRIORITY, MAX_WORKER_PRIORITY)) {
    return `Priority must be a whole number from ${MIN_WORKER_PRIORITY} to ${MAX_WORKER_PRIORITY}.`;
  }
  if (next.runtime !== "container" && next.runtime !== "local") return "runtime must be container or local.";
  if (next.engine !== "auto" && next.engine !== "docker" && next.engine !== "podman") {
    return "engine must be auto, docker or podman.";
  }
  if (next.defaultImage !== null) {
    const image = typeof next.defaultImage === "string" ? next.defaultImage.trim() : "";
    if (!IMAGE_REFERENCE.test(image)) return "The default image isn't a valid image name, like ubuntu:24.04.";
    next.defaultImage = image;
  }
  if (next.cpus !== null && !inRange(next.cpus, 0.25, 256)) return "CPUs per run must be from 0.25 to 256.";
  if (next.memoryMib !== null && (!Number.isInteger(next.memoryMib) || !inRange(next.memoryMib, 512, 4_194_304))) {
    return "Memory per run must be at least 0.5 GB.";
  }
  const { compactAfterHours, keepDays, subagentKeepDays, maxGb } = next.sessionData;
  if (compactAfterHours !== null && !inRange(compactAfterHours, 1, 24 * 365)) {
    return "Session files can be packed after 1 hour to a year.";
  }
  for (const days of [keepDays, subagentKeepDays]) {
    if (days !== null && !inRange(days, 1, 3650)) return "Session files can be kept from 1 to 3650 days.";
  }
  if (maxGb !== null && !inRange(maxGb, 1, 1_000_000)) return "The most session files may take must be at least 1 GB.";
  // Off with containers, so going back to `local` never brings it back unasked.
  if (next.runtime === "container" && next.fullAccess) {
    return "Full access is only for agents that run directly on the computer.";
  }
  // Both off with `local`, so the settings never promise what a run doesn't get.
  if (next.runtime === "local" && (next.sandbox || next.gpu)) {
    return "Sandboxes and GPUs need the container runtime.";
  }
  if (next.sandbox && next.gpu) return "A sandbox can't have a GPU. Turn one of them off.";
  return next;
}

/** Whether a worker's machine can do something, and for a person why not. */
export type Availability = {
  available: boolean;
  /**
   * Nobody could look yet, so `available: false` is no finding: it takes a
   * container of ApexBuild's image, which comes with the first use of containers.
   */
  unknown?: true;
  /** Why not, and what to do about it. */
  reason?: string;
  /** What was found, e.g. "29.1.3" or "NVIDIA GeForce RTX 3090". */
  detail?: string;
};

/** What a worker found on its machine. Checked at the start, when containers got ready, and every few minutes. */
export type WorkerCapabilities = {
  /** `process.platform` and `process.arch`. */
  platform: string;
  arch: string;
  docker: Availability;
  podman: Availability;
  /** BoxLite with `/dev/kvm`, through the engine the settings choose. */
  sandbox: Availability;
  gpu: Availability;
};

/** How far the worker is with applying its settings. Only a `ready` one claims runs. */
export type WorkerStatus = {
  /** The revision of the settings it describes. */
  revision: number;
  state: "preparing" | "ready" | "problem";
  /** While preparing, what it does. For a problem, what is wrong and what to do. Max 300 chars. */
  message?: string;
};

/**
 * How busy a worker's machine is, all of it: agents in containers run beside
 * the worker, so its own share would say nothing about them. What can't be
 * told is absent.
 */
export type WorkerLoad = {
  /** 0 to 100, of all cores together, since the last heartbeat. */
  cpuPercent?: number;
  memory?: { usedBytes: number; totalBytes: number };
  /** Of all its disks together, on average since the last heartbeat. Whole numbers. */
  disk?: { readBytesPerSecond: number; writtenBytesPerSecond: number };
  /** 0 to 100 for each NVIDIA GPU, on average over the last seconds. Never empty. */
  gpuPercents?: number[];
};
