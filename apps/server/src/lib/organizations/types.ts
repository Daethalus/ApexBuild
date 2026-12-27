import { type WorkspaceRole } from "../workspaces/types.ts";

export const ORGANIZATION_NAME_LIMIT = 80;

/**
 * A role in an organization is the same role in each of its workspaces
 *: admins manage the organization, its members and its
 * workspaces' settings; members use the workspaces.
 */
export type OrganizationRole = WorkspaceRole;

export type Organization = {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
};

/** An organization the signed-in user belongs to. */
export type OrganizationMembership = Organization & {
  role: OrganizationRole;
  /** It was created with the user's account: new workspaces go here by default. */
  personal: boolean;
  members: number;
  workspaces: number;
  workers: number;
};

/** Someone in an organization, who can open all its workspaces. */
export type OrganizationMember = {
  userId: string;
  name: string;
  email: string;
  avatarUrl: string | null;
  role: OrganizationRole;
  joinedAt: string;
};

/** An account on this server that an admin can add to the organization. */
export type OrganizationUser = {
  id: string;
  name: string;
  email: string;
  avatarUrl: string | null;
};

export type OrganizationWorkspace = { id: string; name: string; slug: string };

/** A worker that takes only this organization's work. */
export type OrganizationWorker = {
  id: string;
  /** How it runs agents. Null for one that never connected. */
  provider: string | null;
  online: boolean;
};

/** `GET /api/organizations` */
export type OrganizationsResponse = { organizations: OrganizationMembership[] };
/** `POST /api/organizations`, `PATCH /api/organizations/:id` */
export type OrganizationResponse = { organization: OrganizationMembership };
/** `GET /api/organizations/:id` */
export type OrganizationDetailResponse = {
  organization: OrganizationMembership;
  members: OrganizationMember[];
  workspaces: OrganizationWorkspace[];
  workers: OrganizationWorker[];
};
export type OrganizationInput = { name: string };
export type OrganizationUsersResponse = { users: OrganizationUser[] };
export type AddOrganizationMemberRequest = { userId: string; role?: OrganizationRole };
export type OrganizationMemberResponse = { member: OrganizationMember };
