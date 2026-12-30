// The image a workspace's runs start from. No dependencies: safe to import
// from the browser, the server and the worker. Design: docs/runtimes.md §4.
//
//   GET  /api/workspaces/:workspace/image            → WorkspaceImage (members)
//   PUT  /api/workspaces/:workspace/image            ImageSource → WorkspaceImage (admins)
//   POST /api/workspaces/:workspace/image/rebuild    → WorkspaceImage (admins)
//   PUT  /api/workspaces/:workspace/image/schedule   { schedule: RebuildSchedule | null } → WorkspaceImage (admins)
//   GET  /api/workspaces/:workspace/image/log?worker=<id>  → { log } (members)

export type ImageSource =
  /** The worker's default image (`WorkerSettings.defaultImage`). */
  | { kind: "default" }
  /** An image to pull, e.g. "node:24" or "ghcr.io/acme/agents:3". */
  | { kind: "registry"; image: string }
  /** A Dockerfile in one of the workspace's repositories, built by each worker. */
  | {
      kind: "dockerfile";
      /** The repository's name in the workspace. */
      repository: string;
      /** Relative to the repository's root. */
      dockerfile: string;
      /** The build context, relative to the repository's root. "." for all of it. */
      context: string;
      /** Null: the default branch. */
      branch: string | null;
    };

/**
 * When a new version of the image is made by itself, from scratch: at a time of
 * day, on some days of the week.
 */
export type RebuildSchedule = {
  /** "HH:MM", from "00:00" to "23:59". */
  time: string;
  /** Days of the week, 0 for Sunday to 6 for Saturday: at least one, each once, in order. */
  days: number[];
  /** Whose clocks count, e.g. "Europe/Berlin". */
  timeZone: string;
};

/**
 * `queued` → `preparing` (pulling or building) → `ready` or `failed`. A failed
 * one is tried again by Rebuild, by saving, or by a new commit.
 */
export type ImageState = "queued" | "preparing" | "ready" | "failed";

/** Where one worker is with the workspace's image. */
export type WorkerImage = {
  workerId: string;
  state: ImageState;
  /** For a failure. Max 300 chars. */
  error: string | null;
  /** The commit a Dockerfile was built from. */
  commit: string | null;
  sizeBytes: number | null;
  /** ISO 8601. */
  updatedAt: string;
};

export type WorkspaceImage = {
  source: ImageSource;
  /** Names this version of the image; null for the default. New with every save and rebuild. */
  id: string | null;
  /** ISO 8601. Null while the workspace never chose one. */
  updatedAt: string | null;
  /** Null: only a save, Rebuild or a new commit makes it again. Kept, without effect, while the image is the default. */
  schedule: RebuildSchedule | null;
  /** ISO 8601. When the schedule makes the next version; null while nothing is planned. */
  nextRebuildAt: string | null;
  /** The online workers that take this workspace's runs. Empty for the default image. */
  workers: WorkerImage[];
};

/** Most of a build's log that is kept: its end. */
export const MAX_IMAGE_LOG_CHARS = 256 * 1024;
