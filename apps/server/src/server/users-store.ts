// Accounts on this server (Settings → Registration). Server admins see every
// account, can make another one a server admin, and can delete one.
//
// Two invariants keep a server usable:
// - a server keeps at least one admin (the last one can't be demoted or
//   deleted, and nobody deletes their own account);
// - an organization keeps at least one admin: deleting an admin promotes the
//   longest-standing remaining member. An organization whose only member is
//   deleted goes with them, workspaces included, since nobody could open them
//   again.
import { and, asc, count, desc, eq, inArray, or, sql } from "drizzle-orm";

import type { DeleteServerUserResponse, OAuthProvider, ServerUser } from "../lib/auth/types.ts";
import { isOAuthProvider } from "../lib/auth/types.ts";

import { db, isUuid, type Tx } from "./db/index.ts";
import {
  agents,
  files,
  oauthAccounts,
  organizationMembers,
  organizations,
  sessions,
  tasks,
  type UserRow,
  users,
  workspaceMembers,
  workspaces,
} from "./db/schema.ts";
import { deleteStoredFiles } from "./files/store.ts";
import { syncWorkspaceAccess } from "./organizations-store.ts";
import { signal } from "./signals.ts";
import { workerOf } from "./worker-organizations.ts";
import { transcriptStorageKeys } from "./transcripts.ts";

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

const organizationMembersOf = (tx: Tx, organizationId: string): Promise<MemberRow[]> =>
  tx
    .select({
      userId: organizationMembers.userId,
      role: organizationMembers.role,
      createdAt: organizationMembers.createdAt,
      name: users.name,
      email: users.email,
    })
    .from(organizationMembers)
    .innerJoin(users, eq(users.id, organizationMembers.userId))
    .where(eq(organizationMembers.organizationId, organizationId))
    .orderBy(asc(organizationMembers.createdAt), asc(organizationMembers.userId));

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
 * An organization the account administered gets its longest-standing other
 * member as admin, unless it has another. One where the account was the only
 * member is deleted with its workspaces: nobody could open them after the
 * account is gone. That waits until its workers are given to another
 * organization, so a dedicated worker never turns public by itself.
 */
export async function deleteServerUser(
  actorId: string,
  userId: string
): Promise<DeleteServerUserResponse> {
  if (!isUuid(userId)) throw new ServerUserError("Account not found", 404);

  const result = await db().transaction(async (tx) => {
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

    const deletedOrganizations: string[] = [];
    const promotedAdmins: DeleteServerUserResponse["promotedAdmins"] = [];

    const administered = await tx
      .select({ id: organizations.id, name: organizations.name })
      .from(organizationMembers)
      .innerJoin(organizations, eq(organizations.id, organizationMembers.organizationId))
      .where(and(eq(organizationMembers.userId, userId), eq(organizationMembers.role, "admin")))
      .orderBy(asc(organizations.id));

    for (const organization of administered) {
      const members = await organizationMembersOf(tx, organization.id);
      const others = members.filter((member) => member.userId !== userId);
      if (others.some((member) => member.role === "admin")) continue;
      if (!others.length) {
        deletedOrganizations.push(organization.id);
        continue;
      }
      const next = others[0];
      await tx
        .update(organizationMembers)
        .set({ role: "admin" })
        .where(
          and(
            eq(organizationMembers.organizationId, organization.id),
            eq(organizationMembers.userId, next.userId)
          )
        );
      await syncWorkspaceAccess(tx, organization.id);
      promotedAdmins.push({
        organization: organization.name,
        user: next.name || next.email,
      });
    }

    const assigned = await workerOf(tx, deletedOrganizations);
    if (assigned) {
      throw new ServerUserError(
        `The worker ${assigned} belongs to an organization only this account is in. Give it to another one first, in Server settings → Workers.`,
        409
      );
    }
    const deletedWorkspaces = deletedOrganizations.length
      ? await tx
          .select({ id: workspaces.id, name: workspaces.name })
          .from(workspaces)
          .where(inArray(workspaces.organizationId, deletedOrganizations))
          .orderBy(asc(workspaces.createdAt), asc(workspaces.id))
      : [];

    // A task's conversation belongs to the task, not to the member who
    // started its manager: keep it, and its
    // subagents' transcripts, with nobody to notify.
    await tx
      .update(sessions)
      .set({ userId: null })
      .where(
        and(
          eq(sessions.userId, userId),
          or(
            eq(sessions.kind, "task"),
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

    const transcriptKeys = await transcriptStorageKeys(tx, {
      sessionIds: ownSessions.map((session) => session.id),
      workspaceIds: deletedWorkspaces.map((workspace) => workspace.id),
    });

    for (const workspace of deletedWorkspaces) await deleteWorkspaceRows(tx, workspace.id);
    if (deletedOrganizations.length) {
      await tx.delete(organizations).where(inArray(organizations.id, deletedOrganizations));
    }
    await signal(tx, { topic: `access:${userId}`, type: "access" });
    // Their sessions, files, inbox items, memberships and OAuth links cascade.
    await tx.delete(users).where(eq(users.id, userId));
    return {
      deletedWorkspaces: deletedWorkspaces.map((workspace) => workspace.name),
      promotedAdmins,
      fileKeys: [...fileKeys.map((file) => file.key), ...transcriptKeys],
    };
  });

  await deleteStoredFiles(result.fileKeys);
  return {
    deletedWorkspaces: result.deletedWorkspaces,
    promotedAdmins: result.promotedAdmins,
  };
}
