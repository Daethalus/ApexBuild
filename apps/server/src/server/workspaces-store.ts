import { and, asc, eq, ilike, or, sql } from "drizzle-orm";

import {
  isWorkspaceAdmin,
  isWorkspaceRole,
  WORKSPACE_DESCRIPTION_LIMIT,
  WORKSPACE_NAME_LIMIT,
  WORKSPACE_SLUG_LIMIT,
  type Workspace,
  type WorkspaceInput,
  type WorkspaceMember,
  type WorkspaceMembership,
  type WorkspacePatch,
  type WorkspaceRole,
  type WorkspaceUser,
} from "../lib/workspaces/types.ts";

import { db, isUniqueViolation, isUuid, type Tx } from "./db/index.ts";
import { users, workspaceMembers, workspaces, workflows } from "./db/schema.ts";

export class WorkspaceError extends Error {
  readonly status: number;
  
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
    this.name = "WorkspaceError";
  }
}

/** Root path segments a workspace slug may never take: real routes live there. */
const RESERVED_SLUGS = [
  "api",
  "login",
  "register",
  "onboarding",
  "invite",
  // The consent page of MCP clients (`/oauth/authorize`).
  "oauth",
  "settings",
  "favicon.ico",
  // Account-level pages in the dashboard chrome (`/director`, `/knowledge`).
  "director",
  "knowledge",
];

const isReserved = (slug: string) => RESERVED_SLUGS.includes(slug);

/** A workspace's URL slug, taken from its name: lowercase, digits and dashes. */
export function workspaceSlug(name: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, WORKSPACE_SLUG_LIMIT)
    .replace(/-+$/g, "")
    .replace(/^-+/g, "");
  const slug = base || "workspace";
  return isReserved(slug) ? `${slug}-workspace` : slug;
}

/** The slug a new workspace gets: its name's, numbered when it's taken. */
async function uniqueSlug(tx: Tx, name: string): Promise<string> {
  const base = workspaceSlug(name);
  const taken = await tx
    .select({ slug: workspaces.slug })
    .from(workspaces)
    .where(sql`${workspaces.slug} = ${base} or ${workspaces.slug} like ${`${base}-%`}`);
  const used = new Set(taken.map((row) => row.slug));
  if (!used.has(base)) return base;
  for (let n = 2; ; n++) {
    const candidate = `${base}-${n}`;
    if (!used.has(candidate)) return candidate;
  }
}

// The commit author columns stay for the release still running; it is each
// user's now, so a workspace no longer shows one.
const toWorkspace = ({
  gitAuthorName: _name,
  gitAuthorEmail: _email,
  ...row
}: typeof workspaces.$inferSelect): Workspace => ({
  ...row,
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
});

export async function listWorkspaces(userId: string): Promise<WorkspaceMembership[]> {
  const rows = await db()
    .select({ workspace: workspaces, role: workspaceMembers.role })
    .from(workspaceMembers)
    .innerJoin(workspaces, eq(workspaces.id, workspaceMembers.workspaceId))
    .where(eq(workspaceMembers.userId, userId))
    .orderBy(asc(workspaces.createdAt), asc(workspaces.id));
  return rows.map(({ workspace, role }) => ({ ...toWorkspace(workspace), role }));
}

export async function getWorkspace(id: string): Promise<Workspace | null> {
  if (!isUuid(id)) return null;
  const [row] = await db().select().from(workspaces).where(eq(workspaces.id, id));
  return row ? toWorkspace(row) : null;
}

export async function getWorkspaceBySlug(slug: string): Promise<Workspace | null> {
  const [row] = await db().select().from(workspaces).where(eq(workspaces.slug, slug));
  return row ? toWorkspace(row) : null;
}

/**
 * The workspace a URL names: its slug, or its id. The id form keeps old links
 * and scripts working; the browser always navigates by slug.
 */
export async function resolveWorkspace(param: string): Promise<Workspace | null> {
  return isUuid(param) ? getWorkspace(param) : getWorkspaceBySlug(param);
}

/** The user's role in the workspace, or null when they are not a member. */
export async function workspaceRole(
  userId: string,
  workspaceId: string
): Promise<WorkspaceRole | null> {
  if (!isUuid(workspaceId)) return null;
  const [row] = await db()
    .select({ role: workspaceMembers.role })
    .from(workspaceMembers)
    .where(
      and(
        eq(workspaceMembers.workspaceId, workspaceId),
        eq(workspaceMembers.userId, userId)
      )
    );
  return row?.role ?? null;
}

/** Everyone who can open the workspace, admins first. */
export async function listWorkspaceMembers(workspaceId: string): Promise<WorkspaceMember[]> {
  const rows = await db()
    .select({
      userId: users.id,
      name: users.name,
      email: users.email,
      avatarUrl: users.avatarUrl,
      role: workspaceMembers.role,
      joinedAt: workspaceMembers.createdAt,
    })
    .from(workspaceMembers)
    .innerJoin(users, eq(users.id, workspaceMembers.userId))
    .where(eq(workspaceMembers.workspaceId, workspaceId))
    .orderBy(
      asc(workspaceMembers.role),
      asc(sql`lower(${users.name})`),
      asc(users.email)
    );
  return rows.map((row) => ({ ...row, joinedAt: row.joinedAt.toISOString() }));
}

/** `value` matched literally by LIKE/ILIKE (backslash is Postgres's default escape). */
const escapeLike = (value: string) => value.replace(/[\\%_]/g, "\\$&");

const USER_SEARCH_LIMIT = 10;
const USER_SEARCH_QUERY_LIMIT = 100;

/**
 * Accounts matching a name or email, leaving out everyone who is already a
 * member of the workspace. Admins only (the route checks that).
 */
export async function searchWorkspaceUsers(
  workspaceId: string,
  query: string,
  limit = USER_SEARCH_LIMIT
): Promise<WorkspaceUser[]> {
  const term = query
    .replaceAll("\u0000", "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, USER_SEARCH_QUERY_LIMIT);
  if (!term || !isUuid(workspaceId)) return [];
  const like = `%${escapeLike(term)}%`;
  return db()
    .select({
      id: users.id,
      name: users.name,
      email: users.email,
      avatarUrl: users.avatarUrl,
    })
    .from(users)
    .where(
      and(
        or(ilike(users.name, like), ilike(users.email, like)),
        sql`not exists (
          select 1 from ${workspaceMembers}
          where ${workspaceMembers.workspaceId} = ${workspaceId}
            and ${workspaceMembers.userId} = ${users.id}
        )`
      )
    )
    .orderBy(asc(sql`lower(${users.name})`), asc(users.email))
    .limit(Math.min(Math.max(1, limit), 25));
}

/**
 * The user's first workspace: the one settings redirects that need a concrete
 * workspace fall back to, and the anchor of the account's director sessions.
 * Never a stored choice: no workspace is remembered.
 */
export async function firstWorkspace(userId: string): Promise<WorkspaceMembership | null> {
  const [row] = await db()
    .select({ workspace: workspaces, role: workspaceMembers.role })
    .from(workspaceMembers)
    .innerJoin(workspaces, eq(workspaces.id, workspaceMembers.workspaceId))
    .where(eq(workspaceMembers.userId, userId))
    .orderBy(asc(workspaceMembers.createdAt), asc(workspaces.id))
    .limit(1);
  return row ? { ...toWorkspace(row.workspace), role: row.role } : null;
}

function parseName(name: unknown): string {
  if (typeof name !== "string") throw new WorkspaceError("Workspace name is required", 400);
  const normalized = name.replaceAll("\u0000", "").replace(/\s+/g, " ").trim();
  if (!normalized || normalized.length > WORKSPACE_NAME_LIMIT) {
    throw new WorkspaceError(`Workspace name must be between 1 and ${WORKSPACE_NAME_LIMIT} characters`, 400);
  }
  return normalized;
}

function parseDescription(description: unknown): string {
  if (typeof description !== "string" || description.length > WORKSPACE_DESCRIPTION_LIMIT) {
    throw new WorkspaceError(`Description must be at most ${WORKSPACE_DESCRIPTION_LIMIT} characters`, 400);
  }
  return description.replaceAll("\u0000", "").trim();
}

function bodyObject(body: unknown): Record<string, unknown> {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new WorkspaceError("Invalid JSON body", 400);
  }
  return body as Record<string, unknown>;
}

export function parseWorkspaceInput(body: unknown): WorkspaceInput {
  const { name, description = "" } = bodyObject(body);
  return { name: parseName(name), description: parseDescription(description) };
}

/** The fields a `PATCH` sets; the ones it leaves out keep their values. */
export function parseWorkspacePatch(body: unknown): WorkspacePatch {
  const raw = bodyObject(body);
  if (raw.gitAuthorName !== undefined || raw.gitAuthorEmail !== undefined) {
    // An older client: saying so beats dropping the change silently.
    throw new WorkspaceError(
      "The commit author is each person's own now, in every workspace: Settings → Git access (PUT /api/account/git-author).",
      400
    );
  }
  const patch: WorkspacePatch = {};
  if (raw.name !== undefined) patch.name = parseName(raw.name);
  if (raw.description !== undefined) patch.description = parseDescription(raw.description);
  if (raw.autoMerge !== undefined) {
    if (typeof raw.autoMerge !== "boolean") {
      throw new WorkspaceError("Auto-merge must be on or off", 400);
    }
    patch.autoMerge = raw.autoMerge;
  }
  return patch;
}

export async function createWorkspace(userId: string, body: unknown): Promise<WorkspaceMembership> {
  const input = parseWorkspaceInput(body);
  // Two creates can pick the same slug before either commits; the loser
  // retries with the winner's slug now taken.
  for (let attempt = 0; ; attempt++) {
    try {
      return await db().transaction(async (tx) => {
        const [row] = await tx
          .insert(workspaces)
          .values({ ...input, slug: await uniqueSlug(tx, input.name) })
          .returning();
        await tx.insert(workspaceMembers).values({
          workspaceId: row.id,
          userId,
          role: "admin",
        });
        return { ...toWorkspace(row), role: "admin" as const };
      });
    } catch (error) {
      if (attempt >= 2 || !isUniqueViolation(error)) throw error;
    }
  }
}

/**
 * Update workspace settings. Only admins may do this; everyone else gets the
 * same 404 as a missing workspace, so membership is not leaked.
 */
export async function updateWorkspace(
  userId: string,
  id: string,
  body: unknown
): Promise<WorkspaceMembership | null> {
  if (!isUuid(id)) return null;
  const role = await workspaceRole(userId, id);
  if (!role || !isWorkspaceAdmin(role)) return null;
  const [row] = await db().update(workspaces)
    .set({ ...parseWorkspacePatch(body), updatedAt: new Date() })
    .where(eq(workspaces.id, id)).returning();
  return row ? { ...toWorkspace(row), role } : null;
}

/**
 * Serialize changes to a workspace's members. Role changes, removals and
 * account deletions take it, so two of them can't leave the workspace without
 * an admin.
 */
export const lockWorkspaceMembers = (tx: Tx, workspaceId: string) =>
  tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`apex.workspace_members.${workspaceId}`}))`);

function parseMemberRole(value: unknown): WorkspaceRole {
  if (!isWorkspaceRole(value)) {
    throw new WorkspaceError('Role must be "admin" or "member".', 400);
  }
  return value;
}

async function readMember(tx: Tx, workspaceId: string, userId: string): Promise<WorkspaceMember> {
  const [row] = await tx
    .select({
      userId: users.id,
      name: users.name,
      email: users.email,
      avatarUrl: users.avatarUrl,
      role: workspaceMembers.role,
      joinedAt: workspaceMembers.createdAt,
    })
    .from(workspaceMembers)
    .innerJoin(users, eq(users.id, workspaceMembers.userId))
    .where(
      and(
        eq(workspaceMembers.workspaceId, workspaceId),
        eq(workspaceMembers.userId, userId)
      )
    );
  if (!row) throw new WorkspaceError("Member not found", 404);
  return { ...row, joinedAt: row.joinedAt.toISOString() };
}

/**
 * Change a member's role. The last admin of a workspace can't be demoted:
 * there would be no one left who can manage it.
 */
export async function updateWorkspaceMemberRole(
  workspaceId: string,
  memberId: string,
  body: unknown
): Promise<WorkspaceMember> {
  const role = parseMemberRole(bodyObject(body).role);
  return db().transaction(async (tx) => {
    await lockWorkspaceMembers(tx, workspaceId);
    const [current] = await tx
      .select({ role: workspaceMembers.role })
      .from(workspaceMembers)
      .where(
        and(
          eq(workspaceMembers.workspaceId, workspaceId),
          eq(workspaceMembers.userId, memberId)
        )
      );
    if (!current) throw new WorkspaceError("Member not found", 404);
    if (current.role === "admin" && role !== "admin") {
      const admins = await tx
        .select({ userId: workspaceMembers.userId })
        .from(workspaceMembers)
        .where(
          and(
            eq(workspaceMembers.workspaceId, workspaceId),
            eq(workspaceMembers.role, "admin")
          )
        );
      if (admins.length <= 1) {
        throw new WorkspaceError("A workspace needs at least one admin.", 409);
      }
    }
    await tx
      .update(workspaceMembers)
      .set({ role })
      .where(
        and(
          eq(workspaceMembers.workspaceId, workspaceId),
          eq(workspaceMembers.userId, memberId)
        )
      );
    return readMember(tx, workspaceId, memberId);
  });
}

/**
 * Add an existing account to the workspace. Admins only (the route checks
 * that). An account can be in a workspace once; adding it again is a 409.
 */
export async function addWorkspaceMember(
  workspaceId: string,
  body: unknown
): Promise<WorkspaceMember> {
  const raw = bodyObject(body);
  const userId = raw.userId;
  if (typeof userId !== "string" || !isUuid(userId)) {
    throw new WorkspaceError("Choose an account to add.", 400);
  }
  const role = raw.role === undefined ? "member" : parseMemberRole(raw.role);
  return db().transaction(async (tx) => {
    await lockWorkspaceMembers(tx, workspaceId);
    const [account] = await tx
      .select({ id: users.id })
      .from(users)
      .where(eq(users.id, userId));
    if (!account) throw new WorkspaceError("Account not found", 404);
    const [existing] = await tx
      .select({ userId: workspaceMembers.userId })
      .from(workspaceMembers)
      .where(
        and(
          eq(workspaceMembers.workspaceId, workspaceId),
          eq(workspaceMembers.userId, userId)
        )
      );
    if (existing) {
      throw new WorkspaceError("That account is already a member of this workspace.", 409);
    }
    await tx.insert(workspaceMembers).values({ workspaceId, userId, role });
    return readMember(tx, workspaceId, userId);
  });
}

/**
 * Remove a member. They keep the sessions and tasks they created, but lose
 * access to the workspace. The last admin can't be removed.
 */
export async function removeWorkspaceMember(
  workspaceId: string,
  memberId: string
): Promise<boolean> {
  return db().transaction(async (tx) => {
    await lockWorkspaceMembers(tx, workspaceId);
    const [current] = await tx
      .select({ role: workspaceMembers.role })
      .from(workspaceMembers)
      .where(
        and(
          eq(workspaceMembers.workspaceId, workspaceId),
          eq(workspaceMembers.userId, memberId)
        )
      );
    if (!current) return false;
    if (current.role === "admin") {
      const admins = await tx
        .select({ userId: workspaceMembers.userId })
        .from(workspaceMembers)
        .where(
          and(
            eq(workspaceMembers.workspaceId, workspaceId),
            eq(workspaceMembers.role, "admin")
          )
        );
      if (admins.length <= 1) {
        throw new WorkspaceError("A workspace needs at least one admin.", 409);
      }
    }
    await tx
      .delete(workspaceMembers)
      .where(
        and(
          eq(workspaceMembers.workspaceId, workspaceId),
          eq(workspaceMembers.userId, memberId)
        )
      );
    // A workflow handed to this member can no longer be accepted by them.
    await tx
      .update(workflows)
      .set({ handoverToId: null, handoverRequestedAt: null })
      .where(
        and(
          eq(workflows.workspaceId, workspaceId),
          eq(workflows.handoverToId, memberId)
        )
      );
    return true;
  });
}
