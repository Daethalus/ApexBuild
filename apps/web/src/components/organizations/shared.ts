import type { OrganizationRole } from "@/lib/organizations/types";

export const roleLabel: Record<OrganizationRole, string> = {
  admin: "Admin",
  member: "Member",
};

/** "1 workspace", "3 workspaces". */
export const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;
