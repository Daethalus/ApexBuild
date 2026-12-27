import {
  archiveAllInboxAcrossWorkspaces,
  listAllInbox,
  markAllInboxReadAcrossWorkspaces,
  unreadInboxCountsByWorkspace,
} from "../../../server/inbox-store.ts";
import { requireUser, withApi } from "../../../server/auth-guard.ts";
import type {
  AllArchivedInboxResponse,
  AllInboxActionRequest,
  AllInboxResponse,
} from "../../../lib/inbox/all-inbox.ts";

/**
 * The signed-in user's inbox across every workspace they belong to, each item
 * tagged with its workspace, plus unread counts by workspace. With
 * `?archived=true`, the archived items instead.
 */
export const GET = withApi(async (request: Request) => {
  const user = await requireUser();
  if (new URL(request.url).searchParams.get("archived") === "true") {
    const items = await listAllInbox(user.id, { archived: true });
    return Response.json({ items } satisfies AllArchivedInboxResponse);
  }
  const [items, counts] = await Promise.all([
    listAllInbox(user.id),
    unreadInboxCountsByWorkspace(user.id),
  ]);
  const unread = Object.values(counts).reduce((sum, count) => sum + count, 0);
  return Response.json({ items, unread, counts } satisfies AllInboxResponse);
});

/**
 * Mark all of the caller's inbox read, or archive all of it. With
 * `workspaceId`, only that workspace's items are touched.
 * Body: `{ action: "read-all" | "archive-all", workspaceId?: string }`.
 */
export const PATCH = withApi(async (request: Request) => {
  const user = await requireUser();
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  const { action, workspaceId } = (body ?? {}) as Partial<AllInboxActionRequest>;
  if (action !== "read-all" && action !== "archive-all") {
    return Response.json(
      { error: "`action` must be read-all or archive-all" },
      { status: 400 }
    );
  }
  if (workspaceId !== undefined && typeof workspaceId !== "string") {
    return Response.json({ error: "`workspaceId` must be a string" }, { status: 400 });
  }
  if (action === "archive-all") {
    const archived = await archiveAllInboxAcrossWorkspaces(user.id, workspaceId);
    return Response.json({ archived });
  }
  const marked = await markAllInboxReadAcrossWorkspaces(user.id, workspaceId);
  return Response.json({ marked });
});
