// Workspace environment variables: names,
// setting a value and removing one. Values are write-only and never returned
// by the API or these tools: a list shows only names and when each was saved.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import {
  ENV_VAR_LIMITS,
  envVarNameProblem,
  envVarValueProblem,
  type EnvironmentVariable,
} from "@apex/protocol/env-vars";

import { ApexInputError } from "../client.ts";
import { ok, runTool, type ToolContext } from "./common.ts";

const WORKSPACE_ARG = "Workspace slug or id. Defaults to APEX_WORKSPACE, or your only workspace.";

const when = (iso: string) => iso.replace("T", " ").replace(/\.\d+Z$/, " UTC");

function detail(variable: EnvironmentVariable): string {
  const saved = variable.readable
    ? `value saved (hidden), updated ${when(variable.updatedAt)}`
    : `saved value can't be decrypted; set it again (updated ${when(variable.updatedAt)})`;
  return `- ${variable.name} — ${saved}`;
}

export function registerEnvironmentTools(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "list_environment_variables",
    {
      title: "List environment variables",
      description:
        "List a workspace's environment variables: names only, with when each value was saved. Values are encrypted and never returned. Every run of the workspace gets them in its environment; only workspace admins can set or delete them.",
      inputSchema: {
        workspace: z.string().optional().describe(WORKSPACE_ARG),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) =>
      runTool(async () => {
        const workspace = await ctx.pickWorkspace(args.workspace);
        const info = await ctx.client.environmentVariables(workspace);
        if (!info.variables.length) {
          return ok(
            `No environment variables in ${workspace}. A workspace admin adds them in Workspace → Environment variables or with set_environment_variable.`
          );
        }
        return ok(
          [
            `Environment variables in ${workspace} (${info.variables.length} of at most ${info.maxVariables}) — names only, values are hidden:`,
            ...info.variables.map(detail),
          ].join("\n")
        );
      })
  );

  server.registerTool(
    "set_environment_variable",
    {
      title: "Set an environment variable",
      description:
        "Add or replace a workspace environment variable (value). Workspace admins only. The value is encrypted at rest and never returned by the API or shown in Settings again; every manager, subagent, task session and workflow node of the workspace gets it in its environment from its next run. Don't repeat the value in your reply or put it anywhere else.",
      inputSchema: {
        workspace: z.string().optional().describe(WORKSPACE_ARG),
        name: z
          .string()
          .min(1)
          .max(ENV_VAR_LIMITS.nameMax)
          .describe("Variable name, e.g. ELEVENLABS_API_KEY (letters, digits and underscores)."),
        value: z
          .string()
          .min(1)
          .max(ENV_VAR_LIMITS.valueMax)
          .describe("The value to store. It is write-only: never returned again."),
      },
      annotations: { idempotentHint: true },
    },
    async (args) =>
      runTool(async () => {
        const workspace = await ctx.pickWorkspace(args.workspace);
        const name = args.name.trim();
        const nameProblem = envVarNameProblem(name);
        if (nameProblem) throw new ApexInputError(nameProblem);
        const valueProblem = envVarValueProblem(args.value);
        if (valueProblem) throw new ApexInputError(valueProblem);
        const variable = await ctx.client.setEnvironmentVariable(workspace, name, args.value);
        return ok(
          `Set ${variable.name} in ${workspace}. Runs queued from now on get it in their environment; the value is never returned again.`
        );
      })
  );

  server.registerTool(
    "delete_environment_variable",
    {
      title: "Delete an environment variable",
      description:
        "Remove a workspace environment variable. Workspace admins only. Runs queued from now on no longer get it; runs already queued keep the value they started with.",
      inputSchema: {
        workspace: z.string().optional().describe(WORKSPACE_ARG),
        name: z.string().min(1).max(ENV_VAR_LIMITS.nameMax).describe("Variable name, e.g. ELEVENLABS_API_KEY."),
      },
      annotations: { destructiveHint: true },
    },
    async (args) =>
      runTool(async () => {
        const workspace = await ctx.pickWorkspace(args.workspace);
        const name = args.name.trim();
        const nameProblem = envVarNameProblem(name);
        if (nameProblem) throw new ApexInputError(nameProblem);
        await ctx.client.deleteEnvironmentVariable(workspace, name);
        return ok(
          `Deleted ${name} from ${workspace}. Runs queued from now on no longer get it.`
        );
      })
  );
}
