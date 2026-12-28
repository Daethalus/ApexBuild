// The image a workspace's runs start from. No dependencies: safe to import
// from the browser, the server and the worker. Design: docs/runtimes.md §4.
//
//   GET  /api/workspaces/:workspace/image            → WorkspaceImage (members)
//   PUT  /api/workspaces/:workspace/image            ImageSource → WorkspaceImage (admins)
//   POST /api/workspaces/:workspace/image/rebuild    → WorkspaceImage (admins)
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
  /** The online workers that take this workspace's runs. Empty for the default image. */
  workers: WorkerImage[];
};

/** Most of a build's log that is kept: its end. */
export const MAX_IMAGE_LOG_CHARS = 256 * 1024;
