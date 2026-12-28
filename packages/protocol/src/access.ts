// Access levels: who may see what. A workspace level belongs to one workspace
// and is available to its members' agents. A director level belongs to the
// account and is only available to the account's director, which acts across
// all of the user's workspaces. The same scale is used for platform tools and
// knowledge articles, so the two can't drift apart.
//
// This is not the workspace role (`admin` | `member`): a director is not a
// workspace member with extra powers. It is the user's delegate, and every
// director action is still checked against the user's real membership.

export const ACCESS_LEVELS = ["workspace", "director"] as const;

export type AccessLevel = (typeof ACCESS_LEVELS)[number];

/** True for a value that names a level. */
export function isAccessLevel(value: unknown): value is AccessLevel {
  return (ACCESS_LEVELS as readonly unknown[]).includes(value);
}

/**
 * Whether an agent of `role` may see content of `level`.
 *
 * Directors see everything: their job is to watch all of the user's
 * workspaces. Workspace agents (managers and workers) see workspace-level
 * content only.
 */
export function canSeeLevel(
  role: "manager" | "worker" | "director",
  level: AccessLevel
): boolean {
  return level === "workspace" || role === "director";
}

/** The levels a role may see, for a query filter. */
export function visibleLevels(role: "manager" | "worker" | "director"): AccessLevel[] {
  return role === "director" ? [...ACCESS_LEVELS] : ["workspace"];
}
