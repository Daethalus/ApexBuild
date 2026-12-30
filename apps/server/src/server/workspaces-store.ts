import { and, asc, eq, inArray, isNull, or, sql } from "drizzle-orm";

import {
  isWorkspaceAdmin,
  WORKSPACE_DESCRIPTION_LIMIT,
  WORKSPACE_NAME_LIMIT,
  WORKSPACE_SLUG_LIMIT,
  type Workspace,
  type WorkspaceInput,
  type WorkspaceMember,
  type WorkspaceMembership,
  type WorkspacePatch,
  type WorkspaceRole,
} from "../lib/workspaces/types.ts";

import { db, isUniqueViolation, isUuid, type Tx } from "./db/index.ts";
import { externalWorkers, organizations, users, workspaceMembers, workspaces } from "./db/schema.ts";
import {
  defaultOrganization,
  organizationRole,
  syncWorkspaceAccess,
} from "./organizations-store.ts";
import { signal } from "./signals.ts";
import { BUILT_IN_WORKER } from "./worker-token.ts";

export class WorkspaceError extends Error {
  readonly status: number;
  
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
    this.name = "WorkspaceError";
  }
}

/**
 * Root path segments a workspace slug may never take: the server's own paths
 * and the web app's account pages live there. `tests/reserved-slugs.test.ts`
 * compares the list with the real routes.
 */
export const RESERVED_SLUGS: readonly string[] = [
  // The server (`http/app.ts`), and the web app's files.
  "api",
  "mcp",
  "assets",
  "index.html",
  "favicon.ico",
  // Signing in.
  "login",
  "register",
  "onboarding",
  "invite",
  // The consent page of MCP clients (`/oauth/authorize`).
  "oauth",
  // The account's pages.
  "sessions",
  "tasks",
  "inbox",
  "knowledge",
  "director",
  "settings",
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

const toWorkspace = (row: typeof workspaces.$inferSelect): Workspace => ({
  ...row,
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
});

/** The user's workspaces, with their role in each and the organization that owns it. */
const memberships = (conn: Tx | ReturnType<typeof db>) =>
  conn
    .select({
      workspace: workspaces,
      role: workspaceMembers.role,
      organization: { id: organizations.id, name: organizations.name },
    })
    .from(workspaceMembers)
    .innerJoin(workspaces, eq(workspaces.id, workspaceMembers.workspaceId))
    .innerJoin(organizations, eq(organizations.id, workspaces.organizationId))
    .$dynamic();

type MembershipRow = Awaited<ReturnType<typeof memberships>>[number];

const toMembership = ({ workspace, ...rest }: MembershipRow): WorkspaceMembership => ({
  ...toWorkspace(workspace),
  ...rest,
});

/** Every workspace of the user's organizations. */
export async function listWorkspaces(userId: string): Promise<WorkspaceMembership[]> {
  const rows = await memberships(db())
    .where(eq(workspaceMembers.userId, userId))
    .orderBy(asc(workspaces.createdAt), asc(workspaces.id));
  return rows.map(toMembership);
}

/** One workspace as the user sees it, or null when they can't open it. */
async function readMembership(
  tx: Tx,
  userId: string,
  workspaceId: string
): Promise<WorkspaceMembership | null> {
  const [row] = await memberships(tx).where(
    and(eq(workspaceMembers.userId, userId), eq(workspaceMembers.workspaceId, workspaceId))
  );
  return row ? toMembership(row) : null;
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

/**
 * The user's first workspace: the one settings redirects that need a concrete
 * workspace fall back to, and the anchor of the account's director sessions.
 * Never a stored choice: no workspace is remembered.
 */
export async function firstWorkspace(
  userId: string,
  conn: Tx | ReturnType<typeof db> = db()
): Promise<WorkspaceMembership | null> {
  const [row] = await memberships(conn)
    .where(eq(workspaceMembers.userId, userId))
    .orderBy(asc(workspaceMembers.createdAt), asc(workspaces.id))
    .limit(1);
  return row ? toMembership(row) : null;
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

function parseOrganizationId(value: unknown): string {
  if (!isUuid(value)) throw new WorkspaceError("Choose one of your organizations.", 400);
  return value;
}

/** The only workers that take the workspace's work; null for any. Whether they exist, `assertWorkers` checks. */
function parseWorkers(value: unknown): string[] | null {
  if (value === null) return null;
  if (!Array.isArray(value) || !value.every((name) => typeof name === "string")) {
    throw new WorkspaceError("Workers must be a list of names, or null for any worker.", 400);
  }
  if (!value.length) throw new WorkspaceError("Choose at least one worker, or let any worker take the work.", 400);
  return [...new Set(value as string[])].sort();
}

export function parseWorkspaceInput(body: unknown): WorkspaceInput {
  const { name, description = "", organizationId } = bodyObject(body);
  return {
    name: parseName(name),
    description: parseDescription(description),
    ...(organizationId !== undefined && { organizationId: parseOrganizationId(organizationId) }),
  };
}

/** The fields a `PATCH` sets; the ones it leaves out keep their values. */
export function parseWorkspacePatch(body: unknown): WorkspacePatch {
  const raw = bodyObject(body);
  const patch: WorkspacePatch = {};
  if (raw.name !== undefined) patch.name = parseName(raw.name);
  if (raw.description !== undefined) patch.description = parseDescription(raw.description);
  if (raw.autoMerge !== undefined) {
    if (typeof raw.autoMerge !== "boolean") {
      throw new WorkspaceError("Auto-merge must be on or off", 400);
    }
    patch.autoMerge = raw.autoMerge;
  }
  if (raw.waitForCi !== undefined) {
    if (typeof raw.waitForCi !== "boolean") {
      throw new WorkspaceError("Waiting for GitHub Actions must be on or off", 400);
    }
    patch.waitForCi = raw.waitForCi;
  }
  if (raw.workers !== undefined) patch.workers = parseWorkers(raw.workers);
  if (raw.organizationId !== undefined) {
    patch.organizationId = parseOrganizationId(raw.organizationId);
  }
  return patch;
}

/** Refuse unless the user administers the organization: only its admins put workspaces in it. */
async function assertOrganizationAdmin(tx: Tx, userId: string, organizationId: string) {
  const role = await organizationRole(tx, userId, organizationId);
  // The same answer for an unknown one, so ids can't be probed.
  if (!role) throw new WorkspaceError("Organization not found", 404);
  if (!isWorkspaceAdmin(role)) {
    throw new WorkspaceError("Only the organization's admins can add workspaces to it.", 403);
  }
}

/**
 * Create a workspace in one of the user's organizations: the one named, or
 * their own. Everyone in it can open the workspace.
 */
export async function createWorkspace(userId: string, body: unknown): Promise<WorkspaceMembership> {
  const { organizationId: chosen, ...input } = parseWorkspaceInput(body);
  // Two creates can pick the same slug before either commits; the loser
  // retries with the winner's slug now taken.
  for (let attempt = 0; ; attempt++) {
    try {
      return await db().transaction(async (tx) => {
        const organizationId = chosen ?? (await defaultOrganization(tx, userId));
        await assertOrganizationAdmin(tx, userId, organizationId);
        const [row] = await tx
          .insert(workspaces)
          .values({ ...input, organizationId, slug: await uniqueSlug(tx, input.name) })
          .returning({ id: workspaces.id });
        await syncWorkspaceAccess(tx, organizationId, row.id);
        return (await readMembership(tx, userId, row.id))!;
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
  const { organizationId, ...patch } = parseWorkspacePatch(body);
  return db().transaction(async (tx) => {
    if (organizationId) await moveWorkspace(tx, userId, id, organizationId);
    if (patch.workers) await assertWorkers(tx, id, patch.workers);
    // What it has queued may be another worker's to take now.
    if (patch.workers !== undefined) await signal(tx, { topic: "dispatch", type: "workers" });
    await tx
      .update(workspaces)
      .set({ ...patch, updatedAt: new Date() })
      .where(eq(workspaces.id, id));
    return readMembership(tx, userId, id);
  });
}

/**
 * Refuse a worker that isn't there for the workspace. One it chose before may
 * stay: it can have been removed or given to another organization since.
 */
async function assertWorkers(tx: Tx, workspaceId: string, chosen: string[]) {
  const [workspace] = await tx
    .select({ organizationId: workspaces.organizationId, workers: workspaces.workers })
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId));
  // Deleted a moment ago: there is nothing left to save.
  if (!workspace) return;
  const found = await tx
    .select({ id: externalWorkers.id })
    .from(externalWorkers)
    .where(
      and(
        inArray(externalWorkers.id, chosen),
        or(isNull(externalWorkers.organizationId), eq(externalWorkers.organizationId, workspace.organizationId))
      )
    );
  const known = new Set([BUILT_IN_WORKER, ...found.map(({ id }) => id), ...(workspace.workers ?? [])]);
  const unknown = chosen.find((name) => !known.has(name));
  if (unknown !== undefined) {
    throw new WorkspaceError(`There is no worker "${unknown.slice(0, 64)}" for this workspace.`, 400);
  }
}

/**
 * Move a workspace to another organization. The user administers both. Who can
 * open it follows: everyone in the new organization, nobody who is only in the
 * old one. Runs already claimed go on where they are; the next ones go to the
 * workers of the new organization.
 */
async function moveWorkspace(
  tx: Tx,
  userId: string,
  workspaceId: string,
  organizationId: string
): Promise<void> {
  const [workspace] = await tx
    .select({ from: workspaces.organizationId })
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId));
  if (!workspace || workspace.from === organizationId) return;
  if ((await organizationRole(tx, userId, workspace.from)) !== "admin") {
    throw new WorkspaceError("Only workspace admins can do that", 403);
  }
  await assertOrganizationAdmin(tx, userId, organizationId);
  await tx.update(workspaces).set({ organizationId }).where(eq(workspaces.id, workspaceId));
  await syncWorkspaceAccess(tx, organizationId, workspaceId);
  // What it has queued may be another worker's to take now.
  await signal(tx, { topic: "dispatch", type: "workers" });
}
