// Accounts on this server (Settings → Registration). Server admins see every
// account, can make another one a server admin, and can delete one.
//
// Two invariants keep a server usable:
// - a server keeps at least one admin (the last one can't be demoted or
//   deleted, and nobody deletes their own account);
// - a workspace keeps at least one admin: deleting an admin promotes the
//   longest-standing remaining member. A workspace whose only member is
//   deleted goes with them, since nobody could open it again.
import { and, asc, count, desc, eq, inArray, or, sql } from "drizzle-orm";

import type { DeleteServerUserResponse, OAuthProvider, ServerUser } from "../lib/auth/types.ts";
import { isOAuthProvider } from "../lib/auth/types.ts";

import { db, isUuid, type Tx } from "./db/index.ts";
import {
  agents,
  files,
  oauthAccounts,
  sessions,
  tasks,
  type UserRow,
  users,
  workspaceMembers,
  workspaces,
} from "./db/schema.ts";
import { workspaceArtifactKeys } from "./builds.ts";
import { deleteStoredFiles } from "./files/store.ts";
import { transcriptStorageKeys } from "./transcripts.ts";
import { lockWorkspaceMembers } from "./workspaces-store.ts";

export class ServerUserError extends Error {
  readonly status: number;
  
  constructor(
    message: string,
    status: number
  ) {
    super(message);
    this.status = status;
    this.name = "ServerUserError";
  }
}

const toServerUser = (
  row: UserRow,
  providers: OAuthProvider[],
  workspaceCount: number
): ServerUser => ({
  id: row.id,
  email: row.email,
  name: row.name,
  avatarUrl: row.avatarUrl,
  serverAdmin: row.serverAdmin,
  createdAt: row.createdAt.toISOString(),
  workspaceCount,
  hasPassword: !!row.passwordHash,
  providers,
});

async function providersByUser(userIds: string[]): Promise<Map<string, OAuthProvider[]>> {
  const byUser = new Map<string, OAuthProvider[]>();
  if (!userIds.length) return byUser;
  const rows = await db()
    .select({ userId: oauthAccounts.userId, provider: oauthAccounts.provider })
    .from(oauthAccounts)
    .where(inArray(oauthAccounts.userId, userIds));
  for (const row of rows) {
    if (!isOAuthProvider(row.provider)) continue;
    byUser.set(row.userId, [...(byUser.get(row.userId) ?? []), row.provider]);
  }
  return byUser;
}

async function workspaceCountsByUser(userIds: string[]): Promise<Map<string, number>> {
  if (!userIds.length) return new Map();
  const rows = await db()
    .select({ userId: workspaceMembers.userId, workspaces: count() })
    .from(workspaceMembers)
    .where(inArray(workspaceMembers.userId, userIds))
    .groupBy(workspaceMembers.userId);
  return new Map(rows.map((row) => [row.userId, Number(row.workspaces)]));
}

/** Every account on the server, admins first, then by name. */
export async function listServerUsers(): Promise<ServerUser[]> {
  const rows = await db()
    .select()
    .from(users)
    .orderBy(desc(users.serverAdmin), asc(sql`lower(${users.name})`), asc(users.email));
  const ids = rows.map((row) => row.id);
  const [providers, workspaceCounts] = await Promise.all([
    providersByUser(ids),
    workspaceCountsByUser(ids),
  ]);
  return rows.map((row) =>
    toServerUser(row, providers.get(row.id) ?? [], workspaceCounts.get(row.id) ?? 0)
  );
}

/** One account, or null when the id is unknown. */
export async function serverUserById(id: string): Promise<ServerUser | null> {
  if (!isUuid(id)) return null;
  const [row] = await db().select().from(users).where(eq(users.id, id));
  if (!row) return null;
  const [providers, workspaceCounts] = await Promise.all([
    providersByUser([id]),
    workspaceCountsByUser([id]),
  ]);
  return toServerUser(row, providers.get(id) ?? [], workspaceCounts.get(id) ?? 0);
}

function bodyObject(body: unknown): Record<string, unknown> {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new ServerUserError("Invalid JSON body", 400);
  }
  return body as Record<string, unknown>;
}

function parseServerAdmin(value: unknown): boolean {
  if (typeof value !== "boolean") {
    throw new ServerUserError('"serverAdmin" must be true or false.', 400);
  }
  return value;
}

/**
 * Make an account a server admin, or take that away. A server keeps at least
 * one admin; demoting yourself is allowed while another admin remains.
 */
export async function updateServerAdmin(userId: string, body: unknown): Promise<ServerUser> {
  const serverAdmin = parseServerAdmin(bodyObject(body).serverAdmin);
  if (!isUuid(userId)) throw new ServerUserError("Account not found", 404);

  await db().transaction(async (tx) => {
    // Lock every admin first, in a stable order, so two admins can't be
    // demoted at the same time and leave the server without one.
    const admins = await tx
      .select({ id: users.id })
      .from(users)
      .where(eq(users.serverAdmin, true))
      .orderBy(asc(users.id));
    const [target] = await tx.select().from(users).where(eq(users.id, userId));
    if (!target) throw new ServerUserError("Account not found", 404);
    if (target.serverAdmin === serverAdmin) return;
    if (!serverAdmin && admins.length <= 1) {
      throw new ServerUserError(
        "A server needs at least one admin. Make someone else a server admin first.",
        409
      );
    }
    await tx
      .update(users)
      .set({ serverAdmin, updatedAt: new Date() })
      .where(eq(users.id, userId));
  });

  const updated = await serverUserById(userId);
  if (!updated) throw new ServerUserError("Account not found", 404);
  return updated;
}

type MemberRow = {
  userId: string;
  role: string;
  createdAt: Date;
  name: string;
  email: string;
};

const workspaceMembersOf = (tx: Tx, workspaceId: string): Promise<MemberRow[]> =>
  tx
    .select({
      userId: workspaceMembers.userId,
      role: workspaceMembers.role,
      createdAt: workspaceMembers.createdAt,
      name: users.name,
      email: users.email,
    })
    .from(workspaceMembers)
    .innerJoin(users, eq(users.id, workspaceMembers.userId))
    .where(eq(workspaceMembers.workspaceId, workspaceId))
    .orderBy(asc(workspaceMembers.createdAt), asc(workspaceMembers.userId));

/**
 * Delete a workspace with everything in it. Workspaces don't cascade to
 * sessions, agents or tasks, so those go first; the rest (inbox, credentials,
 * workflows, deploys, old invite rows) cascades.
 */
async function deleteWorkspaceRows(tx: Tx, workspaceId: string): Promise<void> {
  await tx.delete(sessions).where(eq(sessions.workspaceId, workspaceId));
  await tx.delete(tasks).where(eq(tasks.workspaceId, workspaceId));
  await tx.delete(agents).where(eq(agents.workspaceId, workspaceId));
  await tx.delete(workspaces).where(eq(workspaces.id, workspaceId));
}

/**
 * Delete an account and its sessions, files and inbox. The acting admin can't
 * delete their own account, and the last server admin can't be deleted.
 *
 * A workspace the account administered gets its longest-standing other member
 * as admin. A workspace where the account was the only member is deleted:
 * nobody could open it after the account is gone.
 */
export async function deleteServerUser(
  actorId: string,
  userId: string
): Promise<DeleteServerUserResponse> {
  if (!isUuid(userId)) throw new ServerUserError("Account not found", 404);

  const result = await db().transaction(async (tx) => {
    // Same lock order as updateServerAdmin: admins, then the account.
    await tx
      .select({ id: users.id })
      .from(users)
      .where(eq(users.serverAdmin, true))
      .orderBy(asc(users.id));
    const [target] = await tx.select().from(users).where(eq(users.id, userId));
    if (!target) throw new ServerUserError("Account not found", 404);
    if (target.id === actorId) {
      throw new ServerUserError(
        "You can't delete your own account. Ask another server admin to do it.",
        409
      );
    }
    if (target.serverAdmin) {
      const admins = await tx
        .select({ id: users.id })
        .from(users)
        .where(eq(users.serverAdmin, true));
      if (admins.length <= 1) {
        throw new ServerUserError(
          "A server needs at least one admin. Make someone else a server admin first.",
          409
        );
      }
    }

    const deletedWorkspaces: { id: string; name: string }[] = [];
    const promotedAdmins: DeleteServerUserResponse["promotedAdmins"] = [];

    const administered = await tx
      .select({ id: workspaces.id, name: workspaces.name })
      .from(workspaceMembers)
      .innerJoin(workspaces, eq(workspaces.id, workspaceMembers.workspaceId))
      .where(and(eq(workspaceMembers.userId, userId), eq(workspaceMembers.role, "admin")))
      .orderBy(asc(workspaces.id));
    // Take every workspace's member lock in a stable order before changing
    // roles or deleting, like the workspace member routes do.
    for (const workspace of administered) await lockWorkspaceMembers(tx, workspace.id);

    for (const workspace of administered) {
      const members = await workspaceMembersOf(tx, workspace.id);
      const others = members.filter((member) => member.userId !== userId);
      if (others.some((member) => member.role === "admin")) continue;
      if (!others.length) {
        deletedWorkspaces.push(workspace);
        continue;
      }
      const next = others[0];
      await tx
        .update(workspaceMembers)
        .set({ role: "admin" })
        .where(
          and(
            eq(workspaceMembers.workspaceId, workspace.id),
            eq(workspaceMembers.userId, next.userId)
          )
        );
      promotedAdmins.push({
        workspace: workspace.name,
        user: next.name || next.email,
      });
    }

    // A task's conversation belongs to the task, not to the member who
    // started its manager: keep it, and its
    // subagents' transcripts, with nobody to notify. A branch deploy belongs
    // to the workspace the same way.
    await tx
      .update(sessions)
      .set({ userId: null })
      .where(
        and(
          eq(sessions.userId, userId),
          or(
            eq(sessions.kind, "task"),
            eq(sessions.kind, "deploy"),
            and(
              eq(sessions.kind, "subagent"),
              sql`exists (select 1 from ${sessions} parent where parent.id = ${sessions.parentSessionId} and parent.kind = 'task')`
            )
          )
        )
      );

    // Storage doesn't cascade: read the keys of every file that goes with the
    // account, delete the rows, then the content once the transaction commits.
    const ownSessions = await tx
      .select({ id: sessions.id })
      .from(sessions)
      .where(eq(sessions.userId, userId));
    const fileKeys =
      ownSessions.length || deletedWorkspaces.length
        ? await tx
            .select({ key: files.storageKey })
            .from(files)
            .where(
              or(
                ...(ownSessions.length
                  ? [inArray(files.sessionId, ownSessions.map((session) => session.id))]
                  : []),
                ...(deletedWorkspaces.length
                  ? [inArray(files.workspaceId, deletedWorkspaces.map((workspace) => workspace.id))]
                  : [])
              )
            )
        : [];

    // Builds outlive their sessions, not their workspace.
    const artifactKeys = await workspaceArtifactKeys(
      tx,
      deletedWorkspaces.map((workspace) => workspace.id)
    );
    const transcriptKeys = await transcriptStorageKeys(tx, {
      sessionIds: ownSessions.map((session) => session.id),
      workspaceIds: deletedWorkspaces.map((workspace) => workspace.id),
    });

    for (const workspace of deletedWorkspaces) await deleteWorkspaceRows(tx, workspace.id);
    // Their sessions, files, inbox items, memberships and OAuth links cascade.
    await tx.delete(users).where(eq(users.id, userId));
    return {
      deletedWorkspaces: deletedWorkspaces.map((workspace) => workspace.name),
      promotedAdmins,
      fileKeys: [...fileKeys.map((file) => file.key), ...transcriptKeys, ...artifactKeys],
    };
  });

  await deleteStoredFiles(result.fileKeys);
  return {
    deletedWorkspaces: result.deletedWorkspaces,
    promotedAdmins: result.promotedAdmins,
  };
}
