// Task labels (docs/task-labels.md): the chips tasks show, the picker that
// puts labels on a task (and creates new ones), the board's "Labels" submenu
// and the dialog that renames, recolors, describes and deletes them.
import { CheckIcon, PlusIcon, SettingsIcon, TagIcon, Trash2Icon, XIcon } from "lucide-react";
import { type KeyboardEvent, type ReactNode, useState } from "react";

import { Button } from "@/components/ui/button";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
} from "@/components/ui/command";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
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
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import {
  TASK_LABEL_COLORS,
  TASK_LIMITS,
  type TaskLabel,
  type TaskLabelColor,
} from "@apex/protocol/tasks";

import type { TaskLabelsApi } from "./hooks";
import { messageOf } from "./task-meta";

/** Each label color's name and swatch: mid tones that read on light and dark backgrounds. */
export const LABEL_COLOR_META: Record<TaskLabelColor, { label: string; hex: string }> = {
  gray: { label: "Gray", hex: "#9ca3af" },
  red: { label: "Red", hex: "#ef4444" },
  orange: { label: "Orange", hex: "#f97316" },
  amber: { label: "Amber", hex: "#f59e0b" },
  yellow: { label: "Yellow", hex: "#eab308" },
  lime: { label: "Lime", hex: "#84cc16" },
  green: { label: "Green", hex: "#22c55e" },
  teal: { label: "Teal", hex: "#14b8a6" },
  cyan: { label: "Cyan", hex: "#06b6d4" },
  blue: { label: "Blue", hex: "#3b82f6" },
  indigo: { label: "Indigo", hex: "#6366f1" },
  violet: { label: "Violet", hex: "#8b5cf6" },
  purple: { label: "Purple", hex: "#a855f7" },
  pink: { label: "Pink", hex: "#ec4899" },
};

/** A color for a new label, picked from its name so it stays put while typing; never gray. */
export function colorForName(name: string): TaskLabelColor {
  const colors = TASK_LABEL_COLORS.filter((c) => c !== "gray");
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.toLowerCase().charCodeAt(i)) | 0;
  return colors[Math.abs(h) % colors.length];
}

/** The labels `ids` name that still exist, by name: how every task lists its labels. */
export function labelsOf(ids: readonly string[], byId: Map<string, TaskLabel>): TaskLabel[] {
  return ids
    .flatMap((id) => byId.get(id) ?? [])
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
}

export function LabelDot({ color, className }: { color: TaskLabelColor; className?: string }) {
  return (
    <span
      aria-hidden
      className={cn("inline-block size-2 shrink-0 rounded-full", className)}
      style={{ backgroundColor: LABEL_COLOR_META[color]?.hex ?? LABEL_COLOR_META.gray.hex }}
    />
  );
}

/** One label as a pill: its color and name; the description shows on hover. */
export function LabelChip({
  label,
  className,
  children,
}: {
  label: Pick<TaskLabel, "name" | "color"> & { description?: string };
  className?: string;
  /** After the name, e.g. a remove button. */
  children?: ReactNode;
}) {
  return (
    <span
      className={cn(
        "inline-flex h-5 min-w-0 max-w-44 shrink-0 items-center gap-1 rounded-full border bg-background/40 px-1.5 text-[11px] text-foreground/85 leading-none",
        className
      )}
      title={label.description ? `${label.name}: ${label.description}` : label.name}
    >
      <LabelDot color={label.color} />
      <span className="truncate">{label.name}</span>
      {children}
    </span>
  );
}

/**
 * A task's labels as chips, by name. With `max`, the rest collapse into a
 * "+N" chip whose tooltip names them.
 */
export function TaskLabelChips({
  labelIds,
  byId,
  max,
  className,
}: {
  labelIds: readonly string[];
  byId: Map<string, TaskLabel>;
  max?: number;
  className?: string;
}) {
  const labels = labelsOf(labelIds, byId);
  if (!labels.length) return null;
  const shown = max === undefined ? labels : labels.slice(0, max);
  const hidden = labels.slice(shown.length);
  return (
    <span className={cn("flex min-w-0 items-center gap-1", className)}>
      {shown.map((label) => (
        <LabelChip key={label.id} label={label} />
      ))}
      {hidden.length > 0 && (
        <span
          className="inline-flex h-5 shrink-0 items-center rounded-full border px-1.5 text-[11px] text-muted-foreground tabular-nums"
          title={hidden.map((label) => label.name).join(", ")}
        >
          +{hidden.length}
        </span>
      )}
    </span>
  );
}

/** Overlapping dots for a few labels, for compact triggers. */
function LabelDots({ labels }: { labels: TaskLabel[] }) {
  return (
    <span aria-hidden className="flex shrink-0 items-center">
      {labels.slice(0, 3).map((label, i) => (
        <LabelDot
          className={cn("size-2.5 ring-2 ring-background", i > 0 && "-ml-1")}
          color={label.color}
          key={label.id}
        />
      ))}
    </span>
  );
}

/**
 * Put labels on a task or take them off: a searchable list of the
 * workspace's labels that stays open for several changes. Typing a name no
 * label has offers to create it (and put it on the task).
 *
 * `chip` is a bordered trigger for rows of property chips; `field` lists the
 * labels as chips, for the properties panel.
 */
export function LabelPicker({
  value,
  labels,
  onToggle,
  onManage,
  variant = "chip",
  className,
  align = "start",
}: {
  /** The ids of the labels the task has. */
  value: readonly string[];
  labels: TaskLabelsApi;
  onToggle: (labelId: string, on: boolean) => void;
  /** Open "Manage labels"; the picker offers it at the bottom when set. */
  onManage?: () => void;
  variant?: "chip" | "field";
  className?: string;
  align?: "start" | "center" | "end";
}) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const selected = labelsOf(value, labels.byId);
  const name = search.replace(/\s+/g, " ").trim();
  const exists = (labels.labels ?? []).some((l) => l.name.toLowerCase() === name.toLowerCase());
  const canCreate = labels.labels !== null && name.length > 0 && !exists;
  const full = value.length >= TASK_LIMITS.labelsPerTask;

  const create = async () => {
    if (!canCreate || creating) return;
    setCreating(true);
    setError(null);
    try {
      const label = await labels.create({ name, color: colorForName(name) });
      if (!full) onToggle(label.id, true);
      setSearch("");
    } catch (err) {
      setError(messageOf(err, "Could not create the label."));
    } finally {
      setCreating(false);
    }
  };

  const summary =
    selected.length === 0
      ? "No labels"
      : selected.map((label) => label.name).join(", ");

  return (
    <Popover
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) {
          setSearch("");
          setError(null);
        }
      }}
      open={open}
    >
      <PopoverTrigger
        aria-label={`Labels: ${summary}`}
        className={cn(
          "inline-flex min-w-0 items-center text-left outline-none transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring/60 data-popup-open:bg-muted",
          variant === "chip" &&
            "h-7 shrink-0 gap-1.5 rounded-md border px-2 font-medium text-foreground/90 text-xs",
          variant === "field" && "min-h-8 w-full flex-wrap gap-1 rounded-md px-2 py-1.5 text-sm",
          className
        )}
      >
        {variant === "chip" ? (
          selected.length === 0 ? (
            <>
              <TagIcon className="size-3.5 text-muted-foreground" />
              <span className="text-muted-foreground">Labels</span>
            </>
          ) : (
            <>
              <LabelDots labels={selected} />
              <span className="max-w-40 truncate">
                {selected.length === 1 ? selected[0].name : `${selected.length} labels`}
              </span>
            </>
          )
        ) : selected.length === 0 ? (
          <span className="text-muted-foreground">Add labels</span>
        ) : (
          selected.map((label) => <LabelChip key={label.id} label={label} />)
        )}
      </PopoverTrigger>
      <PopoverContent align={align} className="w-64 p-0">
        <Command className="rounded-lg!" label="Labels" loop>
          <CommandInput
            autoFocus
            maxLength={TASK_LIMITS.labelName}
            onValueChange={(next) => {
              setSearch(next);
              setError(null);
            }}
            placeholder={labels.labels?.length ? "Find or create a label…" : "Name a new label…"}
            value={search}
          />
          <CommandList className="max-h-64">
            {labels.labels === null ? (
              <div className="flex items-center justify-center gap-2 py-6 text-muted-foreground text-sm">
                <Spinner className="size-3.5" />
                Loading labels…
              </div>
            ) : (
              !canCreate && (
                <CommandEmpty className="py-5 text-muted-foreground text-xs">
                  {labels.labels.length ? "No label matches." : "Type a name to create the first label."}
                </CommandEmpty>
              )
            )}
            {!!labels.labels?.length && (
              <CommandGroup>
                {labels.labels.map((label) => {
                  const on = value.includes(label.id);
                  return (
                    <CommandItem
                      data-checked={on}
                      disabled={!on && full}
                      key={label.id}
                      keywords={label.description ? [label.description] : undefined}
                      onSelect={() => onToggle(label.id, !on)}
                      value={label.name}
                    >
                      <LabelDot color={label.color} />
                      <span className="truncate">{label.name}</span>
                    </CommandItem>
                  );
                })}
              </CommandGroup>
            )}
            {canCreate && (
              <CommandGroup forceMount>
                <CommandItem
                  disabled={creating}
                  forceMount
                  onSelect={() => void create()}
                  value="__create_label__"
                >
                  {creating ? <Spinner className="size-3.5" /> : <PlusIcon />}
                  <span className="truncate">
                    Create label <LabelDot className="mx-0.5" color={colorForName(name)} />“{name}”
                  </span>
                </CommandItem>
              </CommandGroup>
            )}
            {onManage && (
              <>
                <CommandSeparator />
                <CommandGroup forceMount>
                  <CommandItem
                    forceMount
                    onSelect={() => {
                      setOpen(false);
                      onManage();
                    }}
                    value="__manage_labels__"
                  >
                    <SettingsIcon />
                    Manage labels…
                  </CommandItem>
                </CommandGroup>
              </>
            )}
          </CommandList>
          {(error || full) && (
            <p className={cn("border-t px-3 py-2 text-xs", error ? "text-destructive" : "text-muted-foreground")}>
              {error ?? `A task can have at most ${TASK_LIMITS.labelsPerTask} labels.`}
            </p>
          )}
        </Command>
      </PopoverContent>
    </Popover>
  );
}

/**
 * The "Labels" submenu of a card's or row's menu: tick labels on and off
 * without opening the task. Creating labels happens in the picker or the
 * "Manage labels" dialog.
 */
export function LabelsSubmenu({
  value,
  labels,
  labelsError = false,
  onOpen,
  onToggle,
  onManage,
}: {
  value: readonly string[];
  /** The ones of the task's workspace; `null` while loading. */
  labels: TaskLabel[] | null;
  /** They couldn't be loaded; opening the submenu again tries again. */
  labelsError?: boolean;
  /** The submenu opens: the time to load the labels, where they aren't yet. */
  onOpen?: () => void;
  onToggle: (labelId: string, on: boolean) => void;
  onManage?: () => void;
}) {
  const full = value.length >= TASK_LIMITS.labelsPerTask;
  return (
    <DropdownMenuSub onOpenChange={(open) => open && onOpen?.()}>
      <DropdownMenuSubTrigger>
        <TagIcon />
        Labels
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent className="max-h-80 w-52 overflow-y-auto">
        {labels?.length ? (
          labels.map((label) => {
            const on = value.includes(label.id);
            return (
              <DropdownMenuCheckboxItem
                checked={on}
                className="gap-2"
                closeOnClick={false}
                disabled={!on && full}
                key={label.id}
                onCheckedChange={(checked) => onToggle(label.id, checked)}
              >
                <LabelDot color={label.color} />
                <span className="truncate">{label.name}</span>
              </DropdownMenuCheckboxItem>
            );
          })
        ) : (
          // A menu label needs a group around it (Base UI).
          <DropdownMenuGroup>
            <DropdownMenuLabel className="font-normal text-muted-foreground">
              {labels ? "No labels yet" : labelsError ? "Couldn't load the labels" : "Loading…"}
            </DropdownMenuLabel>
          </DropdownMenuGroup>
        )}
        {onManage && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem onClick={onManage}>
              <SettingsIcon />
              Manage labels…
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}

/** A label's color, picked from the palette. */
function ColorPicker({
  value,
  onChange,
  disabled,
}: {
  value: TaskLabelColor;
  onChange: (color: TaskLabelColor) => void;
  disabled?: boolean;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        aria-label={`Color: ${LABEL_COLOR_META[value].label}`}
        className="flex size-8 shrink-0 items-center justify-center rounded-md border outline-none transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring/60 disabled:opacity-50 data-popup-open:bg-muted"
        disabled={disabled}
        title="Color"
      >
        <LabelDot className="size-3" color={value} />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-40">
        <DropdownMenuRadioGroup
          onValueChange={(next: TaskLabelColor) => {
            if (next !== value) onChange(next);
          }}
          value={value}
        >
          <DropdownMenuGroup>
            <DropdownMenuLabel>Color</DropdownMenuLabel>
            {TASK_LABEL_COLORS.map((color) => (
              <DropdownMenuRadioItem className="gap-2" closeOnClick key={color} value={color}>
                <LabelDot className="size-2.5" color={color} />
                {LABEL_COLOR_META[color].label}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuGroup>
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * Create, rename, recolor, describe and delete the workspace's labels.
 * `usage` counts the tasks the page has loaded per label (archived ones the
 * board doesn't load aren't counted); `onDeleted` lets the page take a
 * deleted label off the tasks it shows.
 */
export function ManageLabelsDialog({
  open,
  onOpenChange,
  labels,
  usage,
  onDeleted,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  labels: TaskLabelsApi;
  usage?: Map<string, number>;
  onDeleted?: (labelId: string) => void;
}) {
  const [notice, setNotice] = useState<string | null>(null);
  return (
    <Dialog
      onOpenChange={(next) => {
        onOpenChange(next);
        if (!next) setNotice(null);
      }}
      open={open}
    >
      <DialogContent className="flex max-h-[85vh] flex-col gap-0 p-0 sm:max-w-xl">
        <DialogHeader className="border-b px-5 pt-5 pb-4">
          <DialogTitle>Labels</DialogTitle>
          <DialogDescription>
            Labels group tasks across the board, and filter it. Agents see their names and
            descriptions, and can put them on tasks.
          </DialogDescription>
        </DialogHeader>
        <div className="border-b px-5 py-3">
          <NewLabelForm labels={labels} />
        </div>
        {notice && (
          <div className="flex items-center gap-2 border-b bg-muted/40 px-5 py-2 text-sm" role="status">
            <span className="min-w-0 flex-1">{notice}</span>
            <Button aria-label="Dismiss" onClick={() => setNotice(null)} size="icon-xs" variant="ghost">
              <XIcon />
            </Button>
          </div>
        )}
        <div className="min-h-0 flex-1 overflow-y-auto px-3 py-2">
          {labels.labels === null ? (
            <p className="flex items-center justify-center gap-2 py-8 text-muted-foreground text-sm">
              <Spinner />
              Loading labels…
            </p>
          ) : labels.labels.length === 0 ? (
            <p className="py-8 text-center text-muted-foreground text-sm">
              No labels yet. Create one above, or type a new name in a task&apos;s label picker.
            </p>
          ) : (
            <ul className="space-y-0.5">
              {labels.labels.map((label) => (
                <LabelEditorRow
                  count={usage?.get(label.id)}
                  key={label.id}
                  label={label}
                  labels={labels}
                  onDeleted={(count) => {
                    onDeleted?.(label.id);
                    setNotice(
                      `Deleted “${label.name}”${
                        count ? `; it came off ${count} ${count === 1 ? "task" : "tasks"}` : ""
                      }.`
                    );
                  }}
                />
              ))}
            </ul>
          )}
        </div>
        <p className="border-t px-5 py-3 text-muted-foreground text-xs">
          {labels.labels?.length ?? 0} of {TASK_LIMITS.labelsPerWorkspace} labels · names are unique,
          ignoring case
        </p>
      </DialogContent>
    </Dialog>
  );
}

function NewLabelForm({ labels }: { labels: TaskLabelsApi }) {
  const [name, setName] = useState("");
  const [color, setColor] = useState<TaskLabelColor | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const trimmed = name.replace(/\s+/g, " ").trim();
  const shownColor = color ?? colorForName(trimmed);

  const submit = async () => {
    if (!trimmed || saving) return;
    setSaving(true);
    setError(null);
    try {
      await labels.create({ name: trimmed, color: shownColor });
      setName("");
      setColor(null);
    } catch (err) {
      setError(messageOf(err, "Could not create the label."));
    } finally {
      setSaving(false);
    }
  };

  return (
    <form
      className="space-y-1.5"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <div className="flex items-center gap-2">
        <ColorPicker onChange={setColor} value={shownColor} />
        <Input
          aria-label="New label name"
          className="h-8"
          maxLength={TASK_LIMITS.labelName}
          onChange={(event) => {
            setName(event.currentTarget.value);
            setError(null);
          }}
          placeholder="New label, e.g. bug"
          value={name}
        />
        <Button disabled={!trimmed || saving} size="sm" type="submit">
          {saving ? <Spinner className="size-3.5" /> : <PlusIcon />}
          Create
        </Button>
      </div>
      {error && <p className="text-destructive text-xs">{error}</p>}
    </form>
  );
}

/** One label in "Manage labels": edited in place, saved on Enter or when leaving a field. */
function LabelEditorRow({
  label,
  labels,
  count,
  onDeleted,
}: {
  label: TaskLabel;
  labels: TaskLabelsApi;
  count?: number;
  onDeleted: (count: number) => void;
}) {
  const [name, setName] = useState(label.name);
  const [description, setDescription] = useState(label.description);
  const [saving, setSaving] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const save = async (patch: { name?: string; description?: string; color?: TaskLabelColor }) => {
    setSaving(true);
    setError(null);
    try {
      const saved = await labels.update(label.id, patch);
      setName(saved.name);
      setDescription(saved.description);
    } catch (err) {
      setError(messageOf(err, "Could not save the label."));
      setName(label.name);
      setDescription(label.description);
    } finally {
      setSaving(false);
    }
  };

  const saveName = () => {
    const next = name.replace(/\s+/g, " ").trim();
    if (!next) {
      setName(label.name);
      return;
    }
    if (next !== label.name) void save({ name: next });
  };
  const saveDescription = () => {
    const next = description.replace(/\s+/g, " ").trim();
    if (next !== label.description) void save({ description: next });
  };

  const remove = async () => {
    setSaving(true);
    setError(null);
    try {
      onDeleted(await labels.remove(label.id));
    } catch (err) {
      setError(messageOf(err, "Could not delete the label."));
      setSaving(false);
      setConfirming(false);
    }
  };

  const blurOnEnter = (event: KeyboardEvent<HTMLInputElement>, reset: () => void) => {
    if (event.key === "Enter") {
      event.preventDefault();
      event.currentTarget.blur();
    } else if (event.key === "Escape") {
      // Undo the edit rather than closing the dialog.
      event.preventDefault();
      event.stopPropagation();
      reset();
      event.currentTarget.blur();
    }
  };

  return (
    <li className="group/label rounded-lg px-2 py-1.5 hover:bg-muted/40">
      <div className="flex items-center gap-2">
        <ColorPicker
          disabled={saving}
          onChange={(color) => void save({ color })}
          value={label.color}
        />
        <div className="grid min-w-0 flex-1 gap-1 sm:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
          <Input
            aria-label={`Name of ${label.name}`}
            className="h-8 font-medium"
            maxLength={TASK_LIMITS.labelName}
            onBlur={saveName}
            onChange={(event) => setName(event.currentTarget.value)}
            onKeyDown={(event) => blurOnEnter(event, () => setName(label.name))}
            value={name}
          />
          <Input
            aria-label={`Description of ${label.name}`}
            className="h-8 text-muted-foreground focus:text-foreground"
            maxLength={TASK_LIMITS.labelDescription}
            onBlur={saveDescription}
            onChange={(event) => setDescription(event.currentTarget.value)}
            onKeyDown={(event) => blurOnEnter(event, () => setDescription(label.description))}
            placeholder="What it means (optional)"
            value={description}
          />
        </div>
        {count !== undefined && (
          <span
            className="hidden w-14 shrink-0 text-right text-muted-foreground text-xs tabular-nums sm:block"
            title="Tasks on the board with this label"
          >
            {count} {count === 1 ? "task" : "tasks"}
          </span>
        )}
        {confirming ? (
          <span className="flex shrink-0 items-center gap-1">
            <Button disabled={saving} onClick={() => void remove()} size="xs" variant="destructive">
              {saving ? <Spinner className="size-3" /> : <CheckIcon />}
              Delete
            </Button>
            <Button
              aria-label="Keep the label"
              disabled={saving}
              onClick={() => setConfirming(false)}
              size="icon-xs"
              variant="ghost"
            >
              <XIcon />
            </Button>
          </span>
        ) : (
          <Button
            aria-label={`Delete ${label.name}`}
            className="shrink-0 text-muted-foreground opacity-60 group-hover/label:opacity-100"
            disabled={saving}
            onClick={() => setConfirming(true)}
            size="icon-sm"
            title="Delete label"
            variant="ghost"
          >
            <Trash2Icon />
          </Button>
        )}
      </div>
      {confirming && !error && (
        <p className="mt-1 pl-10 text-muted-foreground text-xs">
          Deleting “{label.name}” takes it off every task that has it.
        </p>
      )}
      {error && <p className="mt-1 pl-10 text-destructive text-xs">{error}</p>}
    </li>
  );
}
