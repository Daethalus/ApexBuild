import type { AppMode } from "@/lib/app-mode";
import type { WorkspaceMembership } from "@/lib/workspaces/types";

/**
 * The workspaces under the headings a menu shows them with: their
 * organizations, in the order the list first names each. The desktop app has
 * no organizations, so there they are one group.
 */
export function workspaceGroups(workspaces: WorkspaceMembership[], mode: AppMode) {
  if (mode === "local") return [{ id: "", name: "Workspaces", workspaces }];
  const groups = new Map<string, { id: string; name: string; workspaces: WorkspaceMembership[] }>();
  for (const workspace of workspaces) {
    const { id, name } = workspace.organization;
    const group = groups.get(id);
    if (group) group.workspaces.push(workspace);
    else groups.set(id, { id, name, workspaces: [workspace] });
  }
  return [...groups.values()];
}
