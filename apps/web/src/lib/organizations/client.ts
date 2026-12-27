// Browser-side client for `/api/organizations`.
import { request } from "@/lib/api-client";

import type {
  AddOrganizationMemberRequest,
  OrganizationDetailResponse,
  OrganizationMemberResponse,
  OrganizationResponse,
  OrganizationRole,
  OrganizationsResponse,
  OrganizationUsersResponse,
} from "./types";

const organizationUrl = (id: string) => `/api/organizations/${encodeURIComponent(id)}`;
const memberUrl = (id: string, userId: string) =>
  `${organizationUrl(id)}/members/${encodeURIComponent(userId)}`;

export const organizationsApi = {
  /** The signed-in user's organizations, their own first. */
  list: () => request<OrganizationsResponse>("/api/organizations"),

  /** One of them with its people, workspaces and workers. */
  get: (id: string) => request<OrganizationDetailResponse>(organizationUrl(id)),

  create: (name: string) =>
    request<OrganizationResponse>("/api/organizations", {
      method: "POST",
      body: JSON.stringify({ name }),
    }),

  rename: (id: string, name: string) =>
    request<OrganizationResponse>(organizationUrl(id), {
      method: "PATCH",
      body: JSON.stringify({ name }),
    }),

  /** Only one without workspaces and workers, and never an account's own. */
  delete: (id: string) => request<void>(organizationUrl(id), { method: "DELETE" }),

  /** Accounts on the server that match and aren't in the organization yet. */
  searchUsers: (id: string, query: string) =>
    request<OrganizationUsersResponse>(
      `${organizationUrl(id)}/users?query=${encodeURIComponent(query)}`
    ),

  addMember: (id: string, body: AddOrganizationMemberRequest) =>
    request<OrganizationMemberResponse>(`${organizationUrl(id)}/members`, {
      method: "POST",
      body: JSON.stringify(body),
    }),

  setMemberRole: (id: string, userId: string, role: OrganizationRole) =>
    request<OrganizationMemberResponse>(memberUrl(id, userId), {
      method: "PATCH",
      body: JSON.stringify({ role }),
    }),

  removeMember: (id: string, userId: string) =>
    request<void>(memberUrl(id, userId), { method: "DELETE" }),
};
