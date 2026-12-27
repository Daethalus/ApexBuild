// Browser-side client for the server's workers: `/api/workers`.
import type {
  CreateWorkerRequest,
  CreateWorkerResponse,
  RemoveWorkerResponse,
  WorkersResponse,
} from "@apex/protocol/workers";

import { request } from "@/lib/api-client";

export const workersApi = {
  list: () => request<WorkersResponse>("/api/workers"),

  /** The answer has the worker's token, which can't be read again. */
  add: (name: string) =>
    request<CreateWorkerResponse>("/api/workers", {
      method: "POST",
      body: JSON.stringify({ name } satisfies CreateWorkerRequest),
    }),

  remove: (id: string) =>
    request<RemoveWorkerResponse>(`/api/workers/${encodeURIComponent(id)}`, { method: "DELETE" }),
};
