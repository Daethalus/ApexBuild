// Request-time authorization for API route handlers.
//
// `withApi` turns `ApiError` (and the auth stores' errors) into JSON responses.
// Every route that reads or writes a user's data goes through `requireUser`,
// and every workspace route names its workspace in the URL and goes through
// `requireWorkspace` or `requireWorkspaceAdmin`. A session or task is named by
// its id alone and goes through `requireSession` or `requireTask`. Nothing is
// stored: there is no "current workspace" anywhere, frontend or backend.

import { and, eq } from "drizzle-orm";

import type { WorkspaceRef } from "@apex/protocol/sessions";

import type { AuthUser } from "../lib/auth/types.ts";
import type { OrganizationMembership } from "../lib/organizations/types.ts";
import { isWorkspaceAdmin, type Workspace, type WorkspaceRole } from "../lib/workspaces/types.ts";

import { AuthError, getAuthUser } from "./auth-store.ts";
import { db, isUuid } from "./db/index.ts";
import { type SessionRow, runs, sessions, tasks, workspaceMembers, workspaces } from "./db/schema.ts";
import { OrganizationError, organizationMembership } from "./organizations-store.ts";
import { getRequestUser } from "./request-auth.ts";
import { readableBy } from "./session-access.ts";
import { resolveWorkspace, workspaceRole } from "./workspaces-store.ts";

export class ApiError extends Error {
  readonly status: number;
  
  constructor(
    message: string,
    status: number
  ) {
    super(message);
    this.status = status;
    this.name = "ApiError";
  }
}

/** The signed-in user, or a 401. Accepts the browser session, an API key or an MCP client's access token. */
export async function requireUser(): Promise<AuthUser> {
  const user = await getRequestUser();
  if (!user) throw new ApiError("Sign in to continue", 401);
  return user;
}

/**
 * The signed-in user of the browser session, or a 401. The password, API-key
 * and connected-app routes use this instead of `requireUser`, so a leaked key
 * or token can't change the password or create further ones to keep access.
 */
export async function requireBrowserUser(): Promise<AuthUser> {
  const user = await getAuthUser();
  if (!user) throw new ApiError("Sign in to continue", 401);
  return user;
}

/** Whether `user` made this request from their browser session, not with a token. */
export async function isBrowserRequest(user: AuthUser): Promise<boolean> {
  return (await getAuthUser())?.id === user.id;
}

/** The signed-in user, or 401/403 when they aren't a server admin. */
export async function requireServerAdmin(): Promise<AuthUser> {
  const user = await requireUser();
  if (!user.serverAdmin) throw new ApiError("Only server admins can do that", 403);
  return user;
}

/** The workspace a URL segment names (its slug, or its id). Null when unknown. */
export async function urlWorkspace(param: string) {
  return resolveWorkspace(param);
}

/** What a workspace guard hands back: the user, the workspace it resolved,
 * its id (what the stores want), and the user's role in it. */
export type WorkspaceAccess = {
  user: AuthUser;
  workspace: Workspace;
  workspaceId: string;
  role: WorkspaceRole;
};

/**
 * The workspace a URL names and the signed-in user's role in it, or 401/404:
 * one they can't open looks like one that doesn't exist. `param` is the URL's workspace segment: the slug the browser
 * navigates by, or the workspace's id.
 */
export async function requireWorkspace(param: string): Promise<WorkspaceAccess> {
  const user = await requireUser();
  const workspace = await urlWorkspace(param);
  if (!workspace) throw new ApiError("Workspace not found", 404);
  const role = await workspaceRole(user.id, workspace.id);
  if (!role) throw new ApiError("Workspace not found", 404);
  return { user, workspace, workspaceId: workspace.id, role };
}

/** Like `requireWorkspace`, but the caller needs admin rights too. */
export async function requireWorkspaceAdmin(param: string): Promise<WorkspaceAccess> {
  const access = await requireWorkspace(param);
  if (!isWorkspaceAdmin(access.role)) {
    throw new ApiError("Only workspace admins can do that", 403);
  }
  return access;
}

/** What the session guard hands back. */
export type SessionAccess = {
  user: AuthUser;
  /** The session's id. */
  id: string;
  kind: SessionRow["kind"];
  /** The workspace it belongs to, to show. Null for a director session. */
  workspace: WorkspaceRef | null;
  /** `sessions.workspace_id`, which the stores want. For a director session it is only its anchor: never show it. */
  workspaceId: string | null;
};

const workspaceRef = { id: workspaces.id, name: workspaces.name, slug: workspaces.slug };

/**
 * The session `id` names if the user may read it now, else null: a member of
 * its workspace whom `readableBy` lets in, or the owner of a director session,
 * whatever became of its anchor workspace.
 */
export async function readableSession(userId: string, id: string): Promise<Omit<SessionAccess, "user"> | null> {
  if (!isUuid(id)) return null;
  const [row] = await db()
    .select({
      id: sessions.id,
      kind: sessions.kind,
      workspaceId: sessions.workspaceId,
      workspace: workspaceRef,
      role: workspaceMembers.role,
    })
    .from(sessions)
    .leftJoin(workspaces, eq(workspaces.id, sessions.workspaceId))
    .leftJoin(
      workspaceMembers,
      and(eq(workspaceMembers.workspaceId, sessions.workspaceId), eq(workspaceMembers.userId, userId))
    )
    .where(and(eq(sessions.id, id), readableBy(userId)));
  if (!row || (row.kind !== "director" && !row.role)) return null;
  return {
    id: row.id,
    kind: row.kind,
    workspace: row.kind === "director" ? null : row.workspace,
    workspaceId: row.workspaceId,
  };
}

/**
 * The session `id` names, for someone who may read it now, or the 404 of an id
 * that doesn't exist. Who may write is still up to the stores (`writableBy`).
 */
export async function requireSession(id: string): Promise<SessionAccess> {
  const user = await requireUser();
  const session = await readableSession(user.id, id);
  if (!session) throw new ApiError("Session not found", 404);
  return { user, ...session };
}

/** The session of the run `id` names, by the rules of `requireSession`. */
export async function requireRunSession(id: string): Promise<SessionAccess> {
  const user = await requireUser();
  const [run] = await db().select({ sessionId: runs.sessionId }).from(runs).where(eq(runs.id, id));
  const session = run && (await readableSession(user.id, run.sessionId));
  if (!session) throw new ApiError("Run not found", 404);
  return { user, ...session };
}

/** What the task guard hands back. */
export type TaskAccess = {
  user: AuthUser;
  /** The task's id. */
  id: string;
  workspace: WorkspaceRef;
  workspaceId: string;
};

/**
 * The task `id` names, for a member of its workspace, or the 404 of an id
 * that doesn't exist.
 */
export async function requireTask(id: string): Promise<TaskAccess> {
  const user = await requireUser();
  const [row] = isUuid(id)
    ? await db()
        .select({ id: tasks.id, workspace: workspaceRef })
        .from(tasks)
        .innerJoin(workspaces, eq(workspaces.id, tasks.workspaceId))
        .innerJoin(
          workspaceMembers,
          and(eq(workspaceMembers.workspaceId, tasks.workspaceId), eq(workspaceMembers.userId, user.id))
        )
        .where(eq(tasks.id, id))
    : [];
  if (!row) throw new ApiError("Task not found", 404);
  return { user, ...row, workspaceId: row.workspace.id };
}

/** What an organization guard hands back: the user, and the organization with their role in it. */
export type OrganizationAccess = { user: AuthUser; organization: OrganizationMembership };

/**
 * The organization a URL names by id, for one of its members, or 401/404. An
 * organization the user isn't in looks like one that doesn't exist.
 */
export async function requireOrganization(id: string): Promise<OrganizationAccess> {
  const user = await requireUser();
  const organization = await organizationMembership(user.id, id);
  if (!organization) throw new ApiError("Organization not found", 404);
  return { user, organization };
}

/** Like `requireOrganization`, but the caller needs admin rights too. */
export async function requireOrganizationAdmin(id: string): Promise<OrganizationAccess> {
  const access = await requireOrganization(id);
  if (!isWorkspaceAdmin(access.organization.role)) {
    throw new ApiError("Only the organization's admins can do that", 403);
  }
  return access;
}

/** The request's JSON body, or a 400. */
export async function jsonBody(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    throw new ApiError("Invalid JSON body", 400);
  }
}

/**
 * Refuse a director session what only a workspace's sessions have. The rest a
 * kind of session can't do is refused by the stores, with the same 409.
 */
export function refuseDirector(session: SessionAccess, message: string): void {
  if (session.kind === "director") throw new ApiError(message, 409);
}

const isHttpError = (error: unknown): error is Error & { status: number } =>
  error instanceof ApiError || error instanceof AuthError || error instanceof OrganizationError;

/**
 * Wrap a route handler so expected authorization/validation errors become JSON
 * with the right status instead of an opaque 500. Unknown errors still bubble
 * up to Next.js.
 */
export function withApi<Args extends unknown[]>(
  handler: (...args: Args) => Promise<Response>
): (...args: Args) => Promise<Response> {
  return async (...args: Args) => {
    try {
      return await handler(...args);
    } catch (error) {
      if (isHttpError(error)) {
        return Response.json({ error: error.message }, { status: error.status });
      }
      throw error;
    }
  };
}

type ByIdContext = { params: Promise<Record<string, string>> };

/**
 * The workspace a URL of the old API names too, or undefined on `/api/sessions`
 * and `/api/tasks`. Goes with the routes under `/api/workspaces/:workspace`
 * that re-export the ones by id.
 */
const namedWorkspace = async (params: Record<string, string>) =>
  params.workspace === undefined ? undefined : (await requireWorkspace(params.workspace)).workspaceId;

/** A route of the session its `id` parameter names. */
export const withSession = (
  handler: (session: SessionAccess, request: Request, params: Record<string, string>) => Promise<Response>
) =>
  withApi(async (request: Request, ctx: ByIdContext) => {
    const params = await ctx.params;
    const within = await namedWorkspace(params);
    const session = await requireSession(params.id);
    if (within && session.workspace?.id !== within) throw new ApiError("Session not found", 404);
    return handler(session, request, params);
  });

/** A route of the task its `id` parameter names. */
export const withTask = (
  handler: (task: TaskAccess, request: Request, params: Record<string, string>) => Promise<Response>
) =>
  withApi(async (request: Request, ctx: ByIdContext) => {
    const params = await ctx.params;
    const within = await namedWorkspace(params);
    const task = await requireTask(params.id);
    if (within && task.workspaceId !== within) throw new ApiError("Task not found", 404);
    return handler(task, request, params);
  });
