// Request-time authorization for API route handlers.
//
// `withApi` turns `ApiError` (and the auth stores' errors) into JSON responses.
// Every route that reads or writes a user's data goes through `requireUser`,
// and every workspace route names its workspace in the URL and goes through
// `requireWorkspace` or `requireWorkspaceAdmin`. Nothing is stored: there is no
// "current workspace" anywhere, frontend or backend.

import type { AuthUser } from "../lib/auth/types.ts";
import type { OrganizationMembership } from "../lib/organizations/types.ts";
import { isWorkspaceAdmin, type Workspace, type WorkspaceRole } from "../lib/workspaces/types.ts";

import { AuthError, getAuthUser } from "./auth-store.ts";
import { OrganizationError, organizationMembership } from "./organizations-store.ts";
import { getRequestUser } from "./request-auth.ts";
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
