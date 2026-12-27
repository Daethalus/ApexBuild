// A director session's autonomy level (docs/directors.md §7.1): Ask first
// (the default) makes destructive GitHub calls wait for the user's
// confirmation; Automatic approval lets them go straight through.
import { ChevronDownIcon, ShieldCheckIcon, ShieldIcon } from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import type { SessionAutonomy } from "@apex/protocol/sessions";

type AutonomyOption = {
  value: SessionAutonomy;
  label: string;
  description: string;
};

const AUTONOMY_OPTIONS: readonly AutonomyOption[] = [
  {
    value: "ask_first",
    label: "Ask first",
    description: "Destructive GitHub calls wait for your confirmation before they run.",
  },
  {
    value: "automatic",
    label: "Automatic approval",
    description: "Destructive GitHub calls are approved automatically, without asking you first.",
  },
];

/** The human name of an autonomy level. */
export function autonomyLabel(value: SessionAutonomy): string {
  return AUTONOMY_OPTIONS.find((option) => option.value === value)?.label ?? "Ask first";
}

/** The shield matching an autonomy level: outline for Ask first, checked for Automatic approval. */
export function AutonomyIcon({
  value,
  className,
}: {
  value: SessionAutonomy;
  className?: string;
}) {
  const Icon = value === "automatic" ? ShieldCheckIcon : ShieldIcon;
  return (
    <Icon
      aria-hidden
      className={cn(
        "size-3.5 shrink-0",
        value === "automatic" ? "text-amber-600 dark:text-amber-400" : "text-muted-foreground",
        className
      )}
    />
  );
}

/** A compact picker for the session's autonomy level. */
export function AutonomyMenu({
  value,
  onChange,
  disabled,
}: {
  value: SessionAutonomy;
  onChange: (next: SessionAutonomy) => void;
  disabled?: boolean;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            aria-label={`Autonomy: ${autonomyLabel(value)}`}
            className="h-7 shrink-0 gap-1.5 px-2 text-xs"
            disabled={disabled}
            size="sm"
            title="Autonomy for this session"
            type="button"
            variant="ghost"
          />
        }
      >
        <AutonomyIcon value={value} />
        {autonomyLabel(value)}
        <ChevronDownIcon aria-hidden className="size-3 opacity-60" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-80">
        <DropdownMenuRadioGroup
          onValueChange={(next) => {
            if (next !== value) onChange(next as SessionAutonomy);
          }}
          value={value}
        >
          {/* Base UI requires a group / radio group around a menu label. */}
          <DropdownMenuLabel>Autonomy for this session</DropdownMenuLabel>
          {AUTONOMY_OPTIONS.map((option) => (
            <DropdownMenuRadioItem
              className="items-start gap-2 py-1.5"
              closeOnClick
              key={option.value}
              value={option.value}
            >
              <span className="flex min-w-0 flex-col gap-0.5 pr-4">
                <span className="flex items-center gap-1.5 font-medium text-sm">
                  <AutonomyIcon value={option.value} />
                  {option.label}
                </span>
                <span className="whitespace-normal text-muted-foreground text-xs">
                  {option.description}
                </span>
              </span>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
