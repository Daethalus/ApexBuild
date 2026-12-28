import type { ReactNode } from "react";

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import type { WorkspaceMember } from "@/lib/workspaces/types";
import type { TaskPriority, TaskStatus } from "@apex/protocol/tasks";

import {
  MemberAvatar,
  PRIORITY_META,
  PRIORITY_ORDER,
  PriorityIcon,
  STATUS_META,
  STATUS_ORDER,
  StatusIcon,
} from "./task-meta";

/**
 * How a picker's trigger looks: `chip` (bordered, icon and label), `field`
 * (full-width row, for the properties panel) or `icon` (icon only, for rows).
 */
export type PickerVariant = "chip" | "field" | "icon";

const TRIGGER_STYLES: Record<PickerVariant, string> = {
  chip: "h-7 gap-1.5 rounded-md border px-2 text-xs font-medium text-foreground/90",
  field: "h-8 w-full gap-2 rounded-md px-2 text-sm",
  icon: "relative z-10 size-7 justify-center rounded-md",
};

type Section<T extends string> = {
  label?: string;
  items: { value: T; label: string; icon: ReactNode }[];
};

function PropertyMenu<T extends string>({
  label,
  value,
  valueLabel,
  sections,
  onChange,
  variant,
  className,
  disabled,
  onOpen,
  note,
  children,
}: {
  /** What the property is, e.g. "Status". */
  label: string;
  value: T;
  valueLabel: string;
  sections: Section<T>[];
  onChange: (value: T) => void;
  variant: PickerVariant;
  className?: string;
  disabled?: boolean;
  onOpen?: () => void;
  /** Said below the items, e.g. that more are loading. */
  note?: string;
  /** The trigger's content. */
  children: ReactNode;
}) {
  return (
    <DropdownMenu onOpenChange={(open) => open && onOpen?.()}>
      <DropdownMenuTrigger
        aria-label={`${label}: ${valueLabel}`}
        className={cn(
          "inline-flex min-w-0 shrink-0 items-center text-left outline-none transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring/60 disabled:pointer-events-none disabled:opacity-50 data-popup-open:bg-muted",
          TRIGGER_STYLES[variant],
          className
        )}
        disabled={disabled}
        title={variant === "icon" ? `${label}: ${valueLabel}` : undefined}
      >
        {children}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-56">
        <DropdownMenuRadioGroup
          onValueChange={(next: T) => {
            if (next !== value) onChange(next);
          }}
          value={value}
        >
          {sections.map((section, i) => (
            <DropdownMenuGroup key={section.label ?? i}>
              {i > 0 && <DropdownMenuSeparator />}
              {(section.label ?? (i === 0 ? label : undefined)) && (
                <DropdownMenuLabel>{section.label ?? label}</DropdownMenuLabel>
              )}
              {section.items.map((item) => (
                <DropdownMenuRadioItem className="gap-2" closeOnClick key={item.value} value={item.value}>
                  {item.icon}
                  <span className="truncate">{item.label}</span>
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuGroup>
          ))}
        </DropdownMenuRadioGroup>
        {note && (
          <DropdownMenuGroup>
            <DropdownMenuLabel className="font-normal text-muted-foreground">{note}</DropdownMenuLabel>
          </DropdownMenuGroup>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

const STATUS_SECTIONS: Section<TaskStatus>[] = [
  {
    items: STATUS_ORDER.map((status) => ({
      value: status,
      label: STATUS_META[status].label,
      icon: <StatusIcon status={status} />,
    })),
  },
];

export function StatusPicker({
  value,
  onChange,
  variant = "chip",
  className,
  disabled,
}: {
  value: TaskStatus;
  onChange: (status: TaskStatus) => void;
  variant?: PickerVariant;
  className?: string;
  disabled?: boolean;
}) {
  const label = STATUS_META[value].label;
  return (
    <PropertyMenu
      className={className}
      disabled={disabled}
      label="Status"
      onChange={onChange}
      sections={STATUS_SECTIONS}
      value={value}
      valueLabel={label}
      variant={variant}
    >
      <StatusIcon status={value} />
      {variant !== "icon" && <span className="truncate">{label}</span>}
    </PropertyMenu>
  );
}

const PRIORITY_SECTIONS: Section<TaskPriority>[] = [
  {
    items: PRIORITY_ORDER.map((priority) => ({
      value: priority,
      label: PRIORITY_META[priority].label,
      icon: <PriorityIcon priority={priority} />,
    })),
  },
];

export function PriorityPicker({
  value,
  onChange,
  variant = "chip",
  className,
  disabled,
}: {
  value: TaskPriority;
  onChange: (priority: TaskPriority) => void;
  variant?: PickerVariant;
  className?: string;
  disabled?: boolean;
}) {
  const label = PRIORITY_META[value].label;
  return (
    <PropertyMenu
      className={className}
      disabled={disabled}
      label="Priority"
      onChange={onChange}
      sections={PRIORITY_SECTIONS}
      value={value}
      valueLabel={label}
      variant={variant}
    >
      <PriorityIcon priority={value} />
      {variant !== "icon" && (
        <span className={cn("truncate", value === "none" && "text-muted-foreground")}>
          {variant === "chip" && value === "none" ? "Priority" : label}
        </span>
      )}
    </PropertyMenu>
  );
}

const UNASSIGNED = "none";

/** A member a task can be assigned to. */
export type Assignee = Pick<WorkspaceMember, "userId" | "name" | "avatarUrl">;

/** You, as the pickers take it: known before the workspace's members are. */
export type CurrentUser = { id: string; name: string; avatarUrl: string | null };

/** A member as an avatar shows them. */
export const memberRef = (member: Assignee) => ({
  id: member.userId,
  name: member.name,
  avatarUrl: member.avatarUrl,
});

/**
 * Who a task is assigned to: a member of the workspace. Only the assignee
 * starts a manager on it, one of their own agents with their model secrets
 * (docs/user-ownership.md §4).
 */
export function AssigneePicker({
  value,
  members,
  membersError = false,
  currentUser,
  onOpen,
  onChange,
  variant = "chip",
  className,
  disabled,
}: {
  value: string | null;
  /** The workspace's members; `null` while loading. */
  members: Assignee[] | null;
  /** They couldn't be loaded; opening the picker again tries again. */
  membersError?: boolean;
  /** You, listed first. */
  currentUser: CurrentUser;
  /** The menu opens: the time to load the members, where they aren't yet. */
  onOpen?: () => void;
  onChange: (userId: string | null) => void;
  variant?: PickerVariant;
  className?: string;
  disabled?: boolean;
}) {
  const me: Assignee = { ...currentUser, userId: currentUser.id };
  const member = value
    ? (members?.find((m) => m.userId === value) ?? (value === me.userId ? me : null))
    : null;
  const name = value
    ? (member?.name ?? (members ? "Former member" : "Loading…"))
    : "Unassigned";
  const sorted = [...(members ?? [me])].sort(
    (a, b) =>
      Number(b.userId === me.userId) - Number(a.userId === me.userId) ||
      a.name.localeCompare(b.name)
  );
  const sections: Section<string>[] = [
    {
      label: "Assignee",
      items: [{ value: UNASSIGNED, label: "No assignee", icon: <MemberAvatar member={null} size="xs" /> }],
    },
  ];
  if (sorted.length) {
    sections.push({
      label: "Members",
      items: sorted.map((m) => ({
        value: m.userId,
        label: m.userId === me.userId ? `${m.name} (me)` : m.name,
        icon: <MemberAvatar member={memberRef(m)} size="xs" />,
      })),
    });
  }

  return (
    <PropertyMenu
      className={className}
      disabled={disabled}
      label="Assignee"
      note={
        members ? undefined : membersError ? "Couldn't load the other members" : "Loading members…"
      }
      onChange={(next) => onChange(next === UNASSIGNED ? null : next)}
      onOpen={onOpen}
      sections={sections}
      value={value ?? UNASSIGNED}
      valueLabel={name}
      variant={variant}
    >
      <MemberAvatar
        member={value ? (member ? memberRef(member) : { id: value, name: "?" }) : null}
        size={variant === "icon" ? "sm" : "xs"}
      />
      {variant !== "icon" && (
        <span className={cn("truncate", !value && "text-muted-foreground")}>
          {variant === "chip" && !value ? "Assignee" : name}
        </span>
      )}
    </PropertyMenu>
  );
}
