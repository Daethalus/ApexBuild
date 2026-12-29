// The Inbox store. A user has one inbox, with the items of every workspace they
// can open. Every query goes through `itemsOf`: two people in the same workspace
// never see each other's notifications, and nobody those of a workspace they left.
// Rows are only ever written by the backend's producers
// (see `inbox-produce.ts`); there is no public create endpoint.
import { and, desc, eq, inArray, isNull, type SQL, sql } from "drizzle-orm";

import type { WorkspaceRef } from "@apex/protocol/sessions";

import type { InboxItem, InboxKind } from "../lib/inbox/types.ts";

import { db, isUuid, type Tx } from "./db/index.ts";
import { type InboxItemRow, inboxItems, sessions, workspaceMembers, workspaces } from "./db/schema.ts";

/** This user's items of the workspaces they can open, or of `workspaceId` only. */
const itemsOf = (userId: string, workspaceId?: string) =>
  and(
    eq(inboxItems.userId, userId),
    inArray(
      inboxItems.workspaceId,
      db()
        .select({ id: workspaceMembers.workspaceId })
        .from(workspaceMembers)
        .where(eq(workspaceMembers.userId, userId))
    ),
    workspaceId === undefined ? undefined : eq(inboxItems.workspaceId, workspaceId)
  );

/** The item's session, when its workspace's member finds it in their own lists. */
const sessionListedFor = (userId: string) =>
  and(
    eq(sessions.id, inboxItems.sessionId),
    eq(sessions.userId, userId),
    eq(sessions.kind, "chat"),
    isNull(sessions.archivedAt)
  );

const toInboxItem = (row: InboxItemRow, workspace: WorkspaceRef, sessionTitle: string | null): InboxItem => ({
  id: row.id,
  kind: row.kind as InboxKind,
  title: row.title,
  from: row.sender,
  preview: row.preview,
  body: row.body,
  when: row.createdAt.toISOString(),
  unread: row.unread,
  archivedAt: row.archivedAt?.toISOString(),
  workspace,
  sessionId: row.sessionId ?? undefined,
  sessionTitle: sessionTitle ?? undefined,
  actions: row.actions ?? undefined,
});

async function readItems(userId: string, where: SQL | undefined, ...order: SQL[]): Promise<InboxItem[]> {
  const rows = await db()
    .select({
      item: inboxItems,
      workspace: { id: workspaces.id, name: workspaces.name, slug: workspaces.slug },
      sessionTitle: sessions.title,
    })
    .from(inboxItems)
    .innerJoin(workspaces, eq(workspaces.id, inboxItems.workspaceId))
    .leftJoin(sessions, sessionListedFor(userId))
    .where(where)
    .orderBy(...order);
  return rows.map(({ item, workspace, sessionTitle }) => toInboxItem(item, workspace, sessionTitle));
}

/**
 * This user's inbox, newest first, or — with `{ archived: true }` — the items
 * archiving moved out of it, most recently archived first. With `workspaceId`,
 * only that workspace's.
 */
export async function listInbox(
  userId: string,
  { workspaceId, archived = false }: { workspaceId?: string; archived?: boolean } = {}
): Promise<InboxItem[]> {
  return readItems(
    userId,
    and(itemsOf(userId, workspaceId), eq(inboxItems.archived, archived)),
    desc(archived ? inboxItems.archivedAt : inboxItems.createdAt),
    desc(inboxItems.id)
  );
}

/** Unread, non-archived item counts by workspace id, for this user: every workspace they can open, 0 included. */
export async function unreadInboxCounts(userId: string): Promise<Record<string, number>> {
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

/** Change the items `where` names. Returns how many there were. */
async function updateItems(
  values: Partial<Pick<InboxItemRow, "unread" | "archived" | "archivedAt">>,
  where: SQL | undefined
): Promise<number> {
  const rows = await db()
    .update(inboxItems)
    .set({ ...values, updatedAt: new Date() })
    .where(where)
    .returning({ id: inboxItems.id });
  return rows.length;
}

const archivedNow = () => ({ archived: true, archivedAt: new Date(), unread: false });

/** Mark one item read/unread. `null` if it is not this user's. */
export async function setInboxItemRead(id: string, userId: string, unread: boolean): Promise<InboxItem | null> {
  if (!isUuid(id)) return null;
  const where = and(itemsOf(userId), eq(inboxItems.id, id));
  await updateItems({ unread }, where);
  const [item] = await readItems(userId, where);
  return item ?? null;
}

/** Archive one item. `false` if it is not this user's. */
export async function archiveInboxItem(id: string, userId: string): Promise<boolean> {
  if (!isUuid(id)) return false;
  return (await updateItems(archivedNow(), and(itemsOf(userId), eq(inboxItems.id, id)))) > 0;
}

/** Restore one archived item to the inbox. `false` if it is not this user's. */
export async function restoreInboxItem(id: string, userId: string): Promise<boolean> {
  if (!isUuid(id)) return false;
  const values = { archived: false, archivedAt: null };
  return (await updateItems(values, and(itemsOf(userId), eq(inboxItems.id, id)))) > 0;
}

/** Mark every unread item read, optionally only one workspace's. Returns how many changed. */
export async function markInboxRead(userId: string, workspaceId?: string): Promise<number> {
  return updateItems(
    { unread: false },
    and(itemsOf(userId, workspaceId), eq(inboxItems.archived, false), eq(inboxItems.unread, true))
  );
}

/** Archive every item still in the inbox, optionally only one workspace's. Returns how many left. */
export async function archiveInbox(userId: string, workspaceId?: string): Promise<number> {
  return updateItems(archivedNow(), and(itemsOf(userId, workspaceId), eq(inboxItems.archived, false)));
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
): Promise<InboxItemRow> {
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
  return row;
}
