export const WORKSPACE_NAME_LIMIT = 80;
export const WORKSPACE_DESCRIPTION_LIMIT = 1_000;
/** The longest slug a workspace's name can produce. */
export const WORKSPACE_SLUG_LIMIT = 40;

/**
 * A member's role in the workspace's organization.
 * Admins can change workspace settings, manage the organization's members and
 * edit workflows. Members can use everything else: sessions and tasks, and
 * each member has their own agents.
 */
export const WORKSPACE_ROLES = ["admin", "member"] as const;

export type WorkspaceRole = (typeof WORKSPACE_ROLES)[number];

export function isWorkspaceRole(value: unknown): value is WorkspaceRole {
  return (WORKSPACE_ROLES as readonly unknown[]).includes(value);
}

export const isWorkspaceAdmin = (role: WorkspaceRole) => role === "admin";

export type Workspace = {
  id: string;
  /** The organization that owns it. */
  organizationId: string;
  name: string;
  /** The workspace's path segment: `/{slug}/...` and `/api/workspaces/{slug}/...`.
   * Set once from the name when the workspace is created; never changes. */
  slug: string;
  description: string;
  /**
   * Merge a session's finished work into its repository's default branch
   * (Workspace → Repositories). Off by default.
   */
  autoMerge: boolean;
  /**
   * Watch GitHub Actions on what sessions push: automatic merge waits until the
   * workflows passed, and a session's manager hears of one that failed. Off by
   * default.
   */
  waitForCi: boolean;
  /** The names of the only workers that take its work. Null: any that is there for it. */
  workers: string[] | null;
  createdAt: string;
  updatedAt: string;
};

export type WorkspaceMembership = Workspace & {
  role: WorkspaceRole;
  organization: { id: string; name: string };
};

export type WorkspaceInput = Pick<Workspace, "name" | "description"> & {
  /** Default: the creator's own organization. */
  organizationId?: string;
};
/**
 * A `PATCH /api/workspaces/:id` body: any of the editable fields.
 * `organizationId` moves it to another organization the user administers.
 */
export type WorkspacePatch = Partial<
  Pick<Workspace, "name" | "description" | "autoMerge" | "waitForCi" | "workers"> & { organizationId: string }
>;

/** One person who can open a workspace: a member of its organization. */
export type WorkspaceMember = {
  userId: string;
  name: string;
  email: string;
  avatarUrl: string | null;
  role: WorkspaceRole;
  joinedAt: string;
};

export type WorkspacesResponse = {
  workspaces: WorkspaceMembership[];
};
export type WorkspaceMembersResponse = { members: WorkspaceMember[] };
