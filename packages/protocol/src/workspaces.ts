// Workspace roles, shared by the app's UI and the platform tools. Kept in the
// protocol package so director tools can name a role without importing the
// app's browser code.
export const WORKSPACE_ROLES = ["admin", "member"] as const;

export type WorkspaceRole = (typeof WORKSPACE_ROLES)[number];

export function isWorkspaceRole(value: unknown): value is WorkspaceRole {
  return (WORKSPACE_ROLES as readonly unknown[]).includes(value);
}

export const isWorkspaceAdmin = (role: WorkspaceRole) => role === "admin";
