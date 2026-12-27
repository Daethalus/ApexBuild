import { ListFilterIcon } from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { WorkspaceTile } from "@/components/workspaces/workspace-tile";
import { cn } from "@/lib/utils";
import type { WorkspaceRef } from "@apex/protocol/sessions";
import type { TaskLabel } from "@apex/protocol/tasks";

import { LabelDot } from "./task-labels";
import {
  filterCount,
  MemberAvatar,
  PRIORITY_META,
  PRIORITY_ORDER,
  PriorityIcon,
  type TaskFilters,
} from "./task-meta";
import { type Assignee, memberRef } from "./task-pickers";

/** What a list can be filtered by besides the priority; `undefined` leaves a section out. */
export type FilterOptions = {
  workspaces?: WorkspaceRef[];
  /** `null` while they load. */
  members?: Assignee[] | null;
  /**
   * `null` while they load. Labels belong to a workspace, and two may have one
   * of the same name: a list of several workspaces says whose they are.
   */
  labels: { workspace?: WorkspaceRef; labels: TaskLabel[] }[] | null;
};

/** The filters without what can't be chosen any more, like a label deleted while it was one. */
export function withoutGone(filters: TaskFilters, { workspaces, labels }: FilterOptions): TaskFilters {
  const labelIds = labels && new Set(labels.flatMap((group) => group.labels.map(({ id }) => id)));
  return {
    ...filters,
    workspaces: filters.workspaces.filter((id) => workspaces?.some((known) => known.id === id)),
    labels: labelIds ? filters.labels.filter((id) => id === "none" || labelIds.has(id)) : filters.labels,
  };
}

/** The board's and the list's filters. A section shows where it has something to choose. */
export function FilterMenu({
  filters,
  onChange,
  options,
  currentUserId,
}: {
  filters: TaskFilters;
  onChange: (update: (filters: TaskFilters) => TaskFilters) => void;
  options: FilterOptions;
  currentUserId: string;
}) {
  const count = filterCount(filters);
  const toggle = <K extends "priorities" | "workspaces" | "assignees" | "labels">(
    key: K,
    value: TaskFilters[K][number]
  ) =>
    onChange((f) => {
      const list = f[key] as string[];
      return {
        ...f,
        [key]: list.includes(value) ? list.filter((v) => v !== value) : [...list, value],
      };
    });

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={<Button className={cn(count > 0 && "border-ring/60")} size="sm" variant="outline" />}
      >
        <ListFilterIcon />
        Filter
        {count > 0 && (
          <span className="rounded bg-primary px-1 font-medium text-[10px] text-primary-foreground tabular-nums leading-4">
            {count}
          </span>
        )}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="max-h-[70vh] w-56 overflow-y-auto">
        <DropdownMenuGroup>
          <DropdownMenuLabel>Priority</DropdownMenuLabel>
          {PRIORITY_ORDER.map((p) => (
            <DropdownMenuCheckboxItem
              checked={filters.priorities.includes(p)}
              className="gap-2"
              key={p}
              onCheckedChange={() => toggle("priorities", p)}
            >
              <PriorityIcon priority={p} />
              {PRIORITY_META[p].label}
            </DropdownMenuCheckboxItem>
          ))}
        </DropdownMenuGroup>
        {options.workspaces && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuGroup>
              <DropdownMenuLabel>Workspace</DropdownMenuLabel>
              {options.workspaces.map((workspace) => (
                <DropdownMenuCheckboxItem
                  checked={filters.workspaces.includes(workspace.id)}
                  className="gap-2"
                  key={workspace.id}
                  onCheckedChange={() => toggle("workspaces", workspace.id)}
                >
                  <WorkspaceTile name={workspace.name} />
                  <span className="truncate">{workspace.name}</span>
                </DropdownMenuCheckboxItem>
              ))}
            </DropdownMenuGroup>
          </>
        )}
        {options.members && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuGroup>
              <DropdownMenuLabel>Assignee</DropdownMenuLabel>
              <DropdownMenuCheckboxItem
                checked={filters.assignees.includes("none")}
                className="gap-2"
                onCheckedChange={() => toggle("assignees", "none")}
              >
                <MemberAvatar member={null} size="xs" />
                No assignee
              </DropdownMenuCheckboxItem>
              {options.members.map((member) => (
                <DropdownMenuCheckboxItem
                  checked={filters.assignees.includes(member.userId)}
                  className="gap-2"
                  key={member.userId}
                  onCheckedChange={() => toggle("assignees", member.userId)}
                >
                  <MemberAvatar member={memberRef(member)} size="xs" />
                  <span className="truncate">
                    {member.name}
                    {member.userId === currentUserId ? " (me)" : ""}
                  </span>
                </DropdownMenuCheckboxItem>
              ))}
            </DropdownMenuGroup>
          </>
        )}
        <DropdownMenuSeparator />
        <DropdownMenuGroup>
          <DropdownMenuLabel>Label</DropdownMenuLabel>
          <DropdownMenuCheckboxItem
            checked={filters.labels.includes("none")}
            className="gap-2"
            onCheckedChange={() => toggle("labels", "none")}
          >
            <span
              aria-hidden
              className="inline-block size-2 shrink-0 rounded-full border border-muted-foreground/60 border-dashed"
            />
            No labels
          </DropdownMenuCheckboxItem>
        </DropdownMenuGroup>
        {options.labels?.map(({ workspace, labels }) => (
          <DropdownMenuGroup key={workspace?.id ?? ""}>
            {workspace && (
              <DropdownMenuLabel className="truncate font-normal">{workspace.name}</DropdownMenuLabel>
            )}
            {labels.map((label) => (
              <DropdownMenuCheckboxItem
                checked={filters.labels.includes(label.id)}
                className="gap-2"
                key={label.id}
                onCheckedChange={() => toggle("labels", label.id)}
              >
                <LabelDot color={label.color} />
                <span className="truncate">{label.name}</span>
              </DropdownMenuCheckboxItem>
            ))}
          </DropdownMenuGroup>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
