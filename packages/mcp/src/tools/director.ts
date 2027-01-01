// Director tools: the account-level agent every user has
// one of. It is not a workspace agent: it watches every workspace the user can
// open, acts as them through the platform tools, and runs with their account
// model secrets. These tools read and edit its settings through the same
// `/api/director` routes the Settings → Director page uses. Director sessions
// are started in the app.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { AGENT_LIMITS } from "@apex/protocol/agents";
import type { DirectorAgent, UpdateDirectorRequest } from "@apex/protocol/director";
import { z } from "zod";

import { ApexInputError } from "../client.ts";
import { clip, ok, runTool, runtimeChoice, runtimeLines, validateRuntimeChain, type ToolContext } from "./common.ts";

/** The account's director, with its models and configuration issues. */
function directorText(director: DirectorAgent): string {
  const runtimes = director.runtimes.length
    ? runtimeLines(director.runtimes)
    : ["(none — set one with update_director)"];
  return [
    `${director.name} — id ${director.id} · account-level director`,
    "Runs with your account model secrets (Settings → Model secrets) in every workspace you can open.",
    "Models:",
    ...runtimes,
    ...(director.issues.length
      ? ["", "Issues:", ...director.issues.map((issue) => `- ${issue.level}: ${issue.message}`)]
      : []),
    "",
    "Instructions:",
    clip(director.instructions, 20_000) || "(none)",
  ].join("\n");
}

export function registerDirectorTools(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "get_director",
    {
      title: "Read your Director",
      description:
        "Read your account's Director settings: name, instructions, models with their priorities and configuration issues. A director is account-level (one per user), not tied to a workspace; it runs with your account model secrets. Created with defaults on first read if you have none yet.",
      annotations: { readOnlyHint: true },
    },
    async () =>
      runTool(async () => ok(directorText(await ctx.client.director())))
  );

  server.registerTool(
    "update_director",
    {
      title: "Change your Director",
      description:
        "Change your account's Director: its name, instructions (must not be empty) or models (list_runtimes has the ids). Send only what changes. The runtime, model and thinking/effort level are checked against the runtime catalog. The director runs with your account model secrets (Settings → Model secrets).",
      inputSchema: {
        name: z.string().min(1).max(AGENT_LIMITS.name).optional(),
        instructions: z
          .string()
          .min(1)
          .max(AGENT_LIMITS.instructions)
          .optional()
          .describe("The director's system prompt. Must not be empty."),
        runtimes: z
          .array(runtimeChoice)
          .min(1)
          .max(AGENT_LIMITS.runtimes)
          .optional()
          .describe("All its models: they replace the ones it has."),
      },
      annotations: { idempotentHint: true },
    },
    async (args) =>
      runTool(async () => {
        const patch: UpdateDirectorRequest = {};
        if (args.name !== undefined) patch.name = args.name;
        if (args.instructions !== undefined) patch.instructions = args.instructions;
        if (args.runtimes !== undefined) {
          validateRuntimeChain(args.runtimes, await ctx.client.runtimes());
          patch.runtimes = args.runtimes;
        }
        if (!Object.keys(patch).length) {
          throw new ApexInputError(
            "Nothing to change. Pass at least one of name, instructions or runtimes."
          );
        }
        const director = await ctx.client.updateDirector(patch);
        return ok(`Updated your Director.\n\n${directorText(director)}`);
      })
  );
}
