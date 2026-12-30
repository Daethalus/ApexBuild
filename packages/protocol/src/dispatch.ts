// Contract between the backend and workers: the long-lived processes that
// claim queued runs and start a sandbox for each. Workers only connect out.
//
//   POST /api/worker/claim                            ClaimRequest → ClaimResponse (long-poll)
//   POST /api/worker/heartbeat                        Heartbeat → HeartbeatResponse
//   POST /api/worker/sandboxes/:runId/exited          SandboxExit → 204
//   POST /api/worker/sandboxes/:runId/issues          SandboxIssueReport → 204
//   POST /api/worker/sandboxes/:runId/repositories/:id/git
//                                                     WorkerIdentity → GitAccessResponse: to read a repository of
//                                                     `ClaimedRun.repositories` for the worker's copy of it
//   POST /api/worker/images/:id/git                   WorkerIdentity → GitAccessResponse: to read its repository;
//                                                     `ok: false` has the build's error, for its admins
//   POST /api/worker/images/:id/log                   ImageLogChunk → 204
//
// Every request carries `Authorization: Bearer <worker token>`. The token names
// the worker: the server generates one for its built-in worker each time it
// starts, and a server admin creates one for each external worker.
import type { SessionKind } from "./sessions.ts";
import type { WorkerUpdateReport, WorkerVersion } from "./updates.ts";
import type { WorkerCapabilities, WorkerLoad, WorkerSettings, WorkerStatus } from "./worker-settings.ts";
import type { ImageSource, ImageState } from "./workspace-image.ts";

/**
 * How far a provider's sandboxes are separated from the machine they run on
 * and from each other, weakest first.
 *
 * - `none`: a process on the worker's machine, running as the worker's OS
 *   user. It can see that machine's files, processes and network.
 * - `container`: its own filesystem, process and network namespaces, sharing
 *   a kernel with other tenants.
 * - `vm`: its own kernel: a microVM or a VM per sandbox.
 *
 * A provider declares the weakest level it can guarantee.
 */
export type SandboxIsolation = "none" | "container" | "vm";

/** Every isolation level, weakest first. */
export const SANDBOX_ISOLATIONS: readonly SandboxIsolation[] = ["none", "container", "vm"];

export function isSandboxIsolation(value: unknown): value is SandboxIsolation {
  return (SANDBOX_ISOLATIONS as readonly unknown[]).includes(value);
}

/** Sent with every request. */
export type WorkerIdentity = {
  /** Random per process: a second process with the same token takes over. */
  instanceId: string;
};

export type ClaimRequest = WorkerIdentity & {
  /** Free slots, 1–32. The backend returns at most this many runs. */
  slots: number;
  /** `SandboxProvider.name`, e.g. "local". */
  provider: string;
  /** `SandboxProvider.isolation`, recorded on the runs this claim takes. */
  isolation: SandboxIsolation;
  /** `SessionDataItem.engine` of the files its runs work in, recorded too. Absent without an engine. */
  engine?: string;
};

export type ClaimResponse = {
  /** Empty when nothing was queued before the long-poll timed out. */
  runs: ClaimedRun[];
};

export type ClaimedRun = {
  runId: string;
  /** Which claim of the run this is. Echoed in heartbeats and exits. */
  attempt: number;
  /** The run token for the runner. Sent only here, once per attempt. */
  token: string;
  /** Hard wall-clock limit for the sandbox. The provider enforces it. */
  timeoutMs: number;
  /** The run's session, whose files the worker keeps between its runs. Absent for a model check. */
  session?: { id: string; kind: SessionKind };
  /** `WantedImage.id` of the workspace's image, which this worker reported ready. Absent: the default image. */
  imageId?: string;
  /**
   * Repositories the run's person can read, whose copies on this worker the run
   * gets, read-only, as far as they are there (docs/runtimes.md §5). No others:
   * a copy holds all of a repository.
   */
  repositories?: ClaimedRepository[];
};

export type ClaimedRepository = {
  /** A uuid. */
  id: string;
  /** Make the copy, or bring it up to date, beside the run. Absent: only use one that is there. */
  update?: true;
};

export type Heartbeat = WorkerIdentity & {
  provider: string;
  /** The provider's `isolation`. */
  isolation: SandboxIsolation;
  slots: number;
  /** Every run the worker holds, including sandboxes still being created. */
  sandboxes: SandboxReport[];
  capabilities?: WorkerCapabilities;
  status?: WorkerStatus;
  load?: WorkerLoad;
  /** Every workspace image it has or works on. Absent with a runtime that has no images. */
  images?: ImageReport[];
  /** The session files it keeps. At most once a minute, and after a change. */
  sessionData?: SessionDataReport;
  /** Its own build. Absent for one that wasn't published. */
  version?: WorkerVersion;
  /** Only while it works on `HeartbeatResponse.update`, and after that failed. */
  update?: WorkerUpdateReport;
};

export type SandboxReport = {
  runId: string;
  attempt: number;
  /** The provider's id. Absent while `creating`. */
  sandboxId?: string;
  state: "creating" | "running";
};

export type HeartbeatResponse = {
  /** Destroy these now: their run has ended, or the attempt is no longer current. */
  destroy: { runId: string; attempt: number }[];
  /**
   * Random, made with the database. A worker labels everything it creates with
   * it and its own id, and never touches what carries another one.
   */
  installId?: string;
  /** This worker's name, for the labels. */
  workerId?: string;
  /** `revision` grows with every change. */
  settings?: { revision: number; value: WorkerSettings };
  /** The workspace images to have ready. The worker deletes its others. */
  images?: WantedImage[];
  /** Only in answer to a heartbeat with `sessionData`. */
  sessionData?: SessionDataAction[];
  /**
   * Ids of copies to delete: nobody needs them, and no session's files borrow
   * from them. Only in answer to a heartbeat with `sessionData.copies`. The
   * worker skips one that a run got since it made the report.
   */
  deleteCopies?: string[];
  /**
   * The published build this worker should become (docs/architecture.md §5.10).
   * In every answer until it did. Gone before that: it goes on as it is.
   */
  update?: { build: string };
};

/** A workspace's image for the worker to pull or build, and then to keep. */
export type WantedImage = {
  /** `^img_[a-z0-9]{20}$`: this version of the workspace's image. */
  id: string;
  source: Exclude<ImageSource, { kind: "default" }>;
  /**
   * An earlier version that runs use until the current one is ready: keep it
   * if it is there, don't make it.
   */
  previous?: true;
  /**
   * Make it from scratch: the newest base image, and no step from the build
   * cache. Later builds of the same version, for new commits, use the cache.
   */
  fresh?: true;
};

export type ImageReport = {
  id: string;
  /**
   * `ready` as long as runs can start from it, also while it is built again for
   * a new commit and when that failed. Send `status` too: without one, no run
   * that needs an image is claimed.
   */
  state: ImageState;
  error?: string;
  commit?: string;
  sizeBytes?: number;
};

/** Body of `POST /api/worker/images/:id/log`. `seq` 1 starts a new log; a number seen before is dropped. */
export type ImageLogChunk = WorkerIdentity & { seq: number; text: string };

export type SessionDataReport = {
  items: SessionDataItem[];
  /** Free space where the files are, when the worker can tell. */
  freeBytes?: number;
  /** The copies of repositories it has, for the kind of sandbox and the engine in use. */
  copies?: RepositoryCopy[];
};

/** A worker's copy of a repository, from which clones borrow. */
export type RepositoryCopy = {
  /** The repository's id. */
  id: string;
  /** On the disk. Absent while it wasn't measured. */
  bytes?: number;
};

/**
 * One copy of a session's files. A session that ran in several places has one in
 * each, and what is true of one (all of it was pushed) needn't be of another.
 * So `engine` and `isolation` name the copy, here, in actions and in claims.
 */
export type SessionDataItem = {
  sessionId: string;
  /** Which engine has it, `^[a-z0-9-]{1,32}$`, e.g. "docker" or "podman-rootless". */
  engine?: string;
  /** The kind of sandbox that works in it. Absent: the heartbeat's. */
  isolation?: SandboxIsolation;
  /** `compacted`: packed into an archive, which its next run unpacks. */
  state: "ready" | "compacted";
  /** On the disk. Absent while it wasn't measured. */
  bytes?: number;
  /** A run or the worker itself holds it now. */
  busy?: true;
};

/**
 * The server decides, the worker carries out. It skips one whose session has a
 * run by now, had one since the report, or that it is busy with: the next report
 * brings it again. It is about the copy it names, never about another.
 */
export type SessionDataAction = Pick<SessionDataItem, "sessionId" | "engine" | "isolation"> & {
  action: "compact" | "delete";
};

/** Most `SessionDataReport.items`, the largest first. */
export const MAX_SESSION_DATA_ITEMS = 5_000;

/** Most `ClaimedRun.repositories`. */
export const MAX_CLAIMED_REPOSITORIES = 50;

/**
 * The `reason` of a sandbox its worker ended because the worker itself was
 * told to stop. The backend words it for people; it isn't a crash.
 */
export const WORKER_SHUT_DOWN = "The worker shut down.";

export type SandboxExit = WorkerIdentity & {
  attempt: number;
  /**
   * - `create`: the provider couldn't create the sandbox. The run is requeued
   *   if it has attempts left.
   * - `run`: the sandbox started and has stopped. The run is closed unless it
   *   has already ended.
   */
  stage: "create" | "run";
  /** User-facing reason, e.g. the runner's last stderr line. Max 300 chars. */
  reason?: string;
  /**
   * What the provider knows beyond the reason, kept as a run issue.
   */
  exitCode?: number | null;
  signal?: string | null;
  /** The last of the sandbox's console or output, at most `MAX_RUN_ISSUE_OUTPUT_CHARS`. */
  output?: string;
  /** How long the sandbox ran, in ms. */
  ranMs?: number;
};

/**
 * Body of `POST /api/worker/sandboxes/:runId/issues`: something the worker
 * noticed about one of its sandboxes that `exited` doesn't carry, e.g. the
 * console of a sandbox the backend gave up on, captured before the worker
 * destroyed it. Kept as a run issue; never changes the run.
 */
export type SandboxIssueReport = WorkerIdentity & {
  attempt: number;
  kind: string;
  message: string;
  details?: Record<string, unknown>;
};
