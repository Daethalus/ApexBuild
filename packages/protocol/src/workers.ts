// The workers page's API, and where the runtime catalog's model lists come
// from. No dependencies: safe to import from the browser, the backend and the
// runner.
//
//   GET    /api/workers       → WorkersResponse
//   POST   /api/workers       CreateWorkerRequest → 201 CreateWorkerResponse
//   DELETE /api/workers/:id   → RemoveWorkerResponse
//
// For server admins, in `server` mode only: `local` mode answers 404.
import type { RuntimeInfo } from "./agents.ts";

/** What an external worker's name may look like. It is the worker's id too. */
export const WORKER_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export type WorkerInfo = {
  /** Its name; `local` for the built-in one. */
  id: string;
  /** Runs in the server's process. It can't be removed. */
  builtIn: boolean;
  online: boolean;
  /** Runs at once, as it last reported. Null for one that never connected. */
  slots: number | null;
  /** Slots in use, as it last reported. 0 while it is offline. */
  active: number;
  /** ISO 8601. Null for one that never connected. */
  lastSeenAt: string | null;
};

export type WorkersResponse = {
  /** The built-in worker first, then by name. */
  workers: WorkerInfo[];
  /** Where workers reach this server, when `APEX_PUBLIC_URL` says so. */
  serverUrl: string | null;
};

export type CreateWorkerRequest = { name: string };

export type CreateWorkerResponse = {
  worker: WorkerInfo;
  /** The worker's token. Only in this response: the server keeps a hash. */
  token: string;
};

export type RemoveWorkerResponse = {
  /** Runs that had started and failed. */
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
