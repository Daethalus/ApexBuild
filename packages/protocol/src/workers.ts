// The workers page's API, and where the runtime catalog's model lists come
// from. No dependencies: safe to import from the browser, the backend and the
// runner.
//
//   GET    /api/workers       → WorkersResponse
//   POST   /api/workers       CreateWorkerRequest → 201 CreateWorkerResponse
//   POST   /api/workers/:id/organization   SetWorkerOrganizationRequest → WorkerInfo
//   PATCH  /api/workers/:id/settings       WorkerSettingsPatch → WorkerInfo
//   DELETE /api/workers/:id   → RemoveWorkerResponse
//
// For server admins. `local` mode has the built-in worker alone: there only GET
// and PATCH work, the rest answers 404.
import type { RuntimeInfo } from "./agents.ts";
import type { KnownVersion, WorkerUpdate } from "./updates.ts";
import type { WorkerCapabilities, WorkerLoad, WorkerSettings, WorkerStatus } from "./worker-settings.ts";

/** What an external worker's name may look like. It is the worker's id too. */
export const WORKER_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** An organization as workers and their page name it. */
export type WorkerOrganization = { id: string; name: string };

export type WorkerInfo = {
  /** Its name; `local` for the built-in one. */
  id: string;
  /** The organization whose work alone it takes. Null for a public worker; the built-in one always is. */
  organization: WorkerOrganization | null;
  /** Runs in the server's process. It can't be removed. */
  builtIn: boolean;
  online: boolean;
  /** Runs at once, as it last reported. Null for one that never connected. */
  slots: number | null;
  /** Slots in use, as it last reported. 0 while it is offline. */
  active: number;
  /** ISO 8601. Null for one that never connected. */
  lastSeenAt: string | null;
  settings: WorkerSettings;
  /** Which settings these are. The worker follows them once `status.revision` is as high. */
  revision: number;
  /** As it last reported. Null for one that never connected. */
  capabilities: WorkerCapabilities | null;
  status: WorkerStatus | null;
  /** Null while it is offline, and until it said. */
  load: WorkerLoad | null;
  /**
   * The session files it keeps, also those on an engine it no longer uses. Null
   * when it keeps none. Absent while a worker that connected hasn't said, e.g.
   * because an engine it may have files on doesn't answer.
   */
  sessionData?: {
    sessions: number;
    bytes: number;
    /** The copies of repositories (`WorkerSettings.repositoryCopies`). Absent when there is none. */
    copies?: { count: number; bytes: number };
  } | null;
  /** Its own build. Null for one that never said. */
  version: KnownVersion | null;
  /** While it takes the server's build, and after that failed. */
  update: WorkerUpdate | null;
};

export type WorkersResponse = {
  /** The built-in worker first, then by name. */
  workers: WorkerInfo[];
  /** Every organization of the server, by name: what a worker can be given to. Empty in `local` mode. */
  organizations: WorkerOrganization[];
  /** Where workers reach this server, when `APEX_PUBLIC_URL` says so. */
  serverUrl: string | null;
};

/** A worker that is there for a workspace: what its admin chooses from. */
export type WorkspaceWorker = Pick<WorkerInfo, "id" | "builtIn" | "online"> & {
  /** Off: a server admin lets it take no runs. */
  enabled: boolean;
};

export type WorkspaceWorkersResponse = { workers: WorkspaceWorker[] };

export type CreateWorkerRequest = {
  name: string;
  /** The organization it works for. Left out or null: a public worker. */
  organizationId?: string | null;
};

/** Null makes the worker public. */
export type SetWorkerOrganizationRequest = { organizationId: string | null };

export type CreateWorkerResponse = {
  worker: WorkerInfo;
  /** The worker's token. Only in this response: the server keeps a hash. */
  token: string;
};

export type RemoveWorkerResponse = {
  /** Runs that failed: they had started, or were a subagent's that was to run only there. */
  failed: number;
  /** Runs that had not started and went back in the queue. */
  requeued: number;
};

/** A runtime of the catalog, with where its model list comes from. */
export type RuntimeAvailability = RuntimeInfo & {
  /**
   * - `workers`: reported by a run or a model check in the last few minutes.
   * - `last-report`: no recent report; the last one a runner sent. Runners
   *   report only while they run, so an idle worker leaves this in place.
   * - `built-in`: no runner has reported this runtime; the backend's built-in list.
   */
  source: "workers" | "last-report" | "built-in";
  /** ISO 8601. Newest report for this runtime, unless `source` is `built-in`. */
  reportedAt?: string;
};
