import { ListFilterIcon, RotateCcwIcon } from "lucide-react";
import type { ReactNode } from "react";

import { buttonVariants } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useWorkspaces } from "@/components/workspaces/workspaces-provider";
import { useAppMode } from "@/lib/app-mode";
import {
  ANY,
  DAYS_LABELS,
  GROUP_LABELS,
  isDefault,
  isFiltered,
  SORT_LABELS,
  STATUS_LABELS,
  useRecentView,
} from "@/lib/sessions/recent-view";
import { cn } from "@/lib/utils";
import { workspaceGroups } from "@/lib/workspaces/groups";
import { DIRECTOR } from "@/lib/workspaces/workspace-choice";

/**
 * The button beside the sidebar's "Recent": which sessions the list has, how
 * they are grouped and in which order. It stays marked while a filter leaves
 * some out.
 */
export function RecentMenu() {
  const mode = useAppMode();
  const { workspaces, refresh } = useWorkspaces();
  const { view, change, reset } = useRecentView();
  const filtered = isFiltered(view);
  const workspace =
    view.workspace === ANY
      ? "All"
      : view.workspace === DIRECTOR
        ? "Director"
        : (workspaces?.find(({ id }) => id === view.workspace)?.name ?? "");

  return (
    // One created or joined elsewhere meanwhile shows up.
    <DropdownMenu onOpenChange={(open) => open && void refresh()}>
      <DropdownMenuTrigger
        aria-label={filtered ? "Filter and sort sessions (filtered)" : "Filter and sort sessions"}
        className={cn(
          buttonVariants({ variant: "ghost", size: "icon-xs" }),
          "shrink-0 text-muted-foreground",
          filtered && "bg-sidebar-accent text-sidebar-accent-foreground"
        )}
        title="Filter and sort"
      >
        <ListFilterIcon className="size-3.5" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-64">
        <Choice
          label="Workspace"
          onChange={(value) => change({ workspace: value })}
          shown={workspace}
          value={view.workspace}
        >
          <Option value={ANY}>All</Option>
          <Option value={DIRECTOR}>Director</Option>
          {workspaceGroups(workspaces ?? [], mode).map(
            (group) =>
              group.workspaces.length > 0 && (
                <DropdownMenuGroup key={group.id}>
                  <DropdownMenuLabel className="truncate">{group.name}</DropdownMenuLabel>
                  {group.workspaces.map(({ id, name }) => (
                    <Option key={id} value={id}>
                      {name}
                    </Option>
                  ))}
                </DropdownMenuGroup>
              )
          )}
        </Choice>
        <LabelledChoice
          label="Status"
          labels={STATUS_LABELS}
          onChange={(status) => change({ status })}
          value={view.status}
        />
        <LabelledChoice
          label="Last activity"
          labels={DAYS_LABELS}
          onChange={(days) => change({ days })}
          // The names are numbers, which an object puts first.
          order={[ANY, "1", "3", "7", "30"]}
          value={view.days}
        />
        <DropdownMenuSeparator />
        <LabelledChoice
          label="Group by"
          labels={GROUP_LABELS}
          onChange={(group) => change({ group })}
          value={view.group}
        />
        <LabelledChoice
          label="Sort by"
          labels={SORT_LABELS}
          onChange={(sort) => change({ sort })}
          value={view.sort}
        />
        {!isDefault(view) && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem onClick={reset}>
              <RotateCcwIcon />
              Reset
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** A line of the menu that says what is chosen and opens the options. */
function Choice({
  label,
  shown,
  value,
  onChange,
  children,
}: {
  label: string;
  shown: string;
  value: string;
  onChange: (value: string) => void;
  children: ReactNode;
}) {
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger>
        <span className="flex-1 whitespace-nowrap">{label}</span>
        <span className="min-w-0 truncate text-muted-foreground">{shown}</span>
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent className="min-w-40 max-w-64">
        <DropdownMenuRadioGroup onValueChange={onChange} value={value}>
          {children}
        </DropdownMenuRadioGroup>
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}

function LabelledChoice<T extends string>({
  labels,
  order = Object.keys(labels) as T[],
  value,
  onChange,
  label,
}: {
  label: string;
  labels: Record<T, string>;
  order?: T[];
  value: T;
  onChange: (value: T) => void;
}) {
  return (
    <Choice label={label} onChange={(next) => onChange(next as T)} shown={labels[value]} value={value}>
      {order.map((option) => (
        <Option key={option} value={option}>
          {labels[option]}
        </Option>
      ))}
    </Choice>
  );
}

const Option = ({ value, children }: { value: string; children: ReactNode }) => (
  <DropdownMenuRadioItem value={value}>
    <span className="truncate">{children}</span>
  </DropdownMenuRadioItem>
);
