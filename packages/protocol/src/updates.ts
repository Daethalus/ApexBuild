// Updates of ApexBuild itself (docs/architecture.md §5.10): which build a server
// and its workers are, and how they get the next one. No dependencies: safe to
// import from the browser, the server and the worker.
//
//   GET   /api/updates         → Updates
//   PATCH /api/updates         Partial<UpdateSettings> → Updates
//   POST  /api/updates/start   → Updates: the workers take the server's build now
//
// For server admins, and not in `local` mode: the desktop app has installers.

/** Where the published builds are. */
export const RELEASED_IMAGE = "ghcr.io/daethalus/apexbuild";

/**
 * A published build's name, which is also its image's tag. A worker takes nothing
 * else for an update, so a server that was broken into can't make it run just any
 * image: the worker has its machine's container engine.
 */
export const BUILD_ID = /^sha-[0-9a-f]{12}$/;

/** What a worker logs once the server answered it. Whoever replaces its container waits for this line. */
export const WORKER_CONNECTED = "Connected.";

export type Build = {
  /** `BUILD_ID`. */
  id: string;
  /** ISO 8601. */
  builtAt: string;
};

/** The build in an environment that ApexBuild's image set (`Dockerfile`); null for one that wasn't published. */
export function buildFrom(env: Readonly<Record<string, string | undefined>>): Build | null {
  const id = env.APEX_BUILD?.trim() ?? "";
  const at = new Date(env.APEX_BUILT_AT?.trim() ?? "");
  return BUILD_ID.test(id) && !Number.isNaN(at.getTime()) ? { id, builtAt: at.toISOString() } : null;
}

/** What a worker says about its own build with each heartbeat. Absent for one that wasn't published. */
export type WorkerVersion = {
  build: string;
  /** It can replace its own container with one of another build. */
  updatable: boolean;
  /** Why it can't, for a person. Absent while it isn't known yet. */
  reason?: string;
};

/** The same, and since when the server is another build. ISO 8601. */
export type KnownVersion = WorkerVersion & { behindSince?: string };

/**
 * How far a worker is with the build the server wants it to have.
 *
 * - `downloading`: it still takes runs.
 * - `waiting`: it takes no new runs, until those it has are over.
 * - `replacing`: a helper container puts the new one in its place.
 * - `failed`: it goes on with the build it has.
 */
export type WorkerUpdateReport = {
  build: string;
  state: "downloading" | "waiting" | "replacing" | "failed";
  /** For `failed`: why, for a person. Max 300 chars. */
  message?: string;
};

export type WorkerUpdate = WorkerUpdateReport & {
  /** ISO 8601. Since when it is in this state. */
  since: string;
};

export type UpdateSettings = {
  /**
   * Minutes after midnight, UTC. A worker without runs takes the server's build at
   * once. A busy one goes on as always, and stops taking runs for it from this time on.
   */
  minute: number;
};

export type UpdateWorker = {
  id: string;
  online: boolean;
  /** Runs in progress. */
  active: number;
  /** Null for one that never said: it is older than updates, or wasn't published. */
  version: KnownVersion | null;
  update: WorkerUpdate | null;
};

export type Updates = {
  /** Null when this server wasn't started from a published image: then no worker can follow it. */
  current: Build | null;
  settings: UpdateSettings;
  /** The external ones. The built-in worker is a part of the server. */
  workers: UpdateWorker[];
};

export const DAY_MINUTES = 24 * 60;
