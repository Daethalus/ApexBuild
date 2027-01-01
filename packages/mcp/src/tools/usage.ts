// Model usage tools: how much of the key user's own account plan limits the
// model providers have used, through the same cached account API route the
// sidebar's usage icons use. The route reads only what the signed-in user's own
// runs use (their model secrets, or in the desktop app the computer's sign-ins)
// and never returns secrets or credentials.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ModelUsageList, ProviderUsage, UsageWindow } from "@apex/protocol/model-usage";
import { z } from "zod";

import { ok, runTool, type ToolContext, when } from "./common.ts";

const STATE_LABEL: Record<ProviderUsage["state"], string> = {
  ok: "ok",
  "no-limits": "no-limits (billed per token)",
  "not-configured": "not configured",
  error: "error (usage unavailable)",
};

function windowLine(window: UsageWindow): string {
  const reset = window.resetsAt ? `resets ${when(window.resetsAt)}` : "no reset time given";
  const limited = window.limited ? " · limit reached" : "";
  return `  - ${window.label} (${window.id}): ${window.percent}% used of 100% limit${limited} · ${reset}`;
}

function providerLines(usage: ProviderUsage): string[] {
  const secret = usage.secret ? ` · model secret "${usage.secret.label}"` : "";
  const lines = [
    `${usage.name} (${usage.provider})${secret} — state: ${STATE_LABEL[usage.state] ?? usage.state} · ${
      usage.plan ? `plan: ${usage.plan}` : "plan: —"
    } · checked ${when(usage.checkedAt)}`,
  ];
  if (usage.state === "ok") {
    lines.push(
      ...(usage.windows.length
        ? usage.windows.map(windowLine)
        : ["  - (no usage windows reported)"])
    );
  }
  if (usage.message) lines.push(`  ${usage.message}`);
  return lines;
}

function usageText(list: ModelUsageList): string {
  const lines = ["Model usage limits for your own accounts (what your runs use):"];
  if (!list.providers.length) {
    lines.push("", "No providers were reported.");
    return lines.join("\n");
  }
  for (const usage of list.providers) lines.push("", ...providerLines(usage));
  return lines.join("\n");
}

export function registerUsageTools(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "get_usage_limits",
    {
      title: "Get model usage limits",
      description:
        "How much of your own plan limits are left: per provider (Claude, OpenCode Go, Codex, Vercel Token Pass and any others the sidebar lists), once for each of your model secrets when you have several for it, the plan and state, each usage window's percent used of its 100% limit and reset time, and any error or not-configured message. Reads the credentials your own runs use (your account's model secrets; in the desktop app also this computer's sign-ins) through the same cached endpoint as the sidebar's usage icons; never another member's accounts and never secrets or credentials. Usage limits belong to your account, so no workspace is needed.",
      inputSchema: {
        refresh: z
          .boolean()
          .optional()
          .describe(
            "Ask the providers again instead of returning the cached answer, like the sidebar's refresh button (answers from the last 20 seconds are still reused). Defaults to false."
          ),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) =>
      runTool(async () => {
        const usage = await ctx.client.modelUsage({ refresh: args.refresh === true });
        return ok(usageText(usage));
      })
  );
}
