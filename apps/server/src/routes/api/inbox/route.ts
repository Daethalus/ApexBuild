import type { ArchivedInboxResponse, InboxActionRequest, InboxResponse } from "../../../lib/inbox/types.ts";
import { ApiError, jsonBody, requireUser, requireWorkspace, withApi } from "../../../server/auth-guard.ts";
import { archiveInbox, listInbox, markInboxRead, unreadInboxCounts } from "../../../server/inbox-store.ts";

/** The id of the workspace a request narrows the inbox to; `undefined` for all of them. */
const only = async (workspace: string | null | undefined) =>
  workspace == null ? undefined : (await requireWorkspace(workspace)).workspaceId;

/**
 * The signed-in user's inbox: the items of every workspace they can open, each
 * with its workspace, and the unread counts by workspace. `?workspace=` (a slug
 * or an id) shows one workspace's items only; `?archived=true` the archived
 * items instead.
 */
export const GET = withApi(async (request: Request) => {
  const user = await requireUser();
  const params = new URL(request.url).searchParams;
  const workspaceId = await only(params.get("workspace"));
  if (params.get("archived") === "true") {
    const items = await listInbox(user.id, { workspaceId, archived: true });
    return Response.json({ items } satisfies ArchivedInboxResponse);
  }
  const [items, counts] = await Promise.all([listInbox(user.id, { workspaceId }), unreadInboxCounts(user.id)]);
  const unread = items.filter((item) => item.unread).length;
  return Response.json({ items, unread, counts } satisfies InboxResponse);
});

/** Mark the whole inbox read, or archive all of it. Body: `InboxActionRequest`. */
export const PATCH = withApi(async (request: Request) => {
  const user = await requireUser();
  const { action, workspace } = ((await jsonBody(request)) ?? {}) as Partial<InboxActionRequest>;
  if (action !== "read-all" && action !== "archive-all") {
    throw new ApiError("`action` must be read-all or archive-all", 400);
  }
  if (workspace !== undefined && typeof workspace !== "string") {
    throw new ApiError("`workspace` must be a workspace's slug or id", 400);
  }
  const workspaceId = await only(workspace);
  return Response.json(
    action === "archive-all"
      ? { archived: await archiveInbox(user.id, workspaceId) }
      : { marked: await markInboxRead(user.id, workspaceId) }
  );
});
