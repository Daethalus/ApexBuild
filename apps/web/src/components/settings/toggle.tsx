import type { ReactNode } from "react";

import { cn } from "@/lib/utils";

/** A setting that is on or off: a checkbox with its explanation, all of it to click. */
export function Toggle({
  id,
  label,
  description,
  note,
  checked,
  disabled = false,
  onChange,
}: {
  id: string;
  label: string;
  description: string;
  /** What was found, or why it can't be turned on. */
  note?: ReactNode;
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <label
      className={cn(
        "flex gap-3 rounded-lg border p-3",
        disabled ? "cursor-not-allowed" : "cursor-pointer hover:bg-muted/50"
      )}
    >
      <input
        aria-describedby={`${id}-description`}
        aria-labelledby={`${id}-label`}
        checked={checked}
        className="mt-0.5 size-4 shrink-0 accent-primary disabled:opacity-50"
        disabled={disabled}
        onChange={(event) => onChange(event.currentTarget.checked)}
        type="checkbox"
      />
      <span className="min-w-0">
        <span className="block font-medium text-sm" id={`${id}-label`}>
          {label}
        </span>
        <span className="block text-muted-foreground text-xs" id={`${id}-description`}>
          {description}
          {note && <span className="mt-1 block break-words">{note}</span>}
        </span>
      </span>
    </label>
  );
}
