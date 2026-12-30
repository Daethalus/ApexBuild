// What a worker runs: one sandbox per claimed run. A provider package creates
// the sandbox (a process, a container or a micro-VM) and starts the runner
// inside it. Design: docs/runtimes.md.
import type { RepositoryCopy, SandboxIsolation, SessionDataAction, SessionDataItem } from "@apex/protocol/dispatch";
import type { GitAuth } from "@apex/protocol/git";
import type { SessionKind } from "@apex/protocol/sessions";

export type { SandboxIsolation };

export interface SandboxProvider {
  /** e.g. "local". Reported in claims and heartbeats. */
  readonly name: string;
  /**
   * How far its sandboxes are isolated. Reported in claims and heartbeats;
   * `none` makes the runner run the agent guarded.
   */
  readonly isolation: SandboxIsolation;
  /**
   * Create a sandbox that runs the runner, and start it. Resolves once it has
   * started; rejects if it couldn't be created. `signal` aborts the creation.
   * The worker destroys every sandbox it holds when it stops.
   */
  create(spec: SandboxSpec, signal: AbortSignal): Promise<Sandbox>;
  /** Present when runs can start from a workspace's own image. */
  readonly images?: ImageStore;
  /** Present when a session's files stay between its runs. */
  readonly sessionData?: SessionDataStore;
  /** Present when runs can borrow from copies of repositories. */
  readonly repositories?: RepositoryStore;
  /**
   * How busy each of the machine's GPUs is, 0 to 100, for a worker that can't
   * ask them itself. Undefined while it isn't known. Only from memory; the
   * first call begins to look. Present when sandboxes get the GPUs.
   */
  gpuPercents?(): number[] | undefined;
  /**
   * Free what it holds besides the sandboxes (helper containers, timers).
   * Images and session files stay. Called once, after the last sandbox is gone.
   */
  close?(): Promise<void>;
}

/** The workspace images on this worker. Ids are `WantedImage.id`. */
export interface ImageStore {
  /** What is ready. */
  list(): Promise<{ id: string; commit?: string; sizeBytes?: number }[]>;
  /**
   * Pull or build an image and keep it under its id, replacing one it has.
   * Rejects with a message for a person. Two at once are the caller's mistake.
   */
  prepare(request: ImageRequest, hooks: { log(text: string): void }, signal: AbortSignal): Promise<{ sizeBytes?: number }>;
  /** Delete the images whose id isn't in `keep`, except those a sandbox uses. */
  prune(keep: ReadonlySet<string>): Promise<void>;
}

export type ImageRequest = { id: string } & (
  | { kind: "registry"; image: string }
  /**
   * `directory` is a checkout the worker made for this build. Both paths were
   * checked to be inside it; `dockerfile` is relative to it. `fresh`: pull the
   * base image again, and take no step from the build cache.
   */
  | { kind: "dockerfile"; directory: string; dockerfile: string; context: string; commit: string; fresh?: boolean }
);

/** The files of sessions between their runs. A sandbox with `spec.session` works on them. */
export interface SessionDataStore {
  /** Cheap enough for every minute: sizes may be old or missing. Never rejects. */
  list(): Promise<SessionDataItem[]>;
  /** Carry out what it can; an item in use is skipped. Never rejects. */
  apply(actions: readonly SessionDataAction[]): Promise<void>;
  /** Free space where the files are, as it was seen last. Undefined while it isn't known. */
  freeBytes?(): number | undefined;
}

/**
 * The worker's copies of repositories. A sandbox gets those of
 * `spec.repositories` that are there, read-only, at
 * `$APEX_REPOSITORY_COPIES/<id>/repository.git`, and clones in it borrow from
 * them. They are broken without it, so nothing that was in a copy is ever
 * dropped from it.
 */
export interface RepositoryStore {
  /** Those that are complete. Rejects while that can't be told. */
  list(signal?: AbortSignal): Promise<RepositoryCopy[]>;
  /** Make the copy, or bring it up to date, while runs may be using it. */
  update(repository: RepositoryUpdate, signal: AbortSignal): Promise<void>;
  /** Not while a sandbox has it. */
  remove(id: string): Promise<void>;
}

export type RepositoryUpdate = {
  /** The repository's id, a uuid. */
  id: string;
  /** Normalized, without credentials. */
  url: string;
  /** To read it. Null: it is public. Never written down. */
  auth: GitAuth | null;
};

export type SandboxSpec = {
  runId: string;
  attempt: number;
  /** The worker id. */
  owner: string;
  /**
   * For the runner and the provider's own runner configuration. Never the
   * worker's environment: only `APEX_BACKEND_URL` and `APEX_RUN_ID` today.
   */
  env: Record<string, string>;
  /**
   * The run token. Never put it in `env`: the provider passes it on stdin
   * (with APEX_RUN_TOKEN_STDIN=1).
   */
  runToken: string;
  /** Kill the sandbox after this long, whatever it is doing. */
  timeoutMs: number;
  /** Whose files the sandbox works on. Absent for a model check: then nothing is kept. */
  session?: { id: string; kind: SessionKind };
  /** An image of `SandboxProvider.images`. Absent: the default image. */
  imageId?: string;
  /** The ids of repositories whose copies the run may read. */
  repositories?: readonly string[];
};

export interface Sandbox {
  /** The provider's id, e.g. a PID or a container id. */
  readonly id: string;
  readonly runId: string;
  readonly attempt: number;
  /** Settles once the sandbox has stopped. Never rejects, settles exactly once. */
  readonly exited: Promise<SandboxExitInfo>;
  /** Stop the sandbox if it is running, and delete it. Idempotent, also after it exited. */
  destroy(): Promise<void>;
  /**
   * The last of what the sandbox printed so far (its console, or the
   * runner's stdout and stderr), newest last, at most a few KB. The worker
   * reads it before it destroys a sandbox the backend gave up on, so the run
   * issue says what the sandbox was doing. Optional: a provider that keeps no
   * output leaves it out.
   */
  output?(): string;
}

export type SandboxExitInfo = {
  /** The runner exited with status 0. */
  ok: boolean;
  /** A short reason when not ok, e.g. the runner's last stderr line. */
  reason?: string;
  /** The runner's exit code, when the provider knows it. */
  exitCode?: number | null;
  /** The signal that ended it, e.g. "SIGKILL", when the provider knows it. */
  signal?: string | null;
  /** The last of what the sandbox printed, as `Sandbox.output()` gives it. */
  output?: string;
};

/** How much output a provider keeps for `Sandbox.output()` and `SandboxExitInfo.output`. */
export const SANDBOX_OUTPUT_TAIL_CHARS = 8_192;
