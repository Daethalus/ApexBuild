// A small stand-in for the server, for the route tests and for working on the
// UI without one (`npm run dev:mock`). Its answers were recorded from
// ApexAgent and trimmed of removed features.
//
// The `mock` cookie picks who is asking: nothing or `admin` is the server
// admin, `member` an ordinary member, `out` nobody. `mock-mode=local` makes it
// the desktop app's server, `mock-closed=1` closes registration.
import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";

import type { Plugin } from "vite";

export const fixtures = JSON.parse(
  readFileSync(new URL("./fixtures.json", import.meta.url), "utf8")
) as Record<string, unknown>;

const admin = {
  id: "e85f94b1-3d2f-4a49-9262-6fe51a6d2793",
  email: "ada@example.com",
  name: "Ada Lovelace",
  avatarUrl: null,
  hasPassword: true,
  providers: [],
  serverAdmin: true,
};

export function mockApi(request: IncomingMessage, response: ServerResponse, next: () => void) {
  const url = new URL(request.url ?? "/", "http://mock");
  const path = url.pathname;
  if (!path.startsWith("/api/")) return next();

  const cookies = new Map(
    (request.headers.cookie ?? "").split("; ").map((pair) => pair.split("=") as [string, string])
  );
  const who = cookies.get("mock") ?? "admin";
  const send = (status: number, body: unknown, headers: Record<string, string> = {}) => {
    response.writeHead(status, { "Content-Type": "application/json", ...headers });
    response.end(JSON.stringify(body));
  };

  // Public routes.
  if (path === "/api/auth/options") {
    return send(200, {
      mode: cookies.get("mock-mode") ?? "server",
      canRegister: cookies.get("mock-closed") !== "1",
      providers: [],
    });
  }
  if (path === "/api/registration/invites/preview") {
    const live = url.searchParams.get("token") === "live";
    return send(200, {
      preview: live ? { invitedBy: "Ada Lovelace", expiresAt: "2030-01-15T12:00:00.000Z" } : null,
    });
  }
  if (path === "/api/oauth/authorize" && request.method === "GET") {
    if (!url.searchParams.has("client_id")) {
      return send(400, { error: "The request names no client_id." });
    }
    return send(200, {
      appName: "Claude Code",
      params: Object.fromEntries(url.searchParams),
      target: { kind: "computer", label: "localhost" },
    });
  }
  if (path === "/api/auth/login") {
    return send(200, { user: admin, hasWorkspace: true }, { "Set-Cookie": "mock=admin; Path=/" });
  }
  if (path === "/api/auth/logout") {
    response.writeHead(204, { "Set-Cookie": "mock=out; Path=/" });
    return response.end();
  }
  if (who === "out") return send(401, { error: "Not signed in" });

  if (path === "/api/auth/me") {
    return send(200, { user: { ...admin, serverAdmin: who === "admin" } });
  }
  const access = /^\/api\/workspaces\/([^/]+)\/access$/.exec(path);
  if (access) {
    if (access[1] !== "acme") return send(404, { error: "Workspace not found" });
    return send(200, { workspaceId: "acme-id", role: who === "admin" ? "admin" : "member" });
  }
  if (path.endsWith("/events")) {
    // The stream stays open and says nothing.
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.write(": connected\n\n");
    return;
  }
  if (request.method === "GET") {
    const found = fixtures[path + url.search] ?? fixtures[path];
    return found ? send(200, found) : send(404, { error: "Not found" });
  }
  return send(200, {});
}

export const mockApiPlugin = (): Plugin => ({
  name: "apex-mock-api",
  configureServer: (server) => void server.middlewares.use(mockApi),
  configurePreviewServer: (server) => void server.middlewares.use(mockApi),
});
