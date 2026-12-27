export const WORKSPACE_NAME_LIMIT = 80;
export const WORKSPACE_DESCRIPTION_LIMIT = 1_000;
/** The longest slug a workspace's name can produce. */
export const WORKSPACE_SLUG_LIMIT = 40;

/**
 * Admins can change workspace settings, manage members and edit workflows.
 * Members can use everything else: sessions, tasks and workers, and each
 * member has their own agents (docs/user-ownership.md).
 */
export const WORKSPACE_ROLES = ["admin", "member"] as const;

export type WorkspaceRole = (typeof WORKSPACE_ROLES)[number];

export function isWorkspaceRole(value: unknown): value is WorkspaceRole {
  return (WORKSPACE_ROLES as readonly unknown[]).includes(value);
}

export const isWorkspaceAdmin = (role: WorkspaceRole) => role === "admin";

export type Workspace = {
  id: string;
  name: string;
  /** The workspace's path segment: `/{slug}/...` and `/api/workspaces/{slug}/...`.
   * Set once from the name when the workspace is created; never changes. */
  slug: string;
  description: string;
  /**
   * Merge a session's finished work into its repository's default branch
   * (Settings → Repositories). Off by default.
   */
  autoMerge: boolean;
  createdAt: string;
  updatedAt: string;
};

export type WorkspaceMembership = Workspace & { role: WorkspaceRole };

export type WorkspaceInput = Pick<Workspace, "name" | "description">;
/** A `PATCH /api/workspaces/:id` body: any of the editable fields. */
export type WorkspacePatch = Partial<
  Pick<Workspace, "name" | "description" | "autoMerge">
>;

/** One person who can open a workspace. */
export type WorkspaceMember = {
  userId: string;
  name: string;
  email: string;
  avatarUrl: string | null;
  role: WorkspaceRole;
  joinedAt: string;
};

/** An account on this server that a workspace admin can add to the workspace. */
export type WorkspaceUser = {
  id: string;
  name: string;
  email: string;
  avatarUrl: string | null;
};

export type WorkspacesResponse = {
  workspaces: WorkspaceMembership[];
};
export type WorkspaceMembersResponse = { members: WorkspaceMember[] };
export type WorkspaceUsersResponse = { users: WorkspaceUser[] };
export type AddWorkspaceMemberRequest = { userId: string; role?: WorkspaceRole };
export type AddWorkspaceMemberResponse = { member: WorkspaceMember };
