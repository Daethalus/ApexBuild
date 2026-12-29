// Browser-side client for the server's workers: `/api/workers`.
import type {
  CreateWorkerRequest,
  CreateWorkerResponse,
  RemoveWorkerResponse,
  SetWorkerOrganizationRequest,
  WorkerInfo,
  WorkersResponse,
} from "@apex/protocol/workers";
import type { WorkerSettingsPatch } from "@apex/protocol/worker-settings";

import { request, SAVE_TIMEOUT_MS } from "@/lib/api-client";

export const workersApi = {
  list: () => request<WorkersResponse>("/api/workers"),

  /** The answer has the worker's token, which can't be read again. Without an
   * organization the worker is public. */
  add: (name: string, organizationId: string | null) =>
    request<CreateWorkerResponse>("/api/workers", {
      method: "POST",
      body: JSON.stringify({ name, organizationId } satisfies CreateWorkerRequest),
    }),

  /** Give a worker to an organization, whose work alone it then takes; null
   * makes it public. */
  setOrganization: (id: string, organizationId: string | null) =>
    request<WorkerInfo>(`/api/workers/${encodeURIComponent(id)}/organization`, {
      method: "POST",
      body: JSON.stringify({ organizationId } satisfies SetWorkerOrganizationRequest),
    }),

  /** Change how a worker runs agents: only what `patch` names. */
  setSettings: (id: string, patch: WorkerSettingsPatch) =>
    request<WorkerInfo>(`/api/workers/${encodeURIComponent(id)}/settings`, {
      method: "PATCH",
      body: JSON.stringify(patch),
      signal: AbortSignal.timeout(SAVE_TIMEOUT_MS),
    }),

  remove: (id: string) =>
    request<RemoveWorkerResponse>(`/api/workers/${encodeURIComponent(id)}`, { method: "DELETE" }),
};
