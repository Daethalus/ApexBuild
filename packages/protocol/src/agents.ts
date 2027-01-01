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
  /**
   * When the agent uses it, from 1 (first) to `AGENT_LIMITS.priority`: a model
   * is tried when none with a smaller number could reply. Models with the same
   * priority take turns. Always set in an answer of the API. Absent in a
   * request, or in an agent saved before there were priorities: its place in
   * the list, so a plain list is tried in order.
   */
  priority?: number;
};

/** A choice whose priority is settled. */
export type PrioritizedChoice = RuntimeChoice & { priority: number };

/** An agent's models by priority, those with the same one in the order of the list. */
export function byPriority(choices: readonly RuntimeChoice[]): PrioritizedChoice[] {
  return choices
    .map((choice, index) => ({ ...choice, priority: choice.priority ?? index + 1 }))
    .sort((a, b) => a.priority - b.priority);
}

/**
 * A configuration problem found when the agent is read: the runtime catalog
 * changed after it was saved. `warning`: one of its models is skipped.
 * `error`: none is usable, so the agent can't run.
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
   * The models it runs on, by priority (see `RuntimeChoice.priority`). The next
   * one is used when those before it can't run or fail before producing any
   * output. Models with the same priority take turns: each new session starts
   * with the next one and then stays with it.
   */
  runtimes: RuntimeChoice[];
  /** The manager the owner's new sessions use. At most one of their agents has it. */
  isDefault: boolean;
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
   * model secrets' providers (`anthropic`, `openai`, `command-code`, …), the base
   * URL of an OpenAI-compatible endpoint (`model-endpoints.ts`), or another
   * provider Pi has credentials for. A runtime lists a model once,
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
};

/** Body of `PATCH /api/agents/:id`: only the fields to change. */
export type UpdateAgentRequest = Partial<CreateAgentRequest>;

export const AGENT_LIMITS = {
  name: 60,
  description: 280,
  instructions: 50_000,
  /** Models an agent can have. */
  runtimes: 5,
  /** The last priority a model can have; the first is 1. */
  priority: 5,
} as const;
