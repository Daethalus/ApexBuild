// Browser-side client for the workspace's workflows and their runs.
import { request } from "@/lib/api-client";
import { workspaceApi } from "@/lib/workspaces/links";
import type {
  CreateWorkflowRequest,
  UpdateWorkflowRequest,
  WorkflowResponse,
  WorkflowsResponse,
  WorkflowRunResponse,
  WorkflowRunStartResponse,
  WorkflowRunsResponse,
  WorkflowWebhookSecretResponse,
} from "@apex/protocol/workflows";

const workflowUrl = (workspace: string, id: string) =>
  workspaceApi(workspace, `/workflows/${encodeURIComponent(id)}`);
const runsUrl = (workspace: string, id: string) => `${workflowUrl(workspace, id)}/runs`;
const runUrl = (workspace: string, id: string, runId: string) =>
  `${runsUrl(workspace, id)}/${encodeURIComponent(runId)}`;

export const workflowsApi = {
  list: (workspace: string) =>
    request<WorkflowsResponse>(workspaceApi(workspace, "/workflows")).then((r) => r.workflows),

  get: (workspace: string, id: string) =>
    request<WorkflowResponse>(workflowUrl(workspace, id)).then((r) => r.workflow),

  create: (workspace: string, body: CreateWorkflowRequest) =>
    request<WorkflowResponse>(workspaceApi(workspace, "/workflows"), {
      method: "POST",
      body: JSON.stringify(body),
    }).then((r) => r.workflow),

  update: (workspace: string, id: string, body: UpdateWorkflowRequest) =>
    request<WorkflowResponse>(workflowUrl(workspace, id), {
      method: "PATCH",
      body: JSON.stringify(body),
    }).then((r) => r.workflow),

  remove: (workspace: string, id: string) =>
    request<void>(workflowUrl(workspace, id), { method: "DELETE" }),

  /**
   * Create or replace the workflow's webhook secret. The secret in the answer
   * is the only copy that will ever leave the server; it is not stored.
   */
  rotateWebhook: (workspace: string, id: string) =>
    request<WorkflowWebhookSecretResponse>(`${workflowUrl(workspace, id)}/webhook`, {
      method: "POST",
    }).then((r) => r.webhook),

  /** Remove the webhook secret, so the old link stops working. */
  revokeWebhook: (workspace: string, id: string) =>
    request<void>(`${workflowUrl(workspace, id)}/webhook`, { method: "DELETE" }),

  /** Start a run; the caller navigates to its run screen. */
  startRun: (workspace: string, id: string) =>
    request<WorkflowRunStartResponse>(runsUrl(workspace, id), { method: "POST" }).then(
      (r) => r.run
    ),

  listRuns: (workspace: string, id: string) =>
    request<WorkflowRunsResponse>(runsUrl(workspace, id)).then((r) => r.runs),

  /**
   * A run with its nodes and logs. With `afterLog`, the response carries only
   * the log lines newer than that id, so polls can append them.
   */
  getRun: (workspace: string, id: string, runId: string, afterLog?: number | null) =>
    request<WorkflowRunResponse>(
      `${runUrl(workspace, id, runId)}${afterLog != null ? `?afterLog=${afterLog}` : ""}`
    ).then((r) => r.run),

  cancelRun: (workspace: string, id: string, runId: string) =>
    request<WorkflowRunStartResponse>(`${runUrl(workspace, id, runId)}/cancel`, {
      method: "POST",
    }).then((r) => r.run),
};
