// Whose work a worker takes, on Server settings → Workers
// (docs/architecture.md §5.7): a chip that names its organization, or says it
// is public, and opens a small form to change it.
import { Building2Icon, GlobeIcon, LoaderCircleIcon } from "lucide-react";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "@/components/ui/popover";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { cn } from "@/lib/utils";
import { workersApi } from "@/lib/workers/client";
import type { WorkerInfo, WorkerOrganization as Organization } from "@apex/protocol/workers";

/** The select's value for a worker of no organization: ids are UUIDs. */
const PUBLIC = "public";

const CHIP =
  "inline-flex h-5 min-w-0 max-w-56 items-center gap-1 rounded-full px-2 font-medium text-[10px] [&>svg]:size-3 [&>svg]:shrink-0";

/** The chip of the built-in worker, which can't be given to an organization. */
export const PublicWorker = () => (
  <span
    className={cn(CHIP, "bg-muted text-muted-foreground")}
    title="It takes every organization's work."
  >
    <GlobeIcon />
    <span className="truncate">Public</span>
  </span>
);

/** Every organization, and none: what a worker can be given to. */
export function OrganizationSelect({
  id,
  label,
  organizations,
  value,
  onChange,
  disabled,
  size,
}: {
  id?: string;
  /** Its accessible name, when no `<label>` names it. */
  label?: string;
  organizations: Organization[];
  /** Null: public. */
  value: string | null;
  onChange: (organizationId: string | null) => void;
  disabled?: boolean;
  size?: "sm" | "default";
}) {
  const items = [
    { value: PUBLIC, label: "Public (every organization)" },
    ...organizations.map(({ id, name }) => ({ value: id, label: name })),
  ];
  return (
    <Select
      items={items}
      onValueChange={(next) => {
        if (typeof next === "string") onChange(next === PUBLIC ? null : next);
      }}
      value={value ?? PUBLIC}
    >
      <SelectTrigger aria-label={label} className="w-full" disabled={disabled} id={id} size={size}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {items.map((item) => (
          <SelectItem key={item.value} value={item.value}>
            {item.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

export function WorkerOrganization({
  worker,
  organizations,
  onSaved,
}: {
  worker: WorkerInfo;
  /** Every organization of the server. */
  organizations: Organization[];
  /** The worker was saved: refresh the list. */
  onSaved: () => void;
}) {
  const current = worker.organization?.id ?? null;
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState(current);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const name = worker.organization?.name ?? "Public";

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      await workersApi.setOrganization(worker.id, value);
      setOpen(false);
      onSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't save the organization");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Popover
      onOpenChange={(next) => {
        setOpen(next);
        if (next) {
          // Start from what the server has now, not an earlier edit.
          setValue(current);
          setError(null);
        }
      }}
      open={open}
    >
      <PopoverTrigger
        aria-label={`Organization of ${worker.id}: ${name}. Change`}
        className={cn(
          CHIP,
          "outline-none transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring/60 data-popup-open:bg-muted",
          worker.organization
            ? "bg-violet-500/10 text-violet-700 dark:text-violet-400"
            : "bg-muted text-muted-foreground"
        )}
        title={
          worker.organization
            ? "It takes only this organization's work. Click to change."
            : "It takes every organization's work. Click to give it to one."
        }
      >
        {worker.organization ? <Building2Icon /> : <GlobeIcon />}
        <span className="truncate">{name}</span>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-80 space-y-3">
        <PopoverTitle>Organization of {worker.id}</PopoverTitle>
        <p className="text-muted-foreground text-xs">
          A worker given to an organization takes only the work of its workspaces: runs and
          model checks. A public one takes everybody&apos;s. What it
          already runs goes on; the next work it takes follows the change.
        </p>
        <form
          className="space-y-3"
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          <OrganizationSelect
            disabled={saving}
            label="Organization"
            onChange={setValue}
            organizations={organizations}
            size="sm"
            value={value}
          />
          {error && <p className="text-destructive text-xs">{error}</p>}
          <div className="flex justify-end gap-2">
            <Button onClick={() => setOpen(false)} size="sm" type="button" variant="ghost">
              Cancel
            </Button>
            <Button disabled={saving || value === current} size="sm" type="submit">
              {saving && <LoaderCircleIcon className="animate-spin" />}
              Save
            </Button>
          </div>
        </form>
      </PopoverContent>
    </Popover>
  );
}
