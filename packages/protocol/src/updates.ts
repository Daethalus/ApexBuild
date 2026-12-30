// Updates of ApexBuild itself (docs/architecture.md §5.10): which build a server
// and its workers are, and how they get the next one. No dependencies: safe to
// import from the browser, the server and the worker.
//
//   GET   /api/updates         → Updates
//   PATCH /api/updates         UpdateSettingsPatch → Updates
//   POST  /api/updates/check   → Updates: looks for a newer build now
//   POST  /api/updates/start   StartUpdateRequest → Updates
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
  /** ISO 8601. Which of two builds is newer. */
  builtAt: string;
};

/** The build in an environment that ApexBuild's image set (`Dockerfile`); null for one that wasn't published. */
export function buildFrom(env: Readonly<Record<string, string | undefined>>): Build | null {
  const id = env.APEX_BUILD?.trim() ?? "";
  const at = new Date(env.APEX_BUILT_AT?.trim() ?? "");
  return BUILD_ID.test(id) && !Number.isNaN(at.getTime()) ? { id, builtAt: at.toISOString() } : null;
}

export const isNewer = (build: Build, than: Build): boolean =>
  build.id !== than.id && Date.parse(build.builtAt) > Date.parse(than.builtAt);

/** What a worker says about its own build with each heartbeat. Absent for one that wasn't published. */
export type WorkerVersion = {
  build: string;
  /** It can replace its own container with one of another build. */
  updatable: boolean;
  /** Why it can't, for a person. Absent while it isn't known yet. */
  reason?: string;
};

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
  /** Look for a newer build each day at `minute`, and update to it. The workers follow. */
  automatic: boolean;
  /** Minutes after midnight, UTC. */
  minute: number;
  /**
   * A POST here makes what runs this server pull the newest image and start it
   * again, e.g. Coolify. Null: the server can't be updated from the app.
   */
  restartUrl: string | null;
};

export type UpdateSettingsPatch = Partial<UpdateSettings> & {
  /** The bearer token for `restartUrl`. Null forgets it. */
  restartToken?: string | null;
};

/** The server's last update. */
export type ServerUpdate = {
  build: string;
  /** The build it was before. */
  from: string;
  /** `copying`: the database, to go back. `restarting`: what runs the server was asked to. */
  state: "copying" | "restarting" | "done" | "failed";
  startedAt: string;
  finishedAt: string | null;
  error: string | null;
  /** The copy of the database from before, by its path on the server. */
  copy: string | null;
};

export type UpdateWorker = {
  id: string;
  online: boolean;
  /** Runs in progress. */
  active: number;
  /** Null for one that never said: it is older than updates, or wasn't published. */
  version: WorkerVersion | null;
  update: WorkerUpdate | null;
};

export type Updates = {
  /** Null when this server wasn't started from a published image: nothing can be compared. */
  current: Build | null;
  /** The newest published build, as of `checkedAt`. */
  newest: Build | null;
  checkedAt: string | null;
  /** Why the last look failed. */
  checkError: string | null;
  settings: UpdateSettings & {
    /** The end of the stored token; null without one. */
    restartTokenHint: string | null;
  };
  /** This server's id in Coolify, when that runs it: a part of `restartUrl`. */
  coolifyResource: string | null;
  server: ServerUpdate | null;
  /** The external ones. The built-in worker is a part of the server. */
  workers: UpdateWorker[];
  /** Workers with another build are told to take this server's. */
  workersFollow: boolean;
};

export type StartUpdateRequest = { what: "server" | "workers" };

export const DAY_MINUTES = 24 * 60;
