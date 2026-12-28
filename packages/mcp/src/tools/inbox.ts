// Inbox tools: the notifications Apex produced for this user (agent failures,
// reviews, workflow deliveries, mentions). There is one inbox for all their
// workspaces, so APEX_WORKSPACE doesn't narrow it; only the argument does.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { clip, ok, runTool, type ToolContext, when } from "./common.ts";

const WORKSPACE_ARG = "Only this workspace's items (slug or id). Omit for every workspace.";

/** The workspace a call names; `undefined` for all of them. */
const named = (workspace?: string) => workspace?.trim() || undefined;

export function registerInboxTools(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "list_inbox",
    {
      title: "Read the inbox",
      description:
        "List your inbox notifications of all your workspaces, or of one (newest first), with the unread count. Each item has an id for mark_inbox_read and archive_inbox_item.",
      inputSchema: {
        workspace: z.string().optional().describe(WORKSPACE_ARG),
        unread_only: z.boolean().optional().describe("Only unread items (default false)."),
        limit: z.number().int().min(1).max(200).optional().describe("Most items to list (default 30)."),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) =>
      runTool(async () => {
        const workspace = named(args.workspace);
        const inbox = await ctx.client.inbox(workspace);
        const heading = workspace ? `Inbox, only ${workspace}` : "Inbox";
        const items = args.unread_only ? inbox.items.filter((item) => item.unread) : inbox.items;
        const limit = args.limit ?? 30;
        const shown = items.slice(0, limit);
        if (!items.length) {
          return ok(`${heading}: empty${args.unread_only ? " (no unread items)" : ""}.`);
        }
        return ok(
          [
            `${heading}: ${items.length} item${items.length === 1 ? "" : "s"}${
              inbox.unread ? `, ${inbox.unread} unread` : ""
            }${items.length > shown.length ? ` (showing ${shown.length})` : ""}`,
            ...shown.map(
              (item) =>
                `- [${item.unread ? "unread" : "read"}] ${item.title} — ${item.kind} from ${item.from} in ${item.workspace.slug} · ${when(item.when)} · id ${item.id}${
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
        "Mark one inbox item read (pass item_id), or every unread item (omit it): of all your workspaces, or of one with workspace.",
      inputSchema: {
        workspace: z.string().optional().describe(WORKSPACE_ARG),
        item_id: z.string().optional().describe("The item to mark read. Omit to mark all read."),
      },
      annotations: { idempotentHint: true },
    },
    async (args) =>
      runTool(async () => {
        if (args.item_id) {
          await ctx.client.setInboxItemRead(args.item_id, false);
          return ok("Marked the item read.");
        }
        const marked = await ctx.client.markInboxRead(named(args.workspace));
        return ok(`Marked ${marked} item${marked === 1 ? "" : "s"} read.`);
      })
  );

  server.registerTool(
    "archive_inbox_item",
    {
      title: "Archive inbox items",
      description:
        "Move one inbox item out of the inbox (pass item_id), or every item in it (omit it): of all your workspaces, or of one with workspace. The notifications themselves are kept in Apex.",
      inputSchema: {
        workspace: z.string().optional().describe(WORKSPACE_ARG),
        item_id: z
          .string()
          .optional()
          .describe("The item's id from list_inbox. Omit to archive every item."),
      },
      annotations: { destructiveHint: true },
    },
    async (args) =>
      runTool(async () => {
        if (!args.item_id) {
          const archived = await ctx.client.archiveInbox(named(args.workspace));
          return ok(`Archived ${archived} inbox item${archived === 1 ? "" : "s"}.`);
        }
        await ctx.client.archiveInboxItem(args.item_id);
        return ok("Archived the inbox item.");
      })
  );
}
