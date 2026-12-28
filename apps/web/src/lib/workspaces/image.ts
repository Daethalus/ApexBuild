// Browser-side client for the image a workspace's agents start from:
// `/api/workspaces/:workspace/image`.
import { request } from "@/lib/api-client";
import type { ImageSource, WorkspaceImage } from "@apex/protocol/workspace-image";

import { workspaceApi } from "./links";

const path = (workspace: string, rest = "") => workspaceApi(workspace, `/image${rest}`);

export const workspaceImageApi = {
  get: (workspace: string) => request<WorkspaceImage>(path(workspace)),

  save: (workspace: string, source: ImageSource) =>
    request<WorkspaceImage>(path(workspace), { method: "PUT", body: JSON.stringify(source) }),

  rebuild: (workspace: string) =>
    request<WorkspaceImage>(path(workspace, "/rebuild"), { method: "POST" }),

  log: (workspace: string, worker: string) =>
    request<{ log: string }>(path(workspace, `/log?worker=${encodeURIComponent(worker)}`)),
};
