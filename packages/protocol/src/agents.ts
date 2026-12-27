// Contract between the `/api/agents` and `/api/runtimes` route handlers and
// the frontend: the registered agents. No dependencies: safe to
// import from the browser, the backend and the worker.
//
// An agent is a reusable worker configuration: optional instructions plus the
// runtime (the agent implementation a worker hosts, e.g. the Claude Agent SDK)
// and model to run them with. Managers are the agents a session talks to;
// workers are agents managers will hand work to.
//
// Agents belong to a member of a workspace: each
// member has their own, sees and edits only theirs, and their runs use that
// member's model secrets.

/**
 * What a run is for. `manager` talks to people in a workspace, `worker` does a
 * delegated assignment, `director` is the account-level agent that watches all
 * of the user's workspaces. A director is not a
 * workspace role: its authority is the user's own membership, checked by
 * every tool.
 */
export type AgentRole = WorkspaceAgentRole | "director";

/** The roles a workspace agent can have (directors are account-level). */
export type WorkspaceAgentRole = "manager" | "worker";

/**
 * One way to run an agent: a runtime, one of the models it offers and,
 * optionally, how much the model thinks.
 */
export type RuntimeChoice = {
  /** `RuntimeInfo.id` */
  runtime: string;
  /** `RuntimeModel.id` */
  model: string;
  /**
   * Thinking or effort level, one of the model's `RuntimeThinking.levels`.
   * Absent: the runtime's default (`defaultLevel`, or the model decides).
   */
  thinking?: string;
};

/**
 * A configuration problem found when the agent is read: the runtime catalog
 * changed after it was saved. `warning`: an entry of the chain is skipped.
 * `error`: no entry is usable, so the agent can't run.
 */
export type AgentIssue = { level: "warning" | "error"; message: string };

export type AgentDefinition = {
  id: string;
  /** The member who owns it (a user id). */
  userId: string;
  name: string;
  description: string;
  role: WorkspaceAgentRole;
  /**
   * System prompt: who the agent is and how it works. Optional: empty when the
   * agent has none, and its runs get only the environment text the backend
   * gives every agent.
   */
  instructions: string;
  /**
   * Runtimes in the order they are tried: the first is the primary, the rest
   * are fallbacks, used when the ones before them can't run or fail before
   * producing any output.
   */
  runtimes: RuntimeChoice[];
  /** The manager the owner's new sessions use. At most one of their agents has it. */
  isDefault: boolean;
  /**
   * Its runs aren't guarded: they can do anything the user can on this
   * computer. Only in `local` mode, and only a signed-in browser session can
   * turn it on. Always false in `server` mode.
   */
  fullAccess: boolean;
  /** ISO 8601 */
  createdAt: string;
  /** ISO 8601 */
  updatedAt: string;
  issues: AgentIssue[];
};

/**
 * How a runtime controls how much a model thinks. The Claude Agent SDK and
 * Codex call their levels "effort"; Pi calls them "thinking". The names
 * overlap, so the app can show either without special-casing a runtime.
 */
export type RuntimeThinking = {
  /** What the runtime calls the levels. */
  kind: "effort" | "thinking";
  /** Levels the model accepts, shallowest to deepest; `off` disables thinking. */
  levels: string[];
  /** Level runs of this runtime use, when it picks one. Absent when the model decides. */
  defaultLevel?: string;
};

export type RuntimeModel = {
  id: string;
  name: string;
  /**
   * The provider whose credentials serve the model here, by id: one of the
   * model secrets' providers (`anthropic`, `openai`, `opencode-go`) or
   * another provider Pi has credentials for. A runtime lists a model once,
   * under the provider its runs use. Runners older than this field leave it
   * out; the backend's catalog fills it in.
   */
  provider?: string;
  /** Thinking controls the runtime reports for the model; absent when it has none. */
  thinking?: RuntimeThinking;
};

/** An agent implementation workers can host. */
export type RuntimeInfo = {
  id: string;
  name: string;
  description: string;
  /** Models this runtime currently offers (reported by workers). The first one is the default. */
  models: RuntimeModel[];
};

/** Returned by `GET /api/runtimes`. */
export type RuntimesResponse = { runtimes: RuntimeInfo[] };

/**
 * A model check: a short sandbox whose runner only reports the models its
 * runtimes offer with a user's model secrets, then exits. It keeps the
 * catalog current when no run has reported it.
 *
 * - `queued`: waiting for a worker, or its sandbox is starting.
 * - `running`: the runner is asking its runtimes for their models.
 * - `completed`: the models were reported.
 * - `failed`: see `error`.
 */
export type ModelDiscovery = {
  id: string;
  status: "queued" | "running" | "completed" | "failed";
  /**
   * - `auto`: the catalog was never reported, or its last report is old.
   * - `manual`: someone asked for it.
   * - `secrets`: the user's model secrets changed.
   */
  trigger: "auto" | "manual" | "secrets";
  error?: string;
  /** ISO 8601 */
  createdAt: string;
  /** ISO 8601; once it ended. */
  finishedAt?: string;
};

/**
 * Body of `POST /api/runtimes/discovery`. Without `force`, a check is queued
 * only if the catalog needs one (never reported, or its last report is old)
 * and a worker is online; with it, whenever none is waiting already.
 */
export type ModelDiscoveryRequest = { force?: boolean };

/** Returned by `GET` and `POST /api/runtimes/discovery`: the signed-in user's latest check. */
export type ModelDiscoveryResponse = { discovery: ModelDiscovery | null };

/**
 * Returned by `GET /api/agents`: the signed-in member's agents, or with
 * `?owner=<user id>` another member's (read-only: a workflow's editor lists
 * its executor's).
 */
export type AgentsResponse = { agents: AgentDefinition[] };

/** Returned by `GET`, `POST` and `PATCH` on `/api/agents[/:id]`. */
export type AgentResponse = { agent: AgentDefinition };

/** Body of `POST /api/agents`. */
export type CreateAgentRequest = {
  name: string;
  description?: string;
  role: WorkspaceAgentRole;
  /** Absent or empty: none (see `AgentDefinition.instructions`). */
  instructions?: string;
  runtimes: RuntimeChoice[];
  isDefault?: boolean;
  /** See `AgentDefinition.fullAccess`. Refused from API keys and MCP clients. */
  fullAccess?: boolean;
};

/** Body of `PATCH /api/agents/:id`: only the fields to change. */
export type UpdateAgentRequest = Partial<CreateAgentRequest>;

export const AGENT_LIMITS = {
  name: 60,
  description: 280,
  instructions: 50_000,
  /** Primary plus fallbacks. */
  runtimes: 5,
} as const;
