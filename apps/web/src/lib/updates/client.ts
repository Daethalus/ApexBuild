// Browser-side client for the builds of the server and its workers: `/api/updates`.
import type { Updates, UpdateSettings } from "@apex/protocol/updates";

import { request, SAVE_TIMEOUT_MS } from "@/lib/api-client";

export const updatesApi = {
  get: () => request<Updates>("/api/updates"),
  save: (patch: Partial<UpdateSettings>) =>
    request<Updates>("/api/updates", {
      method: "PATCH",
      body: JSON.stringify(patch),
      signal: AbortSignal.timeout(SAVE_TIMEOUT_MS),
    }),
  /** The workers take the server's build now, busy ones too. */
  start: () => request<Updates>("/api/updates/start", { method: "POST" }),
};
