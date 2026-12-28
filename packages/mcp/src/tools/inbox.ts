// Inbox tools: the notifications Apex produced for this user in a workspace
// (agent failures, reviews, workflow deliveries, mentions).
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { clip, ok, runTool, type ToolContext, when } from "./common.ts";

const WORKSPACE_ARG = "Workspace slug or id. Defaults to APEX_WORKSPACE, or your only workspace.";

export function registerInboxTools(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "list_inbox",
    {
      title: "Read the inbox",
      description:
        "List your inbox notifications in a workspace (newest first), with the unread count. Each item has an id for mark_inbox_read and archive_inbox_item.",
      inputSchema: {
        workspace: z.string().optional().describe(WORKSPACE_ARG),
        unread_only: z.boolean().optional().describe("Only unread items (default false)."),
        limit: z.number().int().min(1).max(200).optional().describe("Most items to list (default 30)."),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) =>
      runTool(async () => {
        const workspace = await ctx.pickWorkspace(args.workspace);
        const inbox = await ctx.client.inbox(workspace);
        const items = args.unread_only ? inbox.items.filter((item) => item.unread) : inbox.items;
        const limit = args.limit ?? 30;
        const shown = items.slice(0, limit);
        if (!items.length) {
          return ok(`Inbox in ${workspace}: empty${args.unread_only ? " (no unread items)" : ""}.`);
        }
        return ok(
          [
            `Inbox in ${workspace}: ${items.length} item${items.length === 1 ? "" : "s"}${
              inbox.unread ? `, ${inbox.unread} unread` : ""
            }${items.length > shown.length ? ` (showing ${shown.length})` : ""}`,
            ...shown.map(
              (item) =>
                `- [${item.unread ? "unread" : "read"}] ${item.title} — ${item.kind} from ${item.from} · ${when(item.when)} · id ${item.id}${
                  item.sessionId ? ` · session ${item.sessionId}` : ""
                }${item.body ? `\n  ${clip(item.body, 1_000)}` : item.preview ? `\n  ${clip(item.preview, 240)}` : ""}`
            ),
          ].join("\n")
        );
      })
  );

  server.registerTool(
    "mark_inbox_read",
    {
      title: "Mark inbox items read",
      description:
        "Mark one inbox item read (pass item_id), or every unread item in the workspace (omit it).",
      inputSchema: {
        workspace: z.string().optional().describe(WORKSPACE_ARG),
        item_id: z.string().optional().describe("The item to mark read. Omit to mark all read."),
      },
      annotations: { idempotentHint: true },
    },
    async (args) =>
      runTool(async () => {
        const workspace = await ctx.pickWorkspace(args.workspace);
        if (args.item_id) {
          await ctx.client.setInboxItemRead(workspace, args.item_id, false);
          return ok("Marked the item read.");
        }
        const marked = await ctx.client.markInboxRead(workspace);
        return ok(`Marked ${marked} item${marked === 1 ? "" : "s"} read.`);
      })
  );

  server.registerTool(
    "archive_inbox_item",
    {
      title: "Archive inbox items",
      description:
        "Move one inbox item out of the inbox (pass item_id), or every item in it (omit it). The notifications themselves are kept in Apex.",
      inputSchema: {
        workspace: z.string().optional().describe(WORKSPACE_ARG),
        item_id: z
          .string()
          .optional()
          .describe("The item's id from list_inbox. Omit to archive the whole inbox."),
      },
      annotations: { destructiveHint: true },
    },
    async (args) =>
      runTool(async () => {
        const workspace = await ctx.pickWorkspace(args.workspace);
        if (!args.item_id) {
          const archived = await ctx.client.archiveAllInbox(workspace);
          return ok(`Archived ${archived} inbox item${archived === 1 ? "" : "s"}.`);
        }
        await ctx.client.archiveInboxItem(workspace, args.item_id);
        return ok("Archived the inbox item.");
      })
  );
}
