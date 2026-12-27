// Browser-side client for the account's director: `/api/director`. Its
// sessions are the account's (`@/lib/sessions/client`).
import { request } from "@/lib/api-client";
import type { DirectorAgent, DirectorResponse } from "@apex/protocol/director";

const DIRECTOR = "/api/director";

export const directorApi = {
  get: () => request<DirectorResponse>(DIRECTOR).then((r) => r.director),

  update: (body: Partial<Pick<DirectorAgent, "name" | "instructions" | "runtimes">>) =>
    request<DirectorResponse>(DIRECTOR, {
      method: "PATCH",
      body: JSON.stringify(body),
    }).then((r) => r.director),
};
