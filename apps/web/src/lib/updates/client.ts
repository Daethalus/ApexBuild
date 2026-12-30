// Browser-side client for updates of the server and its workers: `/api/updates`.
import type { StartUpdateRequest, Updates, UpdateSettingsPatch } from "@apex/protocol/updates";

import { request, SAVE_TIMEOUT_MS } from "@/lib/api-client";

export const updatesApi = {
  get: () => request<Updates>("/api/updates"),
  save: (patch: UpdateSettingsPatch) =>
    request<Updates>("/api/updates", {
      method: "PATCH",
      body: JSON.stringify(patch),
      signal: AbortSignal.timeout(SAVE_TIMEOUT_MS),
    }),
  check: () => request<Updates>("/api/updates/check", { method: "POST" }),
  start: (what: StartUpdateRequest["what"]) =>
    request<Updates>("/api/updates/start", { method: "POST", body: JSON.stringify({ what }) }),
};
