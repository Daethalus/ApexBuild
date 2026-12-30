// Browser-side client for the image a workspace's agents start from:
// `/api/workspaces/:workspace/image`.
import { request, SAVE_TIMEOUT_MS } from "@/lib/api-client";
import type { ImageSource, RebuildSchedule, WorkspaceImage } from "@apex/protocol/workspace-image";

import { workspaceApi } from "./links";

const path = (workspace: string, rest = "") => workspaceApi(workspace, `/image${rest}`);

/**
 * A build's output as text. Programs write for a terminal: colors, and progress
 * that goes back to the start of its line. Of those only the last state is kept,
 * and no character that is invisible or turns the text around.
 */
export const readableLog = (log: string) =>
  log
    .replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b\n]*(?:\x07|\x1b\\)?|[ -/]*[0-~])/g, "")
    .split("\n")
    .map((line) => line.replace(/\r+$/, ""))
    .map((line) => line.slice(line.lastIndexOf("\r") + 1))
    .join("\n")
    .replace(/[\0-\x08\x0b-\x1f\x7f-\x9f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "");

export const workspaceImageApi = {
  get: (workspace: string) => request<WorkspaceImage>(path(workspace)),

  save: (workspace: string, source: ImageSource) =>
    request<WorkspaceImage>(path(workspace), {
      method: "PUT",
      body: JSON.stringify(source),
      signal: AbortSignal.timeout(SAVE_TIMEOUT_MS),
    }),

  /** Null: no scheduled rebuilds. */
  schedule: (workspace: string, schedule: RebuildSchedule | null) =>
    request<WorkspaceImage>(path(workspace, "/schedule"), {
      method: "PUT",
      body: JSON.stringify({ schedule }),
      signal: AbortSignal.timeout(SAVE_TIMEOUT_MS),
    }),

  rebuild: (workspace: string) =>
    request<WorkspaceImage>(path(workspace, "/rebuild"), { method: "POST" }),

  log: (workspace: string, worker: string) =>
    request<{ log: string }>(path(workspace, `/log?worker=${encodeURIComponent(worker)}`)),
};
