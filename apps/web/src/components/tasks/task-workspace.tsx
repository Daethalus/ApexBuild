import { WorkspaceTile } from "@/components/workspaces/workspace-tile";
import Link from "@/lib/link";
import type { OpenedFrom } from "@/lib/tasks/opened-from";
import { cn } from "@/lib/utils";
import { taskHref } from "@/lib/workspaces/links";

import type { ListedTask } from "./task-meta";

/** Which workspace a task in a list of several is in: its tile and name. */
export function TaskWorkspace({ task, className }: { task: ListedTask; className?: string }) {
  if (!task.workspace) return null;
  const { name } = task.workspace;
  return (
    <span className={cn("relative z-10 min-w-0", className)}>
      <span className="sr-only">{name}</span>
      {/* Above the link that covers the card or row, or its tooltip would never
          show. So it opens the task too. */}
      <Link
        aria-hidden
        className="flex min-w-0 items-center gap-1.5"
        draggable={false}
        href={taskHref(task.id)}
        state={openedFromList(task)}
        tabIndex={-1}
        title={name}
      >
        <WorkspaceTile name={name} />
        <span className="truncate text-muted-foreground text-xs">{name}</span>
      </Link>
    </span>
  );
}

/** What a task's link from a list tells its page. A board needs to say nothing: it is where a task's page goes back to. */
export const openedFromList = (task: ListedTask): OpenedFrom | undefined =>
  task.workspace && { board: null };
