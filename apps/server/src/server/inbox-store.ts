// The Inbox store. Every query is scoped to both the workspace and the user:
// two people in the same workspace never see each other's notifications.
// Rows are only ever written by the backend's producers
// (see `inbox-produce.ts`); there is no public create endpoint.
import { and, desc, eq, isNull, sql } from "drizzle-orm";

import type { AllInboxItem } from "../lib/inbox/all-inbox.ts";
import type { InboxItem, InboxKind } from "../lib/inbox/types.ts";

import { db, isUuid, type Tx } from "./db/index.ts";
import { type InboxItemRow, inboxItems, sessions, workspaceMembers, workspaces } from "./db/schema.ts";

const toInboxItem = (row: InboxItemRow): InboxItem => ({
  id: row.id,
  kind: row.kind as InboxKind,
  title: row.title,
  from: row.sender,
  preview: row.preview,
  body: row.body,
  when: row.createdAt.toISOString(),
  unread: row.unread,
  archivedAt: row.archivedAt?.toISOString(),
  sessionId: row.sessionId ?? undefined,
  actions: row.actions ?? undefined,
});

/** The item's session, when its workspace's member finds it in their own lists. */
const sessionListedFor = (userId: string) =>
  and(
    eq(sessions.id, inboxItems.sessionId),
    eq(sessions.userId, userId),
    eq(sessions.kind, "chat"),
    isNull(sessions.archivedAt)
  );

/**
 * This user's items in the workspace: the inbox itself, or — with
 * `{ archived: true }` — the items archiving moved out of it, most recently
 * archived first.
 */
export async function listInbox(
  workspaceId: string,
  userId: string,
  options: { archived?: boolean } = {}
): Promise<InboxItem[]> {
  const archived = options.archived ?? false;
  const rows = await db()
    .select({ item: inboxItems, sessionTitle: sessions.title })
    .from(inboxItems)
    .leftJoin(sessions, sessionListedFor(userId))
    .where(
      and(
        eq(inboxItems.workspaceId, workspaceId),
        eq(inboxItems.userId, userId),
        eq(inboxItems.archived, archived)
      )
    )
    .orderBy(
      ...(archived
        ? [desc(inboxItems.archivedAt), desc(inboxItems.id)]
        : [desc(inboxItems.createdAt), desc(inboxItems.id)])
    );
  return rows.map(({ item, sessionTitle }) => ({
    ...toInboxItem(item),
    ...(sessionTitle !== null && { sessionTitle }),
  }));
}

export async function unreadInboxCount(workspaceId: string, userId: string): Promise<number> {
  const rows = await db()
    .select({ id: inboxItems.id })
    .from(inboxItems)
    .where(
      and(
        eq(inboxItems.workspaceId, workspaceId),
        eq(inboxItems.userId, userId),
        eq(inboxItems.archived, false),
        eq(inboxItems.unread, true)
      )
    );
  return rows.length;
}

/** Mark one item read/unread. `null` if it is not this user's. */
export async function setInboxItemRead(
  id: string,
  workspaceId: string,
  userId: string,
  unread: boolean
): Promise<InboxItem | null> {
  if (!isUuid(id)) return null;
  const [row] = await db()
    .update(inboxItems)
    .set({ unread, updatedAt: new Date() })
    .where(
      and(
        eq(inboxItems.id, id),
        eq(inboxItems.workspaceId, workspaceId),
        eq(inboxItems.userId, userId)
      )
    )
    .returning();
  return row ? toInboxItem(row) : null;
}

/** Archive one item. `false` if it is not this user's. */
export async function archiveInboxItem(
  id: string,
  workspaceId: string,
  userId: string
): Promise<boolean> {
  if (!isUuid(id)) return false;
  const rows = await db()
    .update(inboxItems)
    .set({ archived: true, archivedAt: new Date(), unread: false, updatedAt: new Date() })
    .where(
      and(
        eq(inboxItems.id, id),
        eq(inboxItems.workspaceId, workspaceId),
        eq(inboxItems.userId, userId)
      )
    )
    .returning({ id: inboxItems.id });
  return rows.length > 0;
}

/** Restore one archived item to the inbox. `false` if it is not this user's. */
export async function unarchiveInboxItem(
  id: string,
  workspaceId: string,
  userId: string
): Promise<boolean> {
  if (!isUuid(id)) return false;
  const rows = await db()
    .update(inboxItems)
    .set({ archived: false, archivedAt: null, updatedAt: new Date() })
    .where(
      and(
        eq(inboxItems.id, id),
        eq(inboxItems.workspaceId, workspaceId),
        eq(inboxItems.userId, userId)
      )
    )
    .returning({ id: inboxItems.id });
  return rows.length > 0;
}

/** Archive every item still in this user's inbox. Returns how many left. */
export async function archiveAllInbox(workspaceId: string, userId: string): Promise<number> {
  const rows = await db()
    .update(inboxItems)
    .set({ archived: true, archivedAt: new Date(), unread: false, updatedAt: new Date() })
    .where(
      and(
        eq(inboxItems.workspaceId, workspaceId),
        eq(inboxItems.userId, userId),
        eq(inboxItems.archived, false)
      )
    )
    .returning({ id: inboxItems.id });
  return rows.length;
}

export async function markAllInboxRead(workspaceId: string, userId: string): Promise<number> {
  const rows = await db()
    .update(inboxItems)
    .set({ unread: false, updatedAt: new Date() })
    .where(
      and(
        eq(inboxItems.workspaceId, workspaceId),
        eq(inboxItems.userId, userId),
        eq(inboxItems.archived, false),
        eq(inboxItems.unread, true)
      )
    )
    .returning({ id: inboxItems.id });
  return rows.length;
}

// ---------------------------------------------------------------------------
// The account landing page's inbox: one user's items across every workspace
// they are a member of. Every query filters by `userId`
// too, so these functions can never return or change another account's item.
// ---------------------------------------------------------------------------

/** One item tagged with the workspace it came from. */
const toAllInboxItem = (
  row: InboxItemRow,
  workspace: { id: string; name: string; slug: string }
): AllInboxItem => ({ ...toInboxItem(row), workspace });

/**
 * Every inbox item of this user, across the workspaces they are still a member
 * of, each tagged with its workspace. The inbox by default; with
 * `{ archived: true }`, the archived items, most recently archived first.
 */
export async function listAllInbox(
  userId: string,
  options: { archived?: boolean } = {}
): Promise<AllInboxItem[]> {
  const archived = options.archived ?? false;
  const rows = await db()
    .select({
      item: inboxItems,
      workspaceId: workspaces.id,
      workspaceName: workspaces.name,
      workspaceSlug: workspaces.slug,
    })
    .from(inboxItems)
    .innerJoin(workspaces, eq(workspaces.id, inboxItems.workspaceId))
    .innerJoin(
      workspaceMembers,
      and(
        eq(workspaceMembers.workspaceId, inboxItems.workspaceId),
        eq(workspaceMembers.userId, userId)
      )
    )
    .where(and(eq(inboxItems.userId, userId), eq(inboxItems.archived, archived)))
    .orderBy(
      ...(archived
        ? [desc(inboxItems.archivedAt), desc(inboxItems.id)]
        : [desc(inboxItems.createdAt), desc(inboxItems.id)])
    );
  return rows.map(({ item, workspaceId, workspaceName, workspaceSlug }) =>
    toAllInboxItem(item, { id: workspaceId, name: workspaceName, slug: workspaceSlug })
  );
}

/** Unread, non-archived item counts by workspace id, for this user: every workspace they can open, 0 included. */
export async function unreadInboxCountsByWorkspace(
  userId: string
): Promise<Record<string, number>> {
  const rows = await db()
    .select({ workspaceId: workspaceMembers.workspaceId, total: sql<number>`count(${inboxItems.id})` })
    .from(workspaceMembers)
    .leftJoin(
      inboxItems,
      and(
        eq(inboxItems.workspaceId, workspaceMembers.workspaceId),
        eq(inboxItems.userId, userId),
        eq(inboxItems.archived, false),
        eq(inboxItems.unread, true)
      )
    )
    .where(eq(workspaceMembers.userId, userId))
    .groupBy(workspaceMembers.workspaceId);
  return Object.fromEntries(rows.map((row) => [row.workspaceId, row.total]));
}

/** Mark one item read/unread, wherever it is. `null` if it is not this user's. */
export async function setAllInboxItemRead(
  id: string,
  userId: string,
  unread: boolean
): Promise<AllInboxItem | null> {
  if (!isUuid(id)) return null;
  const [row] = await db()
    .update(inboxItems)
    .set({ unread, updatedAt: new Date() })
    .where(and(eq(inboxItems.id, id), eq(inboxItems.userId, userId)))
    .returning();
  if (!row) return null;
  const [workspace] = await db()
    .select({ id: workspaces.id, name: workspaces.name, slug: workspaces.slug })
    .from(workspaces)
    .where(eq(workspaces.id, row.workspaceId));
  return workspace ? toAllInboxItem(row, workspace) : null;
}

/** Archive one item, wherever it is. `false` if it is not this user's. */
export async function archiveAllInboxItem(id: string, userId: string): Promise<boolean> {
  if (!isUuid(id)) return false;
  const rows = await db()
    .update(inboxItems)
    .set({ archived: true, archivedAt: new Date(), unread: false, updatedAt: new Date() })
    .where(and(eq(inboxItems.id, id), eq(inboxItems.userId, userId)))
    .returning({ id: inboxItems.id });
  return rows.length > 0;
}

/** Restore one archived item to its workspace inbox, wherever it is. `false`
 *  if it is not this user's. */
export async function restoreAllInboxItem(id: string, userId: string): Promise<boolean> {
  if (!isUuid(id)) return false;
  const rows = await db()
    .update(inboxItems)
    .set({ archived: false, archivedAt: null, updatedAt: new Date() })
    .where(and(eq(inboxItems.id, id), eq(inboxItems.userId, userId)))
    .returning({ id: inboxItems.id });
  return rows.length > 0;
}

/** Mark every unread item of this user read, optionally only in one workspace.
 *  Returns how many changed. */
export async function markAllInboxReadAcrossWorkspaces(
  userId: string,
  workspaceId?: string
): Promise<number> {
  if (workspaceId !== undefined && !isUuid(workspaceId)) return 0;
  const rows = await db()
    .update(inboxItems)
    .set({ unread: false, updatedAt: new Date() })
    .where(
      workspaceId
        ? and(
            eq(inboxItems.userId, userId),
            eq(inboxItems.archived, false),
            eq(inboxItems.unread, true),
            eq(inboxItems.workspaceId, workspaceId)
          )
        : and(
            eq(inboxItems.userId, userId),
            eq(inboxItems.archived, false),
            eq(inboxItems.unread, true)
          )
    )
    .returning({ id: inboxItems.id });
  return rows.length;
}

/** Archive every item still in this user's inbox, optionally only one
 *  workspace's. Returns how many left. */
export async function archiveAllInboxAcrossWorkspaces(
  userId: string,
  workspaceId?: string
): Promise<number> {
  if (workspaceId !== undefined && !isUuid(workspaceId)) return 0;
  const rows = await db()
    .update(inboxItems)
    .set({ archived: true, archivedAt: new Date(), unread: false, updatedAt: new Date() })
    .where(
      workspaceId
        ? and(
            eq(inboxItems.userId, userId),
            eq(inboxItems.archived, false),
            eq(inboxItems.workspaceId, workspaceId)
          )
        : and(eq(inboxItems.userId, userId), eq(inboxItems.archived, false))
    )
    .returning({ id: inboxItems.id });
  return rows.length;
}

/** One inbox item a producer wants to create; `sessionId` links the item to
 *  the session it came from and `actions` names the buttons the detail view
 *  shows (see `inbox-screen.tsx`). */
export type NewInboxItem = {
  kind: InboxKind;
  title: string;
  /** Who or what produced it, e.g. "Manager agent". */
  sender: string;
  preview?: string;
  body?: string;
  sessionId?: string | null;
  actions?: string[] | null;
};

/** Create one item as part of `tx`. The caller has already resolved who it is
 *  for; the row is visible to that user only. */
export async function createInboxItemInTx(
  tx: Tx,
  workspaceId: string,
  userId: string,
  item: NewInboxItem
): Promise<InboxItem> {
  const [row] = await tx
    .insert(inboxItems)
    .values({
      workspaceId,
      userId,
      kind: item.kind,
      title: item.title,
      sender: item.sender,
      preview: item.preview ?? "",
      body: item.body ?? "",
      sessionId: item.sessionId ?? null,
      actions: item.actions ?? null,
    })
    .returning();
  return toInboxItem(row);
}
