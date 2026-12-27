import { ArchiveIcon, EllipsisIcon, Undo2Icon } from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import type { TaskStatus } from "@apex/protocol/tasks";

import type { ListedTask } from "./task-meta";

/** Archive (or restore) tasks of one column. */
export type ArchiveAll = (status: TaskStatus, tasks: ListedTask[], archived: boolean) => void;

/**
 * The overflow menu on a column's header: archive everything the column shows
 * (so active filters are respected), or put the archived ones back. Both are
 * bulk rather than per task, so cleaning up a Done column is one click.
 */
export function ColumnMenu({
  label,
  status,
  tasks,
  showArchived,
  archiving,
  onArchiveAll,
}: {
  label: string;
  status: TaskStatus;
  tasks: ListedTask[];
  showArchived: boolean;
  archiving: TaskStatus | null;
  onArchiveAll: ArchiveAll;
}) {
  const active = tasks.filter((task) => !task.archivedAt);
  const archived = tasks.filter((task) => task.archivedAt);
  const busy = archiving === status;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            aria-label={`${label} actions`}
            className="text-muted-foreground"
            size="icon-xs"
            variant="ghost"
          />
        }
      >
        <EllipsisIcon />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-48">
        <DropdownMenuItem
          disabled={busy || !active.length}
          onClick={() => onArchiveAll(status, active, true)}
        >
          <ArchiveIcon />
          Archive all{active.length > 0 ? ` (${active.length})` : ""}
        </DropdownMenuItem>
        {showArchived && archived.length > 0 && (
          <DropdownMenuItem
            disabled={busy}
            onClick={() => onArchiveAll(status, archived, false)}
          >
            <Undo2Icon />
            Restore all ({archived.length})
          </DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
