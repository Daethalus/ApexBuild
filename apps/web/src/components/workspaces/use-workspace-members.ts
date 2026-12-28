import { useMemo } from "react";

import { request } from "@/lib/api-client";
import { workspaceApi } from "@/lib/workspaces/links";
import { useWorkspaceList } from "@/lib/workspaces/use-workspace-list";
import type { WorkspaceMembersResponse } from "@/lib/workspaces/types";

/** The members of a workspace, by its slug. */
export const loadMembers = (workspace: string) =>
  request<WorkspaceMembersResponse>(workspaceApi(workspace, "/members")).then((r) => r.members);

/**
 * The workspace's members, the people tasks are assigned to and workflows run
 * as (docs/user-ownership.md). `null` while loading; an empty list when the
 * request failed, so the page still works.
 */
export function useWorkspaceMembers() {
  const [members] = useWorkspaceList(loadMembers);
  const byId = useMemo(() => new Map((members ?? []).map((m) => [m.userId, m])), [members]);
  return { members, byId };
}
