import { useEffect, useMemo, useState } from "react";

import { request } from "@/lib/api-client";
import { useWorkspaceSlug } from "@/lib/workspaces/use-workspace";
import type { WorkspaceMember, WorkspaceMembersResponse } from "@/lib/workspaces/types";

/**
 * The workspace's members, the people tasks are assigned to and workflows run
 * as (docs/user-ownership.md). `null` while loading; an empty list when the
 * request failed, so the page still works.
 */
export function useWorkspaceMembers() {
  const workspace = useWorkspaceSlug();
  const [members, setMembers] = useState<WorkspaceMember[] | null>(null);
  useEffect(() => {
    let cancelled = false;
    request<WorkspaceMembersResponse>(`/api/workspaces/${workspace}/members`).then(
      ({ members: list }) => {
        if (!cancelled) setMembers(list);
      },
      () => {
        if (!cancelled) setMembers((current) => current ?? []);
      }
    );
    return () => {
      cancelled = true;
    };
  }, [workspace]);
  const byId = useMemo(() => new Map((members ?? []).map((m) => [m.userId, m])), [members]);
  return { members, byId };
}
