// Browser-side client for the devices paired with the desktop app:
// `/api/remote-access` (docs/architecture.md §5.9).
import type { PairingCode, RemoteAccess, RemoteAccessSettings } from "@apex/protocol/remote-access";

import { request, SAVE_TIMEOUT_MS } from "@/lib/api-client";
import type { PairRequest, PairResponse } from "@/lib/auth/types";

export const devicesApi = {
  get: () => request<RemoteAccess>("/api/remote-access"),

  /** Change what `patch` names. It counts at once. */
  change: (patch: Partial<RemoteAccessSettings>) =>
    request<RemoteAccess>("/api/remote-access", {
      method: "PATCH",
      body: JSON.stringify(patch),
      signal: AbortSignal.timeout(SAVE_TIMEOUT_MS),
    }),

  /** Make a code to enter on another device; the one before no longer counts. */
  newCode: () => request<PairingCode>("/api/remote-access/pairing", { method: "POST" }),

  cancelCode: () => request<void>("/api/remote-access/pairing", { method: "DELETE" }),

  remove: (id: string) => request<void>(`/api/remote-access/devices/${encodeURIComponent(id)}`, { method: "DELETE" }),

  /** On the other device: sign in with the code. */
  pair: (code: string) =>
    request<PairResponse>("/api/auth/pair", { method: "POST", body: JSON.stringify({ code } satisfies PairRequest) }),
};
