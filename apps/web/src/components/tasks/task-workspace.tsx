import { WorkspaceTile } from "@/components/workspaces/workspace-tile";
import type { OpenedFrom } from "@/lib/tasks/opened-from";
import { cn } from "@/lib/utils";
import type { WorkspaceRef } from "@apex/protocol/sessions";

import type { ListedTask } from "./task-meta";

/** Which workspace a task in a list of several is in, as a session's row says it. */
export function TaskWorkspace({
  workspace,
  className,
}: {
  workspace: WorkspaceRef;
  className?: string;
}) {
  return (
    // Above the link that covers the card or row, or its title would never show.
    <span
      className={cn("relative z-10 flex shrink-0 items-center", className)}
      title={workspace.name}
    >
      <WorkspaceTile name={workspace.name} />
      <span className="sr-only">{workspace.name}</span>
    </span>
  );
}

/** What a task's link from a list tells its page. A board needs to say nothing: it is where a task's page goes back to. */
export const openedFromList = (task: ListedTask): OpenedFrom | undefined =>
  task.workspace && { board: null };
