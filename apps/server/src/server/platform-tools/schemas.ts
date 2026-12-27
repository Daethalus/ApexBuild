// Input schemas for the platform tools. Kept apart from the registry so they
// can be round-tripped in unit tests without loading the database.
//
// The subset stays provider-friendly: objects, strings (with maxLength),
// numbers, booleans, enums, arrays and optional fields. The only union is the
// task reference (number or string), which becomes `anyOf`. No nullable
// fields, no refs, no recursion, and no refinements here (handlers do those
// checks). `toolJsonSchema` trims what Zod adds on top.
import { z } from "zod";

import { AGENT_LIMITS } from "@apex/protocol/agents";
import { MAX_SCRIPT_BYTES } from "@apex/protocol/images";

// The workspace limits (`lib/workspaces/types.ts`), kept literal here so this
// module round-trips under plain `node --test` (no `@/` alias).
const WORKSPACE_NAME_LIMIT = 80;
const WORKSPACE_DESCRIPTION_LIMIT = 1_000;

export const taskRef = z.union([
  z.number().int().positive(),
  z.string().min(1).max(64),
]);

export const taskStatus = z.enum([
  "backlog",
  "todo",
  "in_progress",
  "in_review",
  "done",
  "cancelled",
]);

export const taskPriority = z.enum(["urgent", "high", "medium", "low", "none"]);

/** Label names (or ids) of the workspace; at most `TASK_LIMITS.labelsPerTask`. */
const labelNames = z.array(z.string().min(1).max(64)).max(20);

/** A workspace's slug or id, as the director tools take it. */
const workspaceRef = z.string().min(1).max(200);

/** One runtime/model/thinking choice of an agent's chain. */
const runtimeChoice = z.object({
  runtime: z.string().min(1).max(100),
  model: z.string().min(1).max(200),
  thinking: z.string().min(1).max(100).optional(),
});

export const toolSchemas = {
  list_tasks: z.object({
    status: z.array(taskStatus).max(6).optional(),
    assignee: z.string().max(200).optional(),
    label: z.string().max(64).optional(),
    query: z.string().max(200).optional(),
    limit: z.number().int().min(1).max(100).optional(),
  }),
  get_task: z.object({ task: taskRef }),
  update_task: z.object({
    task: taskRef,
    title: z.string().min(1).max(200).optional(),
    description: z.string().max(10_000).optional(),
    status: taskStatus.optional(),
    priority: taskPriority.optional(),
    // "none" unassigns: a nullable field would need a type union some
    // providers reject.
    assignee: z.string().max(200).optional(),
    // Replaces the labels; add_labels and remove_labels change some of them.
    labels: labelNames.optional(),
    add_labels: labelNames.optional(),
    remove_labels: labelNames.optional(),
  }),
  comment_on_task: z.object({
    task: taskRef,
    body: z.string().min(1).max(10_000),
  }),
  search_sessions: z.object({
    query: z.string().max(200).optional(),
    limit: z.number().int().min(1).max(100).optional(),
  }),
  get_session: z.object({
    // A session id (UUID). "none" is rejected in the handler, not the schema.
    session: z.string().min(1).max(64),
    offset: z.number().int().min(0).optional(),
    limit: z.number().int().min(1).max(200).optional(),
  }),
  list_agents: z.object({}),
  spawn_subagents: z.object({
    subagents: z
      .array(
        z.object({
          agent: z.string().min(1).max(200),
          title: z.string().min(1).max(120),
          prompt: z.string().min(1).max(20_000),
          task: taskRef.optional(),
          // Paths ("attachments/report.pdf") or ids of this run's files.
          files: z.array(z.string().min(1).max(300)).max(10).optional(),
        })
      )
      .min(1)
      .max(5),
  }),
  list_subagents: z.object({ status: z.enum(["active", "finished", "all"]).optional() }),
  get_subagent: z.object({ id: z.string().min(1).max(64) }),
  cancel_subagent: z.object({ id: z.string().min(1).max(64) }),
  retry_subagent: z.object({
    id: z.string().min(1).max(64),
    note: z.string().max(4_000).optional(),
    agent: z.string().min(1).max(200).optional(),
  }),
  list_repositories: z.object({ query: z.string().max(200).optional() }),
  // A branch is identified by its repository's name and its own; an unknown
  // pair is a ToolError from the handler.
  list_merges: z.object({
    repository: z.string().max(200).optional(),
    into: z.string().max(200).optional(),
    state: z.enum(["active", "merged", "blocked", "all"]).optional(),
    limit: z.number().int().min(1).max(50).optional(),
  }),
  claim_merge: z.object({
    repository: z.string().min(1).max(200),
    source: z.string().min(1).max(200),
    note: z.string().max(2_000).optional(),
  }),
  finish_merge: z.object({
    repository: z.string().min(1).max(200),
    source: z.string().min(1).max(200),
    state: z.enum(["merged", "ready", "blocked"]),
    sha: z.string().max(64).optional(),
    note: z.string().max(2_000).optional(),
  }),
  release_merge: z.object({
    repository: z.string().min(1).max(200),
    source: z.string().min(1).max(200),
    note: z.string().max(2_000).optional(),
  }),
  // "At least one word" is checked by the search, which is what defines a word.
  search_knowledge: z.object({
    query: z.string().min(1).max(200),
    limit: z.number().int().min(1).max(20).optional(),
  }),
  // A slug; an unknown one is a ToolError from the handler.
  read_knowledge: z.object({ article: z.string().min(1).max(120) }),
  // Workspace articles only; every write needs the user's confirmation code. The handler checks the fields before asking.
  create_knowledge_article: z.object({
    title: z.string().min(1).max(200),
    summary: z.string().max(300).optional(),
    body: z.string().max(50_000).optional(),
    confirmation: z.string().min(1).max(32).optional(),
  }),
  update_knowledge_article: z.object({
    article: z.string().min(1).max(120),
    title: z.string().min(1).max(200).optional(),
    summary: z.string().max(300).optional(),
    body: z.string().max(50_000).optional(),
    updatedAt: z.string().max(64).optional(),
    confirmation: z.string().min(1).max(32).optional(),
  }),
  delete_knowledge_article: z.object({
    article: z.string().min(1).max(120),
    confirmation: z.string().min(1).max(32).optional(),
  }),

  // MCP servers of deployed apps. `server` is a
  // deploy id, session id, preview/MCP URL or repository@branch; the handler
  // resolves it. `arguments` is whatever the app's tool takes: an object of
  // any shape, passed on as it is.
  list_deployed_mcp_servers: z.object({}),
  list_deployed_mcp_tools: z.object({ server: z.string().min(1).max(500) }),
  call_deployed_mcp_tool: z.object({
    server: z.string().min(1).max(500),
    tool: z.string().min(1).max(200),
    arguments: z.looseObject({}).optional(),
  }),

  // Executor's tools, forwarded to Executor as they
  // are. Executor's own schemas take more than these (a `call` may be one
  // object, `skills` has `accounts`) and vary with the grant's approval mode,
  // so each is the portable core of it, and loose: whatever else the model
  // sends goes along for Executor to check, as its schemas allow.
  executor_skills: z.looseObject({
    app: z.string().min(1).max(100).optional(),
    name: z.string().min(1).max(200).optional(),
    file: z.string().min(1).max(500).optional(),
    version: z.string().min(1).max(200).optional(),
    revision: z.string().min(1).max(200).optional(),
  }),
  executor_search: z.looseObject({
    query: z.string().max(500).optional(),
    namespace: z.string().max(200).optional(),
    limit: z.number().int().min(1).max(100).optional(),
    offset: z.number().int().min(0).max(1_000_000).optional(),
  }),
  executor_describe: z.looseObject({
    paths: z.array(z.string().min(1).max(500)).min(1).max(20),
  }),
  executor_call: z.looseObject({
    calls: z
      .array(
        z.looseObject({
          path: z.string().min(1).max(500),
          input: z.looseObject({}).optional(),
        })
      )
      .min(1)
      .max(20),
  }),
  executor_execute: z.looseObject({ code: z.string().min(1).max(65_536) }),
  executor_resume: z.looseObject({
    requestId: z.string().min(1).max(200),
    response: z
      .looseObject({
        action: z.enum(["accept", "decline", "cancel"]),
        content: z.looseObject({}).optional(),
      })
      .optional(),
  }),

  // Workspace connectors: any enabled tool of a
  // connector, by the server's own name, with its arguments as they are.
  list_connector_tools: z.object({
    connector: z.string().min(1).max(100),
    query: z.string().max(200).optional(),
  }),
  call_connector_tool: z.object({
    connector: z.string().min(1).max(100),
    tool: z.string().min(1).max(500),
    arguments: z.looseObject({}).optional(),
  }),

  // Director tools. Every one resolves the workspace
  // and the caller's membership in the handler; the schemas only shape input.
  list_workspaces: z.object({ adminOnly: z.boolean().optional() }),
  get_workspace: z.object({ workspace: workspaceRef }),
  create_workspace: z.object({
    name: z.string().min(1).max(WORKSPACE_NAME_LIMIT),
    description: z.string().max(WORKSPACE_DESCRIPTION_LIMIT).optional(),
  }),
  update_workspace: z.object({
    workspace: workspaceRef,
    name: z.string().min(1).max(WORKSPACE_NAME_LIMIT).optional(),
    description: z.string().max(WORKSPACE_DESCRIPTION_LIMIT).optional(),
    autoMerge: z.boolean().optional(),
  }),
  list_workspace_members: z.object({ workspace: workspaceRef }),
  search_workspace_users: z.object({
    workspace: workspaceRef,
    query: z.string().min(1).max(100),
  }),
  add_workspace_member: z.object({
    workspace: workspaceRef,
    user: z.string().min(1).max(64),
    role: z.enum(["admin", "member"]).optional(),
  }),
  update_workspace_member: z.object({
    workspace: workspaceRef,
    user: z.string().min(1).max(64),
    role: z.enum(["admin", "member"]),
  }),
  remove_workspace_member: z.object({
    workspace: workspaceRef,
    user: z.string().min(1).max(64),
  }),
  list_workspace_repositories: z.object({ workspace: workspaceRef }),
  add_workspace_repository: z.object({
    workspace: workspaceRef,
    url: z.string().min(1).max(2_000),
    name: z.string().min(1).max(80).optional(),
    description: z.string().max(1_000).optional(),
    defaultBranch: z.string().min(1).max(200).optional(),
    credentialId: z.string().min(1).max(64).optional(),
    // A boolean instead of a nullable credentialId: tool schemas stay portable.
    public: z.boolean().optional(),
    deleteBranchAfterMerge: z.boolean().optional(),
    readOnly: z.boolean().optional(),
  }),
  update_workspace_repository: z.object({
    workspace: workspaceRef,
    repository: z.string().min(1).max(2_000),
    name: z.string().min(1).max(80).optional(),
    description: z.string().max(1_000).optional(),
    defaultBranch: z.string().min(1).max(200).optional(),
    deleteBranchAfterMerge: z.boolean().optional(),
    readOnly: z.boolean().optional(),
    refresh: z.boolean().optional(),
  }),
  delete_workspace_repository: z.object({
    workspace: workspaceRef,
    repository: z.string().min(1).max(2_000),
  }),
  list_model_secrets: z.object({}),
  delete_model_secret: z.object({
    name: z.string().min(1).max(80),
  }),
  list_workspace_agents: z.object({ workspace: workspaceRef }),
  create_workspace_agent: z.object({
    workspace: workspaceRef,
    name: z.string().min(1).max(AGENT_LIMITS.name),
    description: z.string().max(AGENT_LIMITS.description).optional(),
    role: z.enum(["manager", "worker"]),
    instructions: z.string().max(AGENT_LIMITS.instructions).optional(),
    runtimes: z.array(runtimeChoice).min(1).max(AGENT_LIMITS.runtimes),
    isDefault: z.boolean().optional(),
    sandbox: z.boolean().optional(),
  }),
  update_workspace_agent: z.object({
    workspace: workspaceRef,
    agent: z.string().min(1).max(64),
    name: z.string().min(1).max(AGENT_LIMITS.name).optional(),
    description: z.string().max(AGENT_LIMITS.description).optional(),
    instructions: z.string().max(AGENT_LIMITS.instructions).optional(),
    runtimes: z.array(runtimeChoice).min(1).max(AGENT_LIMITS.runtimes).optional(),
    isDefault: z.boolean().optional(),
    sandbox: z.boolean().optional(),
  }),
  delete_workspace_agent: z.object({
    workspace: workspaceRef,
    agent: z.string().min(1).max(64),
  }),
  list_workspace_sessions: z.object({
    workspace: workspaceRef,
    query: z.string().max(200).optional(),
    limit: z.number().int().min(1).max(100).optional(),
  }),
  read_session: z.object({
    workspace: workspaceRef,
    session: z.string().min(1).max(64),
    offset: z.number().int().min(0).optional(),
    limit: z.number().int().min(1).max(200).optional(),
  }),
  start_manager_session: z.object({
    workspace: workspaceRef,
    message: z.string().min(1).max(20_000),
    agent: z.string().min(1).max(200).optional(),
    title: z.string().min(1).max(80).optional(),
  }),
  send_manager_message: z.object({
    workspace: workspaceRef,
    session: z.string().min(1).max(64),
    message: z.string().min(1).max(20_000),
  }),
  retry_session_run: z.object({
    workspace: workspaceRef,
    session: z.string().min(1).max(64),
    note: z.string().max(2_000).optional(),
  }),
  // A status name or label; the handler normalizes it and refuses an unknown
  // one with the board's names.
  list_workspace_tasks: z.object({
    workspace: workspaceRef.optional(),
    status: z.string().min(1).max(40).optional(),
    archived: z.enum(["exclude", "include", "only"]).optional(),
    limit: z.number().int().min(1).max(100).optional(),
  }),
  get_workspace_task: z.object({
    workspace: workspaceRef,
    task: taskRef,
  }),
  create_workspace_task: z.object({
    workspace: workspaceRef,
    title: z.string().min(1).max(200),
    description: z.string().max(10_000).optional(),
    // A status name or label; the handler normalizes it like the board does.
    status: z.string().min(1).max(40).optional(),
    priority: taskPriority.optional(),
    assignee: z.string().max(200).optional(),
    labels: labelNames.optional(),
  }),
  update_workspace_task: z.object({
    workspace: workspaceRef,
    task: taskRef,
    title: z.string().min(1).max(200).optional(),
    description: z.string().max(10_000).optional(),
    // A status name or label; the handler normalizes it like the board does.
    status: z.string().min(1).max(40).optional(),
    priority: taskPriority.optional(),
    // "none" unassigns: a nullable field would need a type union some
    // providers reject.
    assignee: z.string().max(200).optional(),
    labels: labelNames.optional(),
    add_labels: labelNames.optional(),
    remove_labels: labelNames.optional(),
    archived: z.boolean().optional(),
  }),
  comment_on_workspace_task: z.object({
    workspace: workspaceRef,
    task: taskRef,
    body: z.string().min(1).max(10_000),
  }),
  delete_workspace_task: z.object({
    workspace: workspaceRef,
    task: taskRef,
  }),
  list_escalations: z.object({
    status: z.enum(["open", "in_progress", "resolved", "dismissed", "all"]).optional(),
    workspace: workspaceRef.optional(),
    limit: z.number().int().min(1).max(100).optional(),
  }),
  resolve_escalation: z.object({
    escalation: z.string().min(1).max(64),
    note: z.string().max(2_000).optional(),
    status: z.enum(["resolved", "dismissed"]).optional(),
  }),
  notify_user: z.object({
    workspace: workspaceRef,
    title: z.string().min(1).max(200),
    body: z.string().max(10_000).optional(),
    session: z.string().min(1).max(64).optional(),
    kind: z
      .enum(["failure", "review", "done", "mention", "workflow", "approval"])
      .optional(),
  }),
  get_platform_overview: z.object({}),
  list_run_issues: z.object({
    workspace: workspaceRef.optional(),
    session: z.string().min(1).max(64).optional(),
    limit: z.number().int().min(1).max(100).optional(),
  }),

  // GitHub through the server's GitHub App. The
  // body is any JSON object GitHub's endpoint takes; the handler checks the
  // path, its size, and whether the call needs the user's confirmation.
  list_github_connections: z.object({
    workspace: workspaceRef.optional(),
  }),
  github_api: z.object({
    workspace: workspaceRef,
    method: z.enum(["GET", "POST", "PATCH", "PUT", "DELETE"]),
    path: z.string().min(1).max(2_000),
    body: z.looseObject({}).optional(),
    account: z.string().min(1).max(39).optional(),
    accept: z.string().min(1).max(100).optional(),
    confirmation: z.string().min(1).max(32).optional(),
  }),

  // Sandbox images.
  // Recipe fields are intentionally loose: the handler fills omitted fields
  // from the current recipe and reports `validateRecipe`'s errors verbatim.
  // Mutations carry the user's confirmation code in Ask first sessions.
  get_sandbox_images: z.object({}),
  save_sandbox_image_recipe: z.object({
    distro: z.string().max(64).optional(),
    packages: z.array(z.string().max(10_000)).max(10_000).optional(),
    script: z.string().max(MAX_SCRIPT_BYTES * 4 + 4).optional(),
    diskMib: z.number().optional(),
    confirmation: z.string().min(1).max(32).optional(),
  }),
  rebuild_sandbox_image: z.object({
    confirmation: z.string().min(1).max(32).optional(),
  }),
  get_sandbox_image_build: z.object({
    build: z.string().min(1).max(64),
    workspace: workspaceRef.optional(),
  }),
  get_workspace_sandbox_image: z.object({ workspace: workspaceRef }),
  set_workspace_sandbox_image: z.object({
    workspace: workspaceRef,
    distro: z.string().max(64).optional(),
    packages: z.array(z.string().max(10_000)).max(10_000).optional(),
    script: z.string().max(MAX_SCRIPT_BYTES * 4 + 4).optional(),
    diskMib: z.number().optional(),
    confirmation: z.string().min(1).max(32).optional(),
  }),
  rebuild_workspace_sandbox_image: z.object({
    workspace: workspaceRef,
    confirmation: z.string().min(1).max(32).optional(),
  }),
  delete_workspace_sandbox_image: z.object({
    workspace: workspaceRef,
    confirmation: z.string().min(1).max(32).optional(),
  }),
} as const;

export type ToolName = keyof typeof toolSchemas;

type JsonSchema = { [key: string]: unknown };

/**
 * A tool's input as the JSON Schema runtimes send to providers. Zod's output
 * is trimmed to the portable subset: no `$schema`, no implicit safe-integer
 * bounds, and `minimum` instead of `exclusiveMinimum` on integers.
 */
export function toolJsonSchema(schema: z.ZodType): JsonSchema {
  const { $schema: _dialect, ...json } = z.toJSONSchema(schema, {
    target: "draft-2020-12",
    io: "input",
  }) as JsonSchema;
  return portable(json) as JsonSchema;
}

function portable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(portable);
  if (typeof value !== "object" || value === null) return value;
  const out: JsonSchema = {};
  for (const [key, child] of Object.entries(value)) out[key] = portable(child);
  if (out.type === "integer") {
    if (out.maximum === Number.MAX_SAFE_INTEGER) delete out.maximum;
    if (out.minimum === Number.MIN_SAFE_INTEGER) delete out.minimum;
    if (typeof out.exclusiveMinimum === "number") {
      out.minimum = Math.floor(out.exclusiveMinimum) + 1;
      delete out.exclusiveMinimum;
    }
    if (typeof out.exclusiveMaximum === "number") {
      out.maximum = Math.ceil(out.exclusiveMaximum) - 1;
      delete out.exclusiveMaximum;
    }
  }
  return out;
}
