// Browser-side client for the signed-in member's agents in a workspace:
// `/api/workspaces/{slug}/agents`. Agents belong to members
// (docs/user-ownership.md); another member's can only be listed, read-only.
import { request } from "@/lib/api-client";
import { workspaceApi } from "@/lib/workspaces/links";
import type {
  AgentResponse,
  AgentsResponse,
  CreateAgentRequest,
  ModelDiscoveryRequest,
  ModelDiscoveryResponse,
  RuntimesResponse,
  UpdateAgentRequest,
} from "@apex/protocol/agents";

const agentUrl = (workspace: string, id: string) =>
  workspaceApi(workspace, `/agents/${encodeURIComponent(id)}`);

export const agentsApi = {
  /** Your agents, or with `owner` (a user id) another member's, read-only. */
  list: (workspace: string, owner?: string) =>
    request<AgentsResponse>(
      workspaceApi(workspace, owner ? `/agents?owner=${encodeURIComponent(owner)}` : "/agents")
    ).then((r) => r.agents),

  get: (workspace: string, id: string) =>
    request<AgentResponse>(agentUrl(workspace, id)).then((r) => r.agent),

  create: (workspace: string, body: CreateAgentRequest) =>
    request<AgentResponse>(workspaceApi(workspace, "/agents"), {
      method: "POST",
      body: JSON.stringify(body),
    }).then((r) => r.agent),

  update: (workspace: string, id: string, body: UpdateAgentRequest) =>
    request<AgentResponse>(agentUrl(workspace, id), {
      method: "PATCH",
      body: JSON.stringify(body),
    }).then((r) => r.agent),

  remove: (workspace: string, id: string) =>
    request<void>(agentUrl(workspace, id), { method: "DELETE" }),

  /** The server's runtimes (not workspace-scoped). */
  runtimes: () => request<RuntimesResponse>("/api/runtimes").then((r) => r.runtimes),

  /** Your latest model check: they run with your model secrets. */
  discovery: (workspace: string) =>
    request<ModelDiscoveryResponse>(workspaceApi(workspace, "/runtimes/discovery")).then(
      (r) => r.discovery
    ),

  /**
   * Ask for a model check. Without `force`, the backend queues one only when
   * the catalog needs it. Resolves to your latest check.
   */
  checkModels: (workspace: string, force = false) =>
    request<ModelDiscoveryResponse>(workspaceApi(workspace, "/runtimes/discovery"), {
      method: "POST",
      body: JSON.stringify({ force } satisfies ModelDiscoveryRequest),
    }).then((r) => r.discovery),
};
