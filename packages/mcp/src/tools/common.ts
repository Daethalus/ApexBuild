// Shared tool plumbing: workspace defaults, reference lookups, result and error
// handling, and the small formatting helpers the tool outputs use.
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { AGENT_LIMITS, byPriority, type RuntimeChoice, type RuntimeInfo } from "@apex/protocol/agents";
import { z } from "zod";

import { ApexApiError, ApexInputError, type ApexClient } from "../client.ts";
import type { ServerUser, Task, TaskLabel, WorkflowSummary } from "../types.ts";

/** What every tool needs: the API client and a way to pick a workspace. */
export type ToolContext = {
  client: ApexClient;
  /** `workspace` argument, APEX_WORKSPACE, or the account's only workspace. */
  pickWorkspace: (workspace?: string) => Promise<string>;
};

/**
 * Resolve the workspace a tool call works on. An explicit argument wins; then
 * `APEX_WORKSPACE`; then, when the account has exactly one workspace, that one.
 * With several workspaces the error lists them, so the model can ask.
 */
export function createWorkspacePicker(
  client: ApexClient,
  fallback?: string
): (workspace?: string) => Promise<string> {
  return async (workspace) => {
    const named = workspace?.trim();
    if (named) return named;
    const configured = fallback?.trim();
    if (configured) return configured;
    // No cache: a long-lived stdio session should see a workspace the user
    // created or left after it started.
    const known = await client.workspaces();
    if (known.length === 1) return known[0].slug;
    if (known.length === 0) {
      throw new ApexInputError(
        "This account isn't in a workspace yet. Open Apex in the browser and create one first."
      );
    }
    throw new ApexInputError(
      `Which workspace? Pass \`workspace\` as one of: ${known
        .map((w) => `${w.slug} (${w.name})`)
        .join(", ")}.`
    );
  };
}

/** A successful text result. */
export const ok = (text: string): CallToolResult => ({
  content: [{ type: "text", text }],
});

/** A failed tool result: the model reads the message and can act on it. */
export const fail = (text: string): CallToolResult => ({
  content: [{ type: "text", text }],
  isError: true,
});

function friendlyError(error: unknown): string {
  if (error instanceof ApexInputError) return error.message;
  if (error instanceof ApexApiError) {
    if (error.status === 401) {
      return `Apex rejected the API key (${error.message}). Check APEX_API_KEY; keys are created under Settings → API keys in Apex.`;
    }
    if (error.status === 403) return `Apex refused this: ${error.message}`;
    if (error.status === 404) return `Not found: ${error.message}`;
    if (error.status === 409) return error.message;
    if (error.status === 0) return error.message;
    return `Apex answered ${error.status}: ${error.message}`;
  }
  return error instanceof Error ? error.message : String(error);
}

/** Run a tool body, turning expected failures into an `isError` result. */
export async function runTool(body: () => Promise<CallToolResult>): Promise<CallToolResult> {
  try {
    return await body();
  } catch (error) {
    if (!(error instanceof ApexApiError) && !(error instanceof ApexInputError)) {
      console.error("apex mcp tool failed:", error);
    }
    return fail(friendlyError(error));
  }
}

/** Ask the API for a task by id, or by the number the app shows (`#12`). */
export async function resolveTask(
  client: ApexClient,
  workspace: string,
  reference: string
): Promise<Task> {
  const value = reference.trim();
  const numbered = /^#?(\d+)$/.exec(value);
  if (numbered) {
    const number = Number(numbered[1]);
    const task = (await client.tasks(workspace)).find((item) => item.number === number);
    if (!task) throw new ApexInputError(`No task #${number} in this workspace.`);
    return task;
  }
  if (!value) throw new ApexInputError("Pass a task id or number, e.g. `#12`.");
  return (await client.task(value)).task;
}

/** Find a workflow by id or by (unambiguous) name. */
export async function resolveWorkflow(
  client: ApexClient,
  workspace: string,
  reference: string
): Promise<WorkflowSummary> {
  const value = reference.trim();
  if (!value) throw new ApexInputError("Pass a workflow id or name.");
  const workflows = await client.workflows(workspace);
  const byId = workflows.find((workflow) => workflow.id === value);
  if (byId) return byId;
  const lower = value.toLowerCase();
  const exact = workflows.filter((workflow) => workflow.name.toLowerCase() === lower);
  if (exact.length === 1) return exact[0];
  const partial = workflows.filter((workflow) => workflow.name.toLowerCase().includes(lower));
  if (partial.length === 1) return partial[0];
  const names = workflows.map((workflow) => `"${workflow.name}"`).join(", ");
  throw new ApexInputError(
    partial.length > 1
      ? `Several workflows match "${reference}": ${partial.map((w) => `"${w.name}"`).join(", ")}. Pass the id or the full name.`
      : `No workflow matches "${reference}". This workspace has: ${names || "none"}.`
  );
}

/**
 * Find a workspace member by user id, email or (unambiguous) name, or "me"
 * for the key's own account. Tasks are assigned to members.
 */
export async function resolveMember(
  client: ApexClient,
  workspace: string,
  reference: string
): Promise<{ id: string; name: string }> {
  const value = reference.trim();
  if (!value) throw new ApexInputError("Pass a member's id, email or name, or `me`.");
  if (value.toLowerCase() === "me") {
    const { user } = await client.me();
    return { id: user.id, name: user.name };
  }
  const members = (await client.members(workspace)).map((member) => ({
    id: member.userId,
    name: member.name,
    email: member.email,
  }));
  const lower = value.toLowerCase();
  const byId = members.find((member) => member.id === value || member.email.toLowerCase() === lower);
  if (byId) return byId;
  const exact = members.filter((member) => member.name.toLowerCase() === lower);
  if (exact.length === 1) return exact[0];
  const partial = members.filter((member) => member.name.toLowerCase().includes(lower));
  if (partial.length === 1 && exact.length === 0) return partial[0];
  const names = members.map((member) => `"${member.name}" <${member.email}>`).join(", ");
  const several = exact.length > 1 ? exact : partial;
  throw new ApexInputError(
    several.length > 1
      ? `Several members match "${reference}": ${several.map((m) => `"${m.name}" <${m.email}>`).join(", ")}. Pass the email or id.`
      : `No member matches "${reference}". Tasks are assigned to people, not agents. This workspace has: ${names || "none"}.`
  );
}

/** One of an agent's models, as the tools take it. */
export const runtimeChoice = z.object({
  runtime: z
    .string()
    .min(1)
    .describe("Runtime id from list_runtimes, e.g. claude-agent-sdk or pi-coding-agent."),
  model: z.string().min(1).describe("Model id from that runtime's catalog."),
  thinking: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Thinking or effort level (Claude Code and Codex call it effort; Pi calls it thinking). Omit for the runtime's default."
    ),
  priority: z
    .number()
    .int()
    .min(1)
    .max(AGENT_LIMITS.priority)
    .optional()
    .describe(
      "1 is tried first; the next priority when those before it can't run or fail before replying. Models with the same priority take turns (round robin), one per new session. Omit: its place in the list."
    ),
});

/** An agent's models by priority, one per line. */
export const runtimeLines = (choices: readonly RuntimeChoice[]): string[] =>
  byPriority(choices).map(
    ({ runtime, model, thinking, priority }) =>
      `- priority ${priority}: ${runtime} / ${model}${thinking ? ` (thinking ${thinking})` : ""}`
  );

/**
 * Validate an agent's models against the runtime catalog the API serves at
 * `/api/runtimes` (`list_runtimes`), before sending them. The API validates
 * again with its own `parseChain`, so a catalog change between the two still
 * cannot save an invalid list.
 */
export function validateRuntimeChain(
  chain: RuntimeChoice[],
  catalog: RuntimeInfo[]
): void {
  if (!chain.length) throw new ApexInputError("Add at least one runtime and model.");
  if (chain.length > AGENT_LIMITS.runtimes) {
    throw new ApexInputError(`An agent can have at most ${AGENT_LIMITS.runtimes} models.`);
  }
  const seen = new Set<string>();
  for (const [index, choice] of chain.entries()) {
    const position = `entry ${index + 1}`;
    const runtime = catalog.find((item) => item.id === choice.runtime);
    if (!runtime) {
      const available = catalog.map((item) => item.id).join(", ");
      throw new ApexInputError(
        `Unknown runtime "${choice.runtime}" (${position}). ${
          available
            ? `Available runtimes: ${available}. Call list_runtimes for their models.`
            : "No runtime has reported its models yet; call list_runtimes."
        }`
      );
    }
    const model = runtime.models.find((item) => item.id === choice.model);
    if (!model) {
      const available = runtime.models.map((item) => item.id).join(", ");
      throw new ApexInputError(
        `${runtime.name} doesn't offer model "${choice.model}" (${position}). ${
          available ? `It offers: ${available}.` : "It offers no models right now."
        }`
      );
    }
    if (choice.thinking !== undefined) {
      const noun = model.thinking?.kind === "effort" ? "effort level" : "thinking level";
      if (!model.thinking) {
        throw new ApexInputError(
          `${model.name} on ${runtime.name} has no thinking or effort levels to choose from (${position}). Omit thinking.`
        );
      }
      if (!model.thinking.levels.includes(choice.thinking)) {
        throw new ApexInputError(
          `${model.name} on ${runtime.name} has no "${choice.thinking}" ${noun} (${position}). Choose one of: ${model.thinking.levels.join(", ")}.`
        );
      }
    }
    const key = `${choice.runtime}/${choice.model}`;
    if (seen.has(key)) {
      throw new ApexInputError(`${model.name} on ${runtime.name} is in the list twice (${position}).`);
    }
    seen.add(key);
  }
}

/** Find one of your agents by id or by (unambiguous) name. */
export async function resolveAgent(
  client: ApexClient,
  workspace: string,
  reference: string
): Promise<{ id: string; name: string }> {
  const value = reference.trim();
  if (!value) throw new ApexInputError("Pass an agent id or name.");
  const agents = await client.agents(workspace);
  const byId = agents.find((agent) => agent.id === value);
  if (byId) return byId;
  const lower = value.toLowerCase();
  const exact = agents.filter((agent) => agent.name.toLowerCase() === lower);
  if (exact.length === 1) return exact[0];
  const partial = agents.filter((agent) => agent.name.toLowerCase().includes(lower));
  if (partial.length === 1) return partial[0];
  const names = agents.map((agent) => `"${agent.name}"`).join(", ");
  throw new ApexInputError(
    partial.length > 1
      ? `Several agents match "${reference}": ${partial.map((agent) => `"${agent.name}"`).join(", ")}. Pass the id or the full name.`
      : `No agent matches "${reference}". This workspace has: ${names || "none"}.`
  );
}

/**
 * The labels `references` name, each by id or name (ignoring case), from the
 * workspace's labels (read once). Throws naming the workspace's labels when
 * one doesn't exist.
 */
export async function resolveLabels(
  client: ApexClient,
  workspace: string,
  references: string[]
): Promise<TaskLabel[]> {
  const labels = await client.taskLabels(workspace);
  const found: TaskLabel[] = [];
  const missing: string[] = [];
  for (const reference of references) {
    const value = reference.trim();
    const label =
      labels.find((l) => l.id === value) ??
      labels.find((l) => l.name.toLowerCase() === value.toLowerCase());
    if (!label) missing.push(reference);
    else if (!found.some((l) => l.id === label.id)) found.push(label);
  }
  if (missing.length) {
    const names = labels.map((label) => `"${label.name}"`).join(", ");
    throw new ApexInputError(
      `No label ${missing.map((name) => `"${name}"`).join(", ")} in this workspace. It has: ${names || "none"}. create_task_label adds one.`
    );
  }
  return found;
}

/** Find an account on this server by id, email or (unambiguous) name. */
export async function resolveServerUser(
  client: ApexClient,
  reference: string
): Promise<ServerUser> {
  const value = reference.trim();
  if (!value) throw new ApexInputError("Pass an account id, email or name.");
  const users = await client.serverUsers();
  const byId = users.find((user) => user.id === value);
  if (byId) return byId;
  const lower = value.toLowerCase();
  const byEmail = users.find((user) => user.email.toLowerCase() === lower);
  if (byEmail) return byEmail;
  const exact = users.filter((user) => (user.name.trim() || user.email).toLowerCase() === lower);
  if (exact.length === 1) return exact[0];
  const partial = users.filter((user) =>
    (user.name.trim() || user.email).toLowerCase().includes(lower)
  );
  if (partial.length === 1) return partial[0];
  const known = users.map((user) => `${user.name.trim() || user.email} <${user.email}>`).join(", ");
  throw new ApexInputError(
    partial.length > 1
      ? `Several accounts match "${reference}": ${partial.map((user) => user.email).join(", ")}. Pass an email or id.`
      : `No account matches "${reference}". This server has: ${known || "none"}.`
  );
}

/** `2026-02-14 09:31 UTC` — stable and unambiguous in a transcript. */
export const when = (value?: string | null): string => {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return `${date.toISOString().slice(0, 16).replace("T", " ")} UTC`;
};

/** Shorten long text for list output, keeping the first and last part. */
export const clip = (text: string, max = 400): string => {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= max) return clean;
  const half = Math.floor((max - 1) / 2);
  return `${clean.slice(0, half)}…${clean.slice(-half)}`;
};

/** A bullet list, or a placeholder when it is empty. */
export const bullets = (items: string[], empty = "none"): string =>
  items.length ? items.map((item) => `- ${item}`).join("\n") : `- (${empty})`;
