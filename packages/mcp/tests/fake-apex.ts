// A tiny stand-in for the Apex app, so the MCP tools can be tested end to end
// without a server or its database: it records the requests, checks the API key,
// and answers with the shapes the real API returns.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

import {
  describeWorkflowTrigger,
  workflowWebhookPath,
  type WorkflowGraph,
  type WorkflowTriggerConfig,
} from "@apex/protocol/workflows";

export type RecordedRequest = {
  method: string;
  path: string;
  search: string;
  authorization: string | undefined;
  body: unknown;
};

type FakeTask = {
  id: string;
  number: number;
  title: string;
  description: string;
  status: string;
  priority: string;
  assigneeId: string | null;
  labelIds: string[];
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
};

type FakeLabel = {
  id: string;
  name: string;
  color: string;
  description: string;
  createdAt: string;
  updatedAt: string;
};

type FakeWorkflow = {
  id: string;
  name: string;
  description: string;
  active: boolean;
  graph: WorkflowGraph;
  createdAt: string;
  updatedAt: string;
  webhook: { secret: string; hint: string; createdAt: string } | null;
};

type FakeServerUser = {
  id: string;
  email: string;
  name: string;
  avatarUrl: string | null;
  serverAdmin: boolean;
  createdAt: string;
  workspaceCount: number;
  hasPassword: boolean;
  providers: string[];
};

const EMPTY_GRAPH: WorkflowGraph = {
  nodes: [{ id: "trigger", name: "Manual trigger", config: { kind: "manual" } }],
  edges: [],
};

const now = () => new Date().toISOString();

export type FakeApex = {
  url: string;
  requests: RecordedRequest[];
  close: () => Promise<void>;
  /** Workspaces `GET /api/workspaces` lists. */
  workspaces: { id: string; name: string; slug: string; description: string; role: string }[];
  /** Adds an assistant reply to the session after a short delay. */
  completeRuns: boolean;
  /** Changes a workspace article as another member would, so the next edit is stale. */
  editArticleElsewhere: (slug: string, patch: { body: string }) => void;
  /** Adds a session directly (for list/get formatting tests); returns its id. */
  addSession: (fields?: Record<string, unknown>) => string;
  /** Sets what `GET /sessions/:id/progress` answers for a session. */
  setSessionProgress: (sessionId: string, progress: unknown) => void;
  /** Sets what `GET /api/account/model-usage` answers. */
  setModelUsage: (usage: unknown) => void;
};

export const TEST_KEY = "apex_test_key_1234567890";
/** The OAuth access token of a client the same user signed in. */
export const TEST_ACCESS_TOKEN = "apexat_test_token_1234567890";

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  if (!chunks.length) return undefined;
  const text = Buffer.concat(chunks).toString("utf8");
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function send(res: ServerResponse, status: number, body?: unknown): void {
  if (body === undefined) {
    res.writeHead(status);
    res.end();
    return;
  }
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(payload).toString(),
  });
  res.end(payload);
}

/** The caller's inbox: one for all workspaces, each item with its own. */
const inboxItems = [
  { id: "item-1", kind: "failure", title: "Run failed", from: "Manager agent", slug: "acme" },
  { id: "item-2", kind: "workflow", title: "Triage finished", from: "Nightly triage", slug: "lab" },
].map(({ slug, ...item }) => ({
  ...item,
  preview: "",
  body: "",
  when: "2026-12-27T15:24:53.279Z",
  unread: true,
  workspace: { id: `id-${slug}`, name: slug, slug },
}));

export async function startFakeApex(): Promise<FakeApex> {
  const requests: RecordedRequest[] = [];
  const workspaces = [
    { id: "11111111-1111-4111-8111-111111111111", name: "Acme", slug: "acme", description: "Test workspace", role: "admin", organization: { id: "99999999-1111-4111-8111-111111111111", name: "Acme Inc" } },
  ];
  const sessions = new Map<string, Record<string, unknown>>();
  const runtimes = [
    {
      id: "claude-agent-sdk",
      name: "Claude Agent SDK",
      description: "Anthropic's agent harness.",
      models: [
        { id: "claude-opus-5-5", name: "Claude Opus 5.5", provider: "anthropic" },
        { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", provider: "anthropic" },
      ],
    },
    {
      id: "codex-sdk",
      name: "Codex SDK",
      description: "OpenAI's Codex harness.",
      models: [
        {
          id: "gpt-6.3-astra",
          name: "GPT-6.3-Astra",
          provider: "openai",
          thinking: {
            kind: "effort",
            levels: ["low", "medium", "high", "xhigh", "max"],
            defaultLevel: "medium",
          },
        },
      ],
    },
    {
      id: "pi-coding-agent",
      name: "Pi",
      description: "Pi, an open coding agent harness.",
      models: [
        {
          id: "deepseek-v4.1-flash",
          name: "DeepSeek V4.1 Flash",
          provider: "opencode-go",
          thinking: {
            kind: "thinking",
            levels: ["low", "medium", "high", "max"],
            defaultLevel: "medium",
          },
        },
      ],
    },
  ];
  type FakeAgent = {
    id: string;
    userId: string;
    name: string;
    description: string;
    role: string;
    instructions: string;
    runtimes: { runtime: string; model: string; thinking?: string }[];
    isDefault: boolean;
    createdAt: string;
    updatedAt: string;
    issues: { level: string; message: string }[];
  };
  const agents: FakeAgent[] = [
    {
      id: "22222222-2222-4222-8222-222222222222",
      userId: "user-1",
      name: "Ada Manager",
      description: "",
      role: "manager",
      instructions: "Plan the work and delegate it.",
      runtimes: [{ runtime: "pi-coding-agent", model: "deepseek-v4.1-flash", thinking: "max" }],
      isDefault: true,
      createdAt: "2026-11-25T00:00:00.000Z",
      updatedAt: "2026-11-25T00:00:00.000Z",
      issues: [] as { level: string; message: string }[],
    },
  ];
  const director = {
    id: "33333333-3333-4333-8333-333333333333",
    name: "Director",
    instructions: "Look after my workspaces and tell me what needs a decision.",
    runtimes: [{ runtime: "claude-agent-sdk", model: "claude-opus-5-5" }],
    issues: [] as { level: string; message: string }[],
    createdAt: "2026-11-25T00:00:00.000Z",
    updatedAt: "2026-11-25T00:00:00.000Z",
  };
  const tasks: FakeTask[] = [];
  let nextTask = 1;
  const progressBySession = new Map<string, unknown>();
  /** The workspace's task labels: "bug" exists from the start. */
  const labels: FakeLabel[] = [
    {
      id: "44444444-4444-4444-8444-000000000001",
      name: "bug",
      color: "red",
      description: "Something is broken",
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    },
  ];
  /** Knowledge base articles: one built-in, and the workspace's. */
  const builtinArticle = {
    slug: "apex-merges",
    source: "apex",
    title: "Merging branches",
    summary: "How the merge queue works.",
    body: "# Merging\n\nOne agent merges into a branch at a time.",
    createdAt: "2026-11-26T00:00:00.000Z",
    updatedAt: "2026-11-26T00:00:00.000Z",
    updatedBy: null as string | null,
  };
  const articles: (typeof builtinArticle)[] = [];
  const listItem = ({ body: _body, createdAt: _createdAt, ...item }: typeof builtinArticle) => item;
  let sessionCounter = 0;
  const workflows = new Map<string, FakeWorkflow>();
  const envVariables = new Map<string, { name: string; updatedAt: string; readable: boolean }>();
  let nextWorkflow = 0;
  const invites = [
    {
      id: "invite-1",
      createdAt: now(),
      expiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString(),
      createdBy: { name: "Ada", email: "ada@example.com" },
    },
  ];
  /** The sidebar's model usage, with one provider in each state the tool reports. */
  let modelUsage: unknown = {
    providers: [
      {
        provider: "anthropic",
        name: "Claude",
        state: "ok",
        plan: "Claude subscription",
        windows: [
          {
            id: "five_hour",
            label: "5-hour",
            percent: 32,
            resetsAt: "2026-12-19T22:00:00.000Z",
            limited: false,
          },
          {
            id: "seven_day_opus",
            label: "Weekly · Opus",
            percent: 100,
            resetsAt: "2026-12-23T09:00:00.000Z",
            limited: true,
          },
        ],
        message: null,
        checkedAt: "2026-12-19T20:00:00.000Z",
        // Unknown fields must never reach the tool result.
        token: "sk-ant-should-not-leak",
      },
      {
        provider: "opencode-go",
        name: "OpenCode Go",
        state: "error",
        plan: "Go subscription",
        windows: [],
        message: "OpenCode is limiting how often usage can be read. Try again in a few minutes.",
        checkedAt: "2026-12-19T20:00:00.000Z",
      },
      {
        provider: "openai",
        name: "Codex",
        state: "not-configured",
        plan: null,
        windows: [],
        message: "Add a ChatGPT sign-in in Settings → Model secrets to see Codex limits.",
        checkedAt: "2026-12-19T20:00:00.000Z",
      },
    ],
  };

  const users: FakeServerUser[] = [
    {
      id: "user-1",
      email: "ada@example.com",
      name: "Ada",
      avatarUrl: null,
      serverAdmin: true,
      createdAt: now(),
      workspaceCount: 1,
      hasPassword: true,
      providers: [],
    },
    {
      id: "user-2",
      email: "grace@example.com",
      name: "Grace",
      avatarUrl: null,
      serverAdmin: false,
      createdAt: now(),
      workspaceCount: 0,
      hasPassword: false,
      providers: ["github"],
    },
  ];

  const triggerOf = (workflow: FakeWorkflow): WorkflowTriggerConfig => {
    const node = workflow.graph.nodes.find(
      (candidate) => candidate.config.kind !== "agent" && candidate.config.kind !== "output"
    );
    return (node?.config as WorkflowTriggerConfig | undefined) ?? { kind: "manual" };
  };

  const workflowSummary = (workflow: FakeWorkflow) => ({
    id: workflow.id,
    name: workflow.name,
    description: workflow.description,
    createdAt: workflow.createdAt,
    updatedAt: workflow.updatedAt,
    active: workflow.active,
    trigger: {
      kind: triggerOf(workflow).kind,
      description: describeWorkflowTrigger(triggerOf(workflow)),
      nextRunAt: null,
      webhook: {
        configured: workflow.webhook !== null,
        hint: workflow.webhook?.hint ?? null,
        createdAt: workflow.webhook?.createdAt ?? null,
        path: workflowWebhookPath(workflow.id),
      },
    },
    lastRun: null,
  });

  const workflowDetail = (workflow: FakeWorkflow) => ({
    ...workflowSummary(workflow),
    graph: workflow.graph,
  });

  const createWorkflow = (input: { name: string; description?: string; graph?: WorkflowGraph }) => {
    nextWorkflow += 1;
    const workflow: FakeWorkflow = {
      id: `44444444-4444-4444-8444-${String(nextWorkflow).padStart(12, "0")}`,
      name: input.name,
      description: input.description ?? "",
      active: true,
      graph: input.graph ?? EMPTY_GRAPH,
      createdAt: now(),
      updatedAt: now(),
      webhook: null,
    };
    workflows.set(workflow.id, workflow);
    return workflow;
  };

  const fake: FakeApex = {
    url: "",
    requests,
    workspaces,
    completeRuns: true,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    editArticleElsewhere: (slug, patch) => {
      const article = articles.find((item) => item.slug === slug);
      if (!article) throw new Error(`No fake article ${slug}`);
      Object.assign(article, patch, {
        updatedBy: "Grace",
        updatedAt: new Date(Date.parse(article.updatedAt) + 60_000).toISOString(),
      });
    },
    addSession: (fields = {}) => {
      const session = createSession(String(fields.title ?? "New session"));
      Object.assign(session, fields);
      return session.id;
    },
    setSessionProgress: (sessionId, progress) => {
      progressBySession.set(sessionId, progress);
    },
    setModelUsage: (usage) => {
      modelUsage = usage;
    },
  };

  const createSession = (title: string) => {
    sessionCounter += 1;
    const id = `22222222-2222-4222-8222-${String(sessionCounter).padStart(12, "0")}`;
    const session = {
      id,
      title,
      kind: "chat",
      workspace: { id: "workspace-1", name: "Acme", slug: "acme" },
      autonomy: "ask_first",
      createdAt: now(),
      updatedAt: now(),
      lastActivityAt: now(),
      activity: null,
      archivedAt: null,
      pinnedAt: null,
      activeRun: null,
      lastRun: null,
      agentId: null,
      agent: null,
      subagents: [],
      repositories: [],
      messages: [],
      cursor: 0,
    };
    sessions.set(id, session);
    return session;
  };

  const sendMessage = (session: Record<string, unknown>, message: string, runId: string) => {
    const messages = session.messages as Record<string, unknown>[];
    messages.push({
      id: `m-${messages.length + 1}`,
      role: "user",
      versions: [message],
    });
    const run = { id: runId, status: "running", trigger: "user" };
    session.activeRun = run;
    session.lastRun = null;
    session.updatedAt = now();
    session.lastActivityAt = now();
    session.activity = "Running";
    if (fake.completeRuns) {
      setTimeout(() => {
        messages.push({
          id: `m-${messages.length + 1}`,
          role: "assistant",
          versions: [`Echo: ${message}`],
          blocks: [{ type: "text", id: "t1", text: `Echo: ${message}` }],
        });
        session.activeRun = null;
        session.lastRun = { id: runId, status: "completed", trigger: "user" };
        session.updatedAt = now();
        session.lastActivityAt = now();
        session.activity = null;
      }, 20);
    }
  };

  const handler = async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://fake");
    const body = await readBody(req);
    requests.push({
      method: req.method ?? "GET",
      path: url.pathname,
      search: url.search,
      authorization: req.headers.authorization,
      body,
    });
    if (![TEST_KEY, TEST_ACCESS_TOKEN].some((token) => req.headers.authorization === `Bearer ${token}`)) {
      send(res, 401, { error: "Sign in to continue" });
      return;
    }
    const path = url.pathname;
    const parts = path.split("/").filter(Boolean);

    if (path === "/api/oauth/check") {
      send(res, 204);
      return;
    }
    if (path === "/api/auth/me") {
      send(res, 200, {
        user: {
          id: "user-1",
          email: "ada@example.com",
          name: "Ada",
          avatarUrl: null,
          hasPassword: true,
          providers: [],
          serverAdmin: true,
        },
      });
      return;
    }
    if (path === "/api/workspaces") {
      send(res, 200, { workspaces });
      return;
    }
    if (path === "/api/runtimes") {
      send(res, 200, { runtimes });
      return;
    }
    if (path === "/api/account/model-usage" && req.method === "GET") {
      send(res, 200, modelUsage);
      return;
    }
    if (path === "/api/director") {
      if (req.method === "GET") {
        send(res, 200, { director });
        return;
      }
      if (req.method === "PATCH") {
        Object.assign(director, body as Record<string, unknown>, { updatedAt: now() });
        send(res, 200, { director });
        return;
      }
    }
    if (parts[0] === "api" && parts[1] === "inbox") {
      if (parts.length === 2 && req.method === "GET") {
        const only = url.searchParams.get("workspace");
        const items = inboxItems.filter(({ workspace }) => !only || workspace.slug === only);
        send(res, 200, { items, unread: items.length, counts: {} });
        return;
      }
      if (parts.length === 2 && req.method === "PATCH") {
        const action = (body as { action?: string } | null)?.action;
        if (action === "archive-all") {
          send(res, 200, { archived: 2 });
          return;
        }
        if (action === "read-all") {
          send(res, 200, { marked: 1 });
          return;
        }
        send(res, 400, { error: "`action` must be read-all or archive-all" });
        return;
      }
      if (parts.length === 3 && req.method === "PATCH") {
        send(res, 200, { item: inboxItems[0] });
        return;
      }
      if (parts.length === 3 && req.method === "DELETE") {
        send(res, 204);
        return;
      }
      send(res, 404, { error: "Not found" });
      return;
    }
    // Sessions and tasks are named by their id alone; the rest names its workspace.
    const byId = parts[0] === "api" && (parts[1] === "sessions" || parts[1] === "tasks");
    if (byId || (parts[0] === "api" && parts[1] === "workspaces" && parts.length >= 4)) {
      const rest = byId ? parts.slice(1) : parts.slice(3);
      if (rest[0] === "environment-variables") {
        if (rest.length === 1 && req.method === "GET") {
          send(res, 200, {
            variables: [...envVariables.values()].sort((a, b) => a.name.localeCompare(b.name)),
            developmentKey: false,
            maxVariables: 200,
          });
          return;
        }
        if (rest.length === 2) {
          const name = decodeURIComponent(rest[1] ?? "");
          if (req.method === "PUT") {
            const value = (body as { value?: unknown } | undefined)?.value;
            if (typeof value !== "string" || !value.trim()) {
              send(res, 400, { error: "Enter a value." });
              return;
            }
            const variable = { name, updatedAt: now(), readable: true };
            envVariables.set(name, variable);
            send(res, 200, { variable });
            return;
          }
          if (req.method === "DELETE") {
            if (!envVariables.delete(name)) {
              send(res, 404, { error: "Environment variable not set" });
              return;
            }
            send(res, 204);
            return;
          }
        }
      }
      if (rest[0] === "sessions" && byId) {
        if (rest.length === 1 && req.method === "GET") {
          const archived = url.searchParams.get("archived") === "true";
          send(res, 200, { sessions: [...sessions.values()].filter((item) => !!item.archivedAt === archived) });
          return;
        }
        if (rest.length === 1 && req.method === "POST") {
          const input = (body ?? {}) as { title?: string };
          send(res, 201, { session: createSession(input.title ?? "New session") });
          return;
        }
        const session = sessions.get(rest[1] ?? "");
        if (!session) {
          send(res, 404, { error: "Session not found" });
          return;
        }
        if (rest.length === 3 && rest[2] === "progress" && req.method === "GET") {
          const progress = progressBySession.get(session.id as string);
          if (!progress) {
            send(res, 404, { error: "No progress for this session" });
            return;
          }
          send(res, 200, { progress });
          return;
        }
        if (rest.length === 2 && req.method === "GET") {
          send(res, 200, { session });
          return;
        }
        if (rest.length === 2 && req.method === "DELETE") {
          sessions.delete(rest[1]);
          send(res, 204);
          return;
        }
        if (rest.length === 3 && rest[2] === "runs" && req.method === "POST") {
          const input = body as { message: string };
          const runId = `run-${requests.length}`;
          sendMessage(session, input.message, runId);
          send(res, 202, { run: { id: runId, status: "queued" } });
          return;
        }
        if (rest.length === 3 && rest[2] === "stop") {
          send(res, 202, { stopped: true });
          return;
        }
        if (rest.length === 2 && req.method === "PATCH") {
          session.archivedAt = (body as { archived: boolean }).archived ? now() : null;
          send(res, 204);
          return;
        }
        if (rest.length === 3 && rest[2] === "files" && req.method === "POST") {
          send(res, 201, {
            file: { id: "file-1", name: url.searchParams.get("name") ?? "file", size: 3, contentType: "text/plain" },
          });
          return;
        }
        if (rest.length === 3 && rest[2] === "chat") {
          send(res, 200, { managers: [], files: { maxBytes: 1024 * 1024, maxPerMessage: 10 } });
          return;
        }
        send(res, 404, { error: "Not found" });
        return;
      }
      if (rest[0] === "chat" && rest[1] === "options") {
        send(res, 200, { managers: [], files: { maxBytes: 1024 * 1024, maxPerMessage: 10 } });
        return;
      }
      if (rest[0] === "knowledge") {
        if (rest.length === 1 && req.method === "GET") {
          const query = url.searchParams.get("query");
          if (!query) {
            send(res, 200, { workspace: articles.map(listItem), apex: [listItem(builtinArticle)] });
            return;
          }
          const words = query.toLowerCase().split(/\W+/).filter(Boolean);
          const results = [builtinArticle, ...articles]
            .filter((article) => words.some((word) => `${article.title} ${article.body}`.toLowerCase().includes(word)))
            .map((article) => ({ ...listItem(article), excerpt: article.body.slice(0, 40) }));
          send(res, 200, { results, more: false });
          return;
        }
        if (rest.length === 1 && req.method === "POST") {
          const input = body as { title: string; summary?: string; body?: string };
          const stamp = now();
          const article = {
            slug: input.title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, ""),
            source: "workspace",
            title: input.title,
            summary: input.summary ?? "",
            body: input.body ?? "",
            createdAt: stamp,
            updatedAt: stamp,
            updatedBy: "Ada" as string | null,
          };
          articles.push(article);
          send(res, 201, { article });
          return;
        }
        const slug = rest[1];
        const article = slug === builtinArticle.slug ? builtinArticle : articles.find((item) => item.slug === slug);
        if (rest.length === 2 && req.method !== "GET" && slug?.startsWith("apex-")) {
          send(res, 403, { error: "ApexBuild's articles are part of the app and can't be edited here." });
          return;
        }
        if (!article) {
          send(res, 404, { error: "Article not found" });
          return;
        }
        if (rest.length === 2 && req.method === "GET") {
          send(res, 200, { article });
          return;
        }
        if (rest.length === 2 && req.method === "PATCH") {
          const input = body as { title?: string; summary?: string; body?: string; updatedAt: string };
          if (input.updatedAt !== article.updatedAt) {
            send(res, 409, {
              error: `The article was changed by ${article.updatedBy} since you loaded it.`,
              article,
            });
            return;
          }
          const { updatedAt: _version, ...changes } = input;
          Object.assign(article, changes, { updatedAt: new Date(Date.parse(article.updatedAt) + 1000).toISOString() });
          send(res, 200, { article });
          return;
        }
        if (rest.length === 2 && req.method === "DELETE") {
          articles.splice(articles.indexOf(article), 1);
          send(res, 204);
          return;
        }
      }
      if (rest[0] === "tasks" && rest[1] === "labels") {
        if (rest.length === 2 && req.method === "GET") {
          send(res, 200, { labels });
          return;
        }
        if (rest.length === 2 && req.method === "POST") {
          const input = body as { name: string; color?: string; description?: string };
          if (labels.some((label) => label.name.toLowerCase() === input.name.toLowerCase())) {
            send(res, 409, { error: `There is already a label named "${input.name}"` });
            return;
          }
          const label: FakeLabel = {
            id: `44444444-4444-4444-8444-${String(labels.length + 1).padStart(12, "0")}`,
            name: input.name,
            color: input.color ?? "gray",
            description: input.description ?? "",
            createdAt: now(),
            updatedAt: now(),
          };
          labels.push(label);
          send(res, 201, { label });
          return;
        }
      }
      if (rest[0] === "tasks") {
        if (rest.length === 1 && req.method === "GET") {
          send(res, 200, { tasks });
          return;
        }
        if (rest.length === 1 && req.method === "POST") {
          const input = body as Partial<FakeTask> & { title: string };
          const task: FakeTask = {
            id: `33333333-3333-4333-8333-${String(nextTask).padStart(12, "0")}`,
            number: nextTask++,
            title: input.title,
            description: input.description ?? "",
            status: input.status ?? "backlog",
            priority: input.priority ?? "none",
            assigneeId: input.assigneeId ?? null,
            labelIds: input.labelIds ?? [],
            createdAt: now(),
            updatedAt: now(),
            completedAt: null,
          };
          tasks.push(task);
          send(res, 201, { task });
          return;
        }
        const task = byId ? tasks.find((item) => item.id === rest[1]) : undefined;
        if (!task) {
          send(res, 404, { error: "Task not found" });
          return;
        }
        if (rest.length === 2 && req.method === "GET") {
          send(res, 200, { task, activity: [] });
          return;
        }
        if (rest.length === 2 && req.method === "PATCH") {
          const { labelIds, addLabelIds, removeLabelIds, ...rest } = body as {
            labelIds?: string[];
            addLabelIds?: string[];
            removeLabelIds?: string[];
          };
          let next = labelIds ?? task.labelIds;
          for (const id of addLabelIds ?? []) if (!next.includes(id)) next = [...next, id];
          next = next.filter((id) => !(removeLabelIds ?? []).includes(id));
          Object.assign(task, rest, { labelIds: next, updatedAt: now() });
          send(res, 200, { task, activity: [] });
          return;
        }
        if (rest.length === 3 && rest[2] === "comments" && req.method === "POST") {
          send(res, 201, {
            comment: {
              id: "comment-1",
              taskId: task.id,
              createdAt: now(),
              actor: { kind: "user" },
              kind: "comment",
              body: (body as { body: string }).body,
            },
          });
          return;
        }
      }
      if (rest[0] === "members" && rest.length === 1 && req.method === "GET") {
        send(res, 200, {
          members: [
            {
              userId: "user-1",
              name: "Ada",
              email: "ada@example.com",
              avatarUrl: null,
              role: "admin",
              joinedAt: now(),
            },
            {
              userId: "user-2",
              name: "Grace",
              email: "grace@example.com",
              avatarUrl: null,
              role: "member",
              joinedAt: now(),
            },
          ],
        });
        return;
      }
      if (rest[0] === "workflows") {
        if (rest.length === 1 && req.method === "GET") {
          send(res, 200, { workflows: [...workflows.values()].map(workflowSummary) });
          return;
        }
        if (rest.length === 1 && req.method === "POST") {
          const input = body as { name: string; description?: string; graph?: WorkflowGraph };
          const workflow = createWorkflow(input);
          send(res, 201, { workflow: workflowDetail(workflow) });
          return;
        }
        const workflow = workflows.get(rest[1] ?? "");
        if (!workflow) {
          send(res, 404, { error: "Workflow not found" });
          return;
        }
        if (rest.length === 2 && req.method === "GET") {
          send(res, 200, { workflow: workflowDetail(workflow) });
          return;
        }
        if (rest.length === 2 && req.method === "PATCH") {
          const input = body as {
            name?: string;
            description?: string;
            active?: boolean;
            graph?: WorkflowGraph;
          };
          Object.assign(workflow, input, { updatedAt: now() });
          send(res, 200, { workflow: workflowDetail(workflow) });
          return;
        }
        if (rest.length === 2 && req.method === "DELETE") {
          workflows.delete(workflow.id);
          send(res, 204);
          return;
        }
        if (rest.length === 3 && rest[2] === "webhook") {
          if (req.method === "POST") {
            if (triggerOf(workflow).kind !== "webhook") {
              send(res, 409, { error: "Switch the trigger to Webhook and save the workflow first." });
              return;
            }
            workflow.webhook = {
              secret: "secret-123",
              hint: "secret-1",
              createdAt: now(),
            };
            send(res, 200, {
              webhook: {
                secret: workflow.webhook.secret,
                hint: workflow.webhook.hint,
                createdAt: workflow.webhook.createdAt,
                path: workflowWebhookPath(workflow.id),
              },
            });
            return;
          }
          if (req.method === "DELETE") {
            workflow.webhook = null;
            send(res, 204);
            return;
          }
        }
        if (rest.length === 3 && rest[2] === "runs") {
          if (req.method === "GET") {
            send(res, 200, { runs: [] });
            return;
          }
          if (req.method === "POST") {
            send(res, 202, {
              run: {
                id: "workflow-run-1",
                workflowId: workflow.id,
                status: "running",
                trigger: triggerOf(workflow).kind,
                startedAt: now(),
                finishedAt: null,
                error: null,
              },
            });
            return;
          }
        }
        send(res, 404, { error: "Not found" });
        return;
      }
      if (rest[0] === "repositories") {
        // The caller's own access to each.
        const repository = (name: string, extra: object) => ({
          id: `repo-${name}`,
          name,
          url: `https://github.com/acme/${name}`,
          description: "",
          defaultBranch: "main",
          deleteBranchAfterMerge: false,
          readOnly: false,
          public: false,
          access: null,
          createdAt: now(),
          updatedAt: now(),
          ...extra,
        });
        const repositories = () => [
          repository("web", {
            description: "The front end",
            access: { credentialId: "c1", credentialName: "GitHub (acme)", kind: "github-app" },
          }),
          repository("docs", { public: true }),
          repository("secret", {}),
          repository("handbook", {
            description: "Team handbook",
            readOnly: true,
            access: { credentialId: "c2", credentialName: "GitHub (acme)", kind: "github-app" },
          }),
        ];
        if (rest.length === 1 && req.method === "GET") {
          send(res, 200, { repositories: repositories() });
          return;
        }
        if (rest.length === 1 && req.method === "POST") {
          const input = (body ?? {}) as Record<string, unknown>;
          const url = String(input.url ?? "");
          const name = String(input.name ?? url.split("/").filter(Boolean).pop()?.replace(/\.git$/, "") ?? "repo").toLowerCase();
          const created = repository(name, {
            url,
            description: (input.description as string | undefined) ?? "",
            defaultBranch: (input.defaultBranch as string | undefined) ?? "main",
            deleteBranchAfterMerge: (input.deleteBranchAfterMerge as boolean | undefined) ?? false,
            readOnly: (input.readOnly as boolean | undefined) ?? false,
            public: input.credentialId === null,
            access: input.credentialId === null ? null : { credentialId: "c1", credentialName: "GitHub (acme)", kind: "github-app" },
          });
          send(res, 201, { repository: created });
          return;
        }
        if (rest.length === 2 && req.method === "PATCH") {
          const existing = repositories().find((item) => item.id === rest[1]);
          if (!existing) {
            send(res, 404, { error: "Repository not found" });
            return;
          }
          const input = (body ?? {}) as Record<string, unknown>;
          send(res, 200, {
            repository: {
              ...existing,
              ...(input.name !== undefined && { name: String(input.name) }),
              ...(input.description !== undefined && { description: String(input.description) }),
              ...(input.defaultBranch !== undefined && { defaultBranch: String(input.defaultBranch) }),
              ...(input.deleteBranchAfterMerge !== undefined && {
                deleteBranchAfterMerge: Boolean(input.deleteBranchAfterMerge),
              }),
              ...(input.readOnly !== undefined && { readOnly: Boolean(input.readOnly) }),
            },
          });
          return;
        }
        if (rest.length === 2 && req.method === "DELETE") {
          send(res, 204);
          return;
        }
        send(res, 404, { error: "Not found" });
        return;
      }
      if (rest[0] === "agents") {
        if (rest.length === 1 && req.method === "GET") {
          send(res, 200, { agents });
          return;
        }
        if (rest.length === 1 && req.method === "POST") {
          const input = (body ?? {}) as Record<string, unknown>;
          const created = {
            id: `22222222-2222-4222-8222-${String(agents.length + 1).padStart(12, "0")}`,
            userId: "user-1",
            name: input.name as string,
            description: (input.description as string | undefined) ?? "",
            role: input.role as string,
            instructions: (input.instructions as string | undefined) ?? "",
            runtimes: (input.runtimes as { runtime: string; model: string; thinking?: string }[]) ?? [],
            isDefault: (input.isDefault as boolean | undefined) ?? false,
            createdAt: now(),
            updatedAt: now(),
            issues: [] as { level: string; message: string }[],
          };
          agents.push(created);
          send(res, 201, { agent: created });
          return;
        }
        const agentIndex = agents.findIndex((candidate) => candidate.id === rest[1]);
        const agent = agentIndex === -1 ? undefined : agents[agentIndex];
        if (rest.length === 2 && agent && req.method === "GET") {
          send(res, 200, { agent });
          return;
        }
        if (rest.length === 2 && agent && req.method === "PATCH") {
          // Like the app: only the fields sent change.
          Object.assign(agent, body as Record<string, unknown>, { updatedAt: now() });
          send(res, 200, { agent });
          return;
        }
        if (rest.length === 2 && agent && req.method === "DELETE") {
          agents.splice(agentIndex, 1);
          send(res, 204);
          return;
        }
        send(res, 404, { error: "Agent not found" });
        return;
      }
    }
    if (path === "/api/registration/invites") {
      if (req.method === "GET") {
        send(res, 200, { registrationOpen: false, invites });
        return;
      }
      if (req.method === "POST") {
        const input = body as { expiresInDays?: number };
        const days = input.expiresInDays ?? 7;
        const invite = {
          id: `invite-${invites.length + 1}`,
          createdAt: now(),
          expiresAt: new Date(Date.now() + days * 86_400_000).toISOString(),
          createdBy: { name: "Ada", email: "ada@example.com" },
        };
        invites.push(invite);
        send(res, 201, { invite, token: "tok_test_abc" });
        return;
      }
    }
    if (
      parts[0] === "api" &&
      parts[1] === "registration" &&
      parts[2] === "invites" &&
      parts.length === 4 &&
      req.method === "DELETE"
    ) {
      const index = invites.findIndex((invite) => invite.id === parts[3]);
      if (index === -1) {
        send(res, 404, { error: "Invite link not found" });
        return;
      }
      invites.splice(index, 1);
      send(res, 204);
      return;
    }
    if (path === "/api/users" && req.method === "GET") {
      send(res, 200, { users });
      return;
    }
    if (parts[0] === "api" && parts[1] === "users" && parts.length === 3) {
      const user = users.find((candidate) => candidate.id === parts[2]);
      if (!user) {
        send(res, 404, { error: "User not found" });
        return;
      }
      if (req.method === "PATCH") {
        Object.assign(user, body);
        send(res, 200, { user });
        return;
      }
      if (req.method === "DELETE") {
        users.splice(users.indexOf(user), 1);
        send(res, 200, { deletedWorkspaces: [], promotedAdmins: [] });
        return;
      }
    }
    if (path === "/api/github-app") {
      if (req.method === "GET") {
        send(res, 200, {
          app: {
            slug: "apexbuild-test",
            name: "ApexBuild Test",
            owner: "acme",
            ownerType: "Organization",
            public: true,
            appUrl: "https://github.com/apps/apexbuild-test",
            settingsUrl: "https://github.com/organizations/acme/settings/apps/apexbuild-test",
            installUrl: "https://github.com/apps/apexbuild-test/installations/new",
          },
          installations: [
            {
              id: 1,
              account: "acme",
              accountType: "Organization",
              repositorySelection: "all",
              suspended: false,
              manageUrl: "https://github.com/organizations/acme/settings/installations/1",
              users: 2,
              connected: false,
            },
          ],
        });
        return;
      }
      if (req.method === "DELETE") {
        send(res, 200, { connections: 2 });
        return;
      }
    }
    send(res, 404, { error: `No fake route for ${req.method} ${path}` });
  };

  const server: Server = createServer((req, res) => {
    void handler(req, res).catch((error) => {
      console.error("fake apex error", error);
      send(res, 500, { error: "fake failure" });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  fake.url = `http://127.0.0.1:${port}`;
  return fake;
}
