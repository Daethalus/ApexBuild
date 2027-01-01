// A small stand-in for the server, for the route tests and for working on the
// UI without one (`npm run dev:mock`). Its answers were recorded from
// ApexAgent, trimmed of removed features and moved to the routes of
// docs/architecture.md §11.4. It stores nothing: what is written is answered
// and forgotten.
//
// The `mock` cookie picks who is asking: nothing or `admin` is the server
// admin, `member` an ordinary member, `out` nobody. `mock-mode=local` makes it
// the desktop app's server, `mock-device=1` then makes the browser another device,
// paired unless it is `out`, and `mock-closed=1` closes registration.
import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";

import type { Plugin } from "vite";

import type { OverviewResponse } from "@apex/protocol/director";
import type { RemoteAccess } from "@apex/protocol/remote-access";
import { applyWorkerSettings } from "@apex/protocol/worker-settings";
import type { WorkersResponse, WorkspaceWorkersResponse } from "@apex/protocol/workers";
import type { ImageSource, WorkspaceImage } from "@apex/protocol/workspace-image";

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
  setupDone: true,
};

type Workspace = { id: string; name: string; slug: string };
const workspaces = (fixtures["/api/workspaces"] as { workspaces: Workspace[] }).workspaces;

/** The sessions `POST /api/sessions` "creates", by workspace slug or `director`. */
export const newSessions: Record<string, string> = {
  acme: "aaaaaaaa-0000-4000-8000-000000000001",
  "research-lab": "aaaaaaaa-0000-4000-8000-000000000002",
  director: "aaaaaaaa-0000-4000-8000-000000000003",
};

function newSession(target: string, autonomy = "ask_first") {
  const workspace = workspaces.find(({ id, slug }) => id === target || slug === target);
  const at = new Date().toISOString();
  return {
    id: newSessions[workspace?.slug ?? "director"],
    title: "New session",
    createdAt: at,
    updatedAt: at,
    lastActivityAt: at,
    activity: null,
    archivedAt: null,
    pinnedAt: null,
    activeRun: null,
    lastRun: null,
    waitingForSubagents: false,
    kind: workspace ? "chat" : "director",
    workspace: workspace ? { id: workspace.id, name: workspace.name, slug: workspace.slug } : null,
    autonomy,
  };
}

export type Listed = {
  id: string;
  kind: string;
  createdAt: string;
  updatedAt: string;
  pinnedAt: string | null;
  activeRun: object | null;
  lastRun: { status: string } | null;
  waitingForSubagents: boolean;
  workspace: Workspace | null;
};

/** `GET /api/sessions`: the sidebar's (`recent`), or the first `limit` of a workspace's. `sessions` are by last change. */
export function sessionList(params: URLSearchParams, { sessions }: { sessions: Listed[] } = fixtures["/api/sessions"] as { sessions: Listed[] }) {
  const recent = params.get("recent");
  const of = params.get("workspace");
  const found = sessions.filter(
    ({ kind, workspace }) => !of || (of === "director" ? kind === of : workspace?.slug === of || workspace?.id === of)
  );
  if (recent) {
    const [status, days] = [params.get("status"), params.get("days")];
    const last = found
      .filter(({ pinnedAt }) => !pinnedAt)
      .filter((s) => !status || (s.activeRun || s.waitingForSubagents ? "working" : s.lastRun?.status) === status)
      .filter(({ updatedAt }) => !days || Date.parse(updatedAt) >= Date.now() - Number(days) * 86_400_000);
    if (params.get("sort") === "created") last.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
    last.splice(Number(recent));
    return { sessions: sessions.filter((session) => session.pinnedAt || last.includes(session) || session.id === params.get("open")) };
  }
  return { sessions: found.slice(0, Number(params.get("limit") ?? Infinity)), total: found.length };
}

type Task = Record<string, unknown> & { id: string; assigneeId: string | null; archivedAt: string | null };
const tasksOf = (slug: string) =>
  (fixtures[`/api/workspaces/${slug}/tasks`] as { tasks: Task[]; sessions?: Record<string, unknown> } | undefined) ?? { tasks: [] };

/** `GET /api/tasks`: the admin's tasks of every workspace's fixture. */
function accountTasks(archived: string | null) {
  const mine = workspaces.flatMap(({ id, name, slug }) =>
    tasksOf(slug)
      .tasks.filter((task) => task.assigneeId === admin.id && (archived === "include" || !task.archivedAt))
      .map((task) => ({ ...task, workspace: { id, name, slug } }))
  );
  const used = new Set(mine.map(({ workspace }) => workspace.slug));
  return {
    tasks: mine,
    labels: workspaces
      .filter(({ slug }) => used.has(slug))
      .flatMap(({ id, slug }) =>
        (fixtures[`/api/workspaces/${slug}/tasks/labels`] as { labels: object[] }).labels.map((label) => ({ ...label, workspaceId: id }))
      ),
    sessions: Object.assign({}, ...[...used].map((slug) => tasksOf(slug).sessions ?? {})),
  };
}

/** The task a workspace's `POST …/tasks` "creates": its id, by the workspace's slug. */
export const newTasks: Record<string, string> = {
  acme: "bbbbbbbb-0000-4000-8000-000000000001",
  "research-lab": "bbbbbbbb-0000-4000-8000-000000000002",
};

const newTask = (slug: string, body: object = {}) => ({
  id: newTasks[slug],
  number: 99,
  title: "New task",
  description: "",
  status: "backlog",
  priority: "none",
  assigneeId: null,
  labelIds: [],
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  completedAt: null,
  archivedAt: null,
  ...body,
});

/** What writing to a task answers, or null when the path is none of its routes. */
async function taskWrite(request: IncomingMessage, url: URL) {
  const create = /^\/api\/workspaces\/([^/]+)\/tasks(\/archive)?$/.exec(url.pathname);
  const change = /^\/api\/tasks\/([^/]+)$/.exec(url.pathname);
  if (!(create && request.method === "POST") && !(change && request.method === "PATCH")) return null;
  const json = JSON.parse((await bodyOf(request)).toString());
  if (create) {
    return create[2]
      ? { status: 200, body: { count: json.ids.length } }
      : { status: 201, body: { task: newTask(create[1], json) } };
  }
  const before = workspaces.flatMap(({ slug }) => tasksOf(slug).tasks).find(({ id }) => id === change![1]);
  if (!before) return { status: 404, body: { error: "Task not found" } };
  const { archived, addLabelIds = [], removeLabelIds = [], ...patch } = json;
  const labelIds = [...new Set([...(before.labelIds as string[]), ...addLabelIds])];
  const task = {
    ...before,
    ...patch,
    labelIds: labelIds.filter((id) => !removeLabelIds.includes(id)),
    ...(archived !== undefined && { archivedAt: archived ? new Date().toISOString() : null }),
  };
  return { status: 200, body: { task, activity: [] } };
}

/** `GET /api/workers`; the desktop app has its own computer alone, which runs agents without containers. */
export function workerList(mode = "server"): WorkersResponse {
  const all = fixtures["/api/workers"] as WorkersResponse;
  if (mode !== "local") return all;
  const [computer] = all.workers;
  return {
    ...all,
    workers: [{ ...computer, settings: { ...computer.settings!, runtime: "local" } }],
    organizations: [],
  };
}

/** `GET /api/overview`, with the same workers. */
export function overviewOf(mode = "server"): OverviewResponse {
  const { overview } = fixtures["/api/overview"] as OverviewResponse;
  if (mode !== "local") return { overview };
  const [computer] = overview.workers;
  return { overview: { ...overview, workers: [{ ...computer, settings: { ...computer.settings, runtime: "local" } }] } };
}

/** What changing a worker's settings or a workspace's image answers, or null when the path is neither's. */
async function runtimeWrite(request: IncomingMessage, url: URL, mode?: string) {
  const settings = /^\/api\/workers\/([^/]+)\/settings$/.exec(url.pathname);
  if (settings && request.method === "PATCH") {
    const worker = workerList(mode).workers.find(({ id }) => id === decodeURIComponent(settings[1]));
    if (!worker) return { status: 404, body: { error: "Worker not found" } };
    const next = applyWorkerSettings(worker.settings!, JSON.parse((await bodyOf(request)).toString()));
    if (typeof next === "string") return { status: 400, body: { error: next } };
    return { status: 200, body: { ...worker, settings: next, revision: worker.revision + 1 } };
  }
  const image = /^(\/api\/workspaces\/[^/]+\/image)(\/rebuild|\/schedule)?$/.exec(url.pathname);
  const stored = image && (fixtures[image[1]] as WorkspaceImage | undefined);
  if (stored && image[2] === "/schedule") {
    const { schedule } = JSON.parse((await bodyOf(request)).toString()) as Pick<WorkspaceImage, "schedule">;
    const nextRebuildAt = schedule && new Date(Date.now() + 60 * 60_000).toISOString();
    return { status: 200, body: { ...stored, schedule, nextRebuildAt } satisfies WorkspaceImage };
  }
  if (!stored || request.method !== (image[2] ? "POST" : "PUT")) return null;
  const source = image[2] ? stored.source : (JSON.parse((await bodyOf(request)).toString()) as ImageSource);
  const updatedAt = new Date().toISOString();
  const { schedule, nextRebuildAt } = stored;
  const body: WorkspaceImage =
    source.kind === "default"
      ? { source, id: null, updatedAt, schedule, nextRebuildAt: null, workers: [] }
      : {
          source,
          id: crypto.randomUUID(),
          updatedAt,
          schedule,
          nextRebuildAt,
          workers: [{ workerId: "local", state: "queued", error: null, commit: null, sizeBytes: null, updatedAt }],
        };
  return { status: 200, body };
}

/** `GET /api/remote-access` before anybody has touched it, on a computer in both networks. */
export const remoteAccess = (): RemoteAccess => ({
  settings: { enabled: false, tailscale: true, lan: false },
  addresses: [
    { network: "tailscale", url: "http://100.101.102.103:47800", open: false, error: null },
    { network: "lan", url: "http://192.168.1.20:47800", open: false, error: null },
  ],
  pairing: null,
  devices: [],
});

async function bodyOf(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

/** What writing to a session answers, or null when the path is none of its routes. */
async function sessionWrite(request: IncomingMessage, url: URL) {
  const [, , , id, action] = url.pathname.split("/");
  if (!url.pathname.startsWith("/api/sessions")) return null;
  const body = await bodyOf(request);
  if (request.method === "PATCH" || request.method === "DELETE") return { status: 204 };
  if (action === "files") {
    const file = {
      id: `file-${url.searchParams.get("name")}`,
      name: url.searchParams.get("name"),
      contentType: request.headers["content-type"],
      size: body.length,
    };
    return { status: 201, body: { file } };
  }
  const json = body.length ? JSON.parse(body.toString()) : {};
  if (!id) {
    const session = newSession(json.kind === "director" ? "director" : json.workspace, json.autonomy);
    return { status: 201, body: { session } };
  }
  if (id === "bulk") return { status: 200, body: { count: json.ids.length } };
  if (action === "runs") {
    const run = { id: `run-${json.messageId}`, status: "queued", trigger: "user", agentId: json.agentId ?? null };
    return { status: 202, body: { run } };
  }
  return { status: 204 };
}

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
      ...(cookies.get("mock-device") && { pairing: true }),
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
    const viaDevice = cookies.has("mock-device") && { viaDevice: true };
    return send(200, { user: { ...admin, serverAdmin: who === "admin", ...viaDevice } });
  }
  const access = /^\/api\/workspaces\/([^/]+)\/access$/.exec(path);
  if (access) {
    const workspace = workspaces.find(({ slug }) => slug === access[1]);
    if (!workspace) return send(404, { error: "Workspace not found" });
    return send(200, { workspaceId: workspace.id, role: who === "admin" ? "admin" : "member" });
  }
  if (path.endsWith("/events")) {
    // The stream stays open and says nothing.
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.write(": connected\n\n");
    return;
  }
  if (request.method === "GET") {
    const created = Object.entries(newSessions).find(([, id]) => path === `/api/sessions/${id}`);
    if (created) {
      return send(200, {
        session: { ...newSession(created[0]), messages: [], runs: [], subagents: [], repositories: [], queued: [], agent: null, agentId: null, cursor: 0 },
      });
    }
    if (path === "/api/sessions" && !url.searchParams.has("archived")) return send(200, sessionList(url.searchParams));
    if (path === "/api/workers") return send(200, workerList(cookies.get("mock-mode")));
    if (/^\/api\/workspaces\/[^/]+\/workers$/.test(path)) {
      const workers = workerList().workers.map(({ id, builtIn, online, settings }) => ({ id, builtIn, online, enabled: settings.enabled }));
      return send(200, { workers } satisfies WorkspaceWorkersResponse);
    }
    if (path === "/api/remote-access" && cookies.get("mock-mode") === "local") return send(200, remoteAccess());
    if (path === "/api/overview") return send(200, overviewOf(cookies.get("mock-mode")));
    if (path === "/api/tasks") return send(200, accountTasks(url.searchParams.get("archived")));
    const task = Object.entries(newTasks).find(([, id]) => path === `/api/tasks/${id}`);
    if (task) {
      const { id, name, slug } = workspaces.find((workspace) => workspace.slug === task[0])!;
      return send(200, { task: newTask(slug), activity: [], session: null, workspace: { id, name, slug } });
    }
    if (path === "/api/inbox" && !url.search) {
      // Every workspace is counted, those without unread items too.
      const inbox = fixtures[path] as { counts: Record<string, number> };
      return send(200, { ...inbox, counts: { ...Object.fromEntries(workspaces.map(({ id }) => [id, 0])), ...inbox.counts } });
    }
    // Like the server: a worker that has no log yet has an empty one.
    const empty = /\/image\/log$/.test(path) ? { log: "" } : undefined;
    const found = fixtures[path + url.search] ?? fixtures[path] ?? empty;
    return found ? send(200, found) : send(404, { error: "Not found" });
  }
  const write = path.startsWith("/api/sessions")
    ? sessionWrite
    : /^\/api\/workers\/|\/image(\/rebuild|\/schedule)?$/.test(path)
      ? runtimeWrite
      : taskWrite;
  void write(request, url, cookies.get("mock-mode")).then((answer) => {
    if (!answer) return send(200, {});
    if (answer.body) return send(answer.status, answer.body);
    response.writeHead(answer.status);
    response.end();
  });
}

export const mockApiPlugin = (): Plugin => ({
  name: "apex-mock-api",
  configureServer: (server) => void server.middlewares.use(mockApi),
  configurePreviewServer: (server) => void server.middlewares.use(mockApi),
});
