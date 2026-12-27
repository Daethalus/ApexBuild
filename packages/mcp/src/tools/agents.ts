// Agent tools: the manager and worker configurations a workspace runs. Agents
// belong to each member; these tools list, read, create, change and delete
// only the key user's own agents, through the same API routes the app's Agents
// screen uses. They run with their owner's account model secrets.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  AGENT_LIMITS,
  type CreateAgentRequest,
  type RuntimeChoice,
  type UpdateAgentRequest,
} from "@apex/protocol/agents";
import { z } from "zod";

import { ApexInputError } from "../client.ts";
import { AGENT_ROLES, type AgentDefinition, type AgentRole } from "../types.ts";
import {
  clip,
  ok,
  resolveAgent,
  runTool,
  validateRuntimeChain,
  type ToolContext,
} from "./common.ts";

const WORKSPACE_ARG = "Workspace slug or id. Defaults to APEX_WORKSPACE, or your only workspace.";

/** One agent as get_agent, create_agent and update_agent show it. */
function agentText(agent: AgentDefinition): string {
  return [
    `${agent.name} (${agent.role}${agent.isDefault ? ", default manager" : ""}) — id ${agent.id}`,
    `Description: ${agent.description || "—"}`,
    ...(agent.fullAccess ? ["Full access: runs unguarded on the user's computer. Only the user can change it, in the app."] : []),
    "Runtimes, in order:",
    ...agent.runtimes.map(
      (choice, index) =>
        `${index + 1}. ${choice.runtime} / ${choice.model}${choice.thinking ? ` (thinking ${choice.thinking})` : ""}`
    ),
    ...(agent.issues.length
      ? ["", "Issues:", ...agent.issues.map((issue) => `- ${issue.level}: ${issue.message}`)]
      : []),
    "",
    "Instructions:",
    clip(agent.instructions, 20_000) || "(none)",
  ].join("\n");
}

export function registerAgentTools(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "list_agents",
    {
      title: "List agents",
      description:
        "List your agents in a workspace (manager and worker roles; agents belong to people and run with their owner's model secrets): what they are for, whether one is the default manager and the runtime/model they use.",
      inputSchema: {
        workspace: z.string().optional().describe(WORKSPACE_ARG),
        role: z.enum(AGENT_ROLES).optional().describe("Only manager or only worker agents."),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) =>
      runTool(async () => {
        const workspace = await ctx.pickWorkspace(args.workspace);
        const agents = await ctx.client.agents(workspace, args.role as AgentRole | undefined);
        if (!agents.length) {
          return ok(`No ${args.role ?? ""} agents in ${workspace}.`);
        }
        return ok(
          [
            `Agents in ${workspace} (${agents.length}):`,
            ...agents.map((agent) => {
              const runtime = agent.runtimes[0];
              const problems = agent.issues.length
                ? ` · issues: ${agent.issues.map((issue) => `${issue.level}: ${issue.message}`).join("; ")}`
                : "";
              return `- ${agent.name} (${agent.role}${agent.isDefault ? ", default manager" : ""}) — id ${agent.id}${
                runtime ? ` · ${runtime.runtime}/${runtime.model}${runtime.thinking ? ` (${runtime.thinking})` : ""}` : " · no runtime"
              }${agent.description ? ` · ${agent.description}` : ""}${problems}`;
            }),
          ].join("\n")
        );
      })
  );

  server.registerTool(
    "get_agent",
    {
      title: "Read an agent",
      description:
        "Read one agent: its instructions, runtime/model chain (primary then fallbacks) and configuration issues.",
      inputSchema: {
        workspace: z.string().optional().describe(WORKSPACE_ARG),
        agent: z.string().describe("The agent's id or name."),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) =>
      runTool(async () => {
        const workspace = await ctx.pickWorkspace(args.workspace);
        const reference = await resolveAgent(ctx.client, workspace, args.agent);
        return ok(agentText(await ctx.client.agent(workspace, reference.id)));
      })
  );

  server.registerTool(
    "create_agent",
    {
      title: "Create an agent",
      description:
        "Register a manager or worker agent of your own in a workspace. It runs with your account model secrets (Settings → Model secrets). runtime, model and thinking (effort or thinking level) are checked against the runtime catalog (list_runtimes has the ids); add fallbacks for a chain tried in order.",
      inputSchema: {
        workspace: z.string().optional().describe(WORKSPACE_ARG),
        name: z.string().min(1).max(AGENT_LIMITS.name),
        role: z.enum(AGENT_ROLES).describe("manager (a session's agent) or worker (receives delegated work)."),
        description: z
          .string()
          .max(AGENT_LIMITS.description)
          .optional()
          .describe("One sentence: what the agent does and when to use it."),
        instructions: z
          .string()
          .max(AGENT_LIMITS.instructions)
          .optional()
          .describe("The system prompt. Optional: omit for none."),
        runtime: z
          .string()
          .min(1)
          .describe("Primary runtime id from list_runtimes, e.g. claude-agent-sdk or pi-coding-agent."),
        model: z.string().min(1).describe("Primary model id from that runtime's catalog."),
        thinking: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Thinking or effort level (Claude Code and Codex call it effort; Pi calls it thinking). Omit for the runtime's default."
          ),
        default: z
          .boolean()
          .optional()
          .describe("Make this manager your default in the workspace. Managers only."),
        fallbacks: z
          .array(
            z.object({
              runtime: z.string().min(1).describe("Runtime id from list_runtimes."),
              model: z.string().min(1).describe("Model id from that runtime's catalog."),
              thinking: z.string().min(1).optional().describe("Thinking/effort level; omit for the default."),
            })
          )
          .max(AGENT_LIMITS.runtimes - 1)
          .optional()
          .describe("Fallback runtime/model choices, tried in order after the primary."),
      },
    },
    async (args) =>
      runTool(async () => {
        const workspace = await ctx.pickWorkspace(args.workspace);
        const chain: RuntimeChoice[] = [
          {
            runtime: args.runtime,
            model: args.model,
            ...(args.thinking !== undefined && { thinking: args.thinking }),
          },
          ...(args.fallbacks ?? []).map((choice) => ({
            runtime: choice.runtime,
            model: choice.model,
            ...(choice.thinking !== undefined && { thinking: choice.thinking }),
          })),
        ];
        validateRuntimeChain(chain, await ctx.client.runtimes());
        const input: CreateAgentRequest = {
          name: args.name,
          role: args.role,
          runtimes: chain,
          ...(args.description !== undefined && { description: args.description }),
          ...(args.instructions !== undefined && { instructions: args.instructions }),
          ...(args.default !== undefined && { isDefault: args.default }),
        };
        const agent = await ctx.client.createAgent(workspace, input);
        return ok(
          `Created ${agent.name}. It belongs to you and runs with your account model secrets (Settings → Model secrets).\n\n${agentText(agent)}`
        );
      })
  );

  server.registerTool(
    "update_agent",
    {
      title: "Change an agent",
      description:
        "Change an agent's name, description, instructions, runtime chain or whether it is the default manager. Only your own agents, and not one with full access to the user's computer: only the user can change that, in the app. Send only what changes. runtimes replaces the whole chain, primary first (list_runtimes has the ids).",
      inputSchema: {
        workspace: z.string().optional().describe(WORKSPACE_ARG),
        agent: z.string().describe("The agent's id or name."),
        name: z.string().min(1).max(60).optional(),
        description: z.string().max(280).optional(),
        instructions: z
          .string()
          .max(50_000)
          .optional()
          .describe("The system prompt. Optional: an empty string clears it."),
        default: z
          .literal(true)
          .optional()
          .describe("Make this manager the workspace's default. To change the default, set it on the other manager."),
        runtimes: z
          .array(
            z.object({
              runtime: z.string().min(1).describe("Runtime id, e.g. claude-agent-sdk or pi-coding-agent."),
              model: z.string().min(1).describe("Model id from that runtime's catalog."),
              thinking: z.string().min(1).optional().describe("Thinking/effort level; omit for the runtime's default."),
            })
          )
          .min(1)
          .max(5)
          .optional()
          .describe("The whole chain: the primary first, then fallbacks."),
      },
      annotations: { idempotentHint: true },
    },
    async (args) =>
      runTool(async () => {
        const workspace = await ctx.pickWorkspace(args.workspace);
        const reference = await resolveAgent(ctx.client, workspace, args.agent);
        const patch: UpdateAgentRequest = {};
        if (args.name !== undefined) patch.name = args.name;
        if (args.description !== undefined) patch.description = args.description;
        if (args.instructions !== undefined) patch.instructions = args.instructions;
        if (args.default !== undefined) patch.isDefault = true;
        if (args.runtimes !== undefined) {
          patch.runtimes = args.runtimes.map((choice) => ({
            runtime: choice.runtime,
            model: choice.model,
            ...(choice.thinking !== undefined && { thinking: choice.thinking }),
          }));
          validateRuntimeChain(patch.runtimes, await ctx.client.runtimes());
        }
        if (!Object.keys(patch).length) {
          throw new ApexInputError(
            "Nothing to change. Pass at least one of name, description, instructions, default or runtimes."
          );
        }
        const agent = await ctx.client.updateAgent(workspace, reference.id, patch);
        return ok(`Updated ${agent.name}.\n\n${agentText(agent)}`);
      })
  );

  server.registerTool(
    "delete_agent",
    {
      title: "Delete an agent",
      description:
        "Delete one of your agents for good. Runs already started keep their configuration; your sessions that used it switch to your default manager on the next run. This can't be undone.",
      inputSchema: {
        workspace: z.string().optional().describe(WORKSPACE_ARG),
        agent: z.string().describe("The agent's id or name."),
      },
      annotations: { destructiveHint: true },
    },
    async (args) =>
      runTool(async () => {
        const workspace = await ctx.pickWorkspace(args.workspace);
        const reference = await resolveAgent(ctx.client, workspace, args.agent);
        await ctx.client.deleteAgent(workspace, reference.id);
        return ok(
          `Deleted agent ${reference.name} (id ${reference.id}). Runs already started keep their configuration; your sessions that used it switch to your default manager on the next run.`
        );
      })
  );
}
