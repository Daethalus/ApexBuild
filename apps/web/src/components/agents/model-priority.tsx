// What the agent editor and the director's model list share about priorities
// (`RuntimeChoice.priority`): 1 is tried first, and models with the same one
// take turns.
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { cn } from "@/lib/utils";
import { AGENT_LIMITS, byPriority, type RuntimeChoice, type RuntimeInfo } from "@apex/protocol/agents";

import { describeChoice } from "./shared";

/** One editable model of an agent. `thinking` absent: the runtime's default level. */
export type ModelRow = { key: string; runtime: string; model: string; thinking?: string; priority: number };

const rowKey = () => crypto.randomUUID();

export const rowsFromChoices = (choices: readonly RuntimeChoice[]): ModelRow[] =>
  byPriority(choices).map((choice) => ({ key: rowKey(), ...choice }));

export const choicesFromRows = (rows: readonly ModelRow[]): RuntimeChoice[] =>
  rows.map(({ runtime, model, thinking, priority }) => ({
    runtime,
    model,
    ...(thinking && { thinking }),
    priority,
  }));

/** `rows` with one changed, in order again. */
export const changeRow = (rows: readonly ModelRow[], key: string, patch: Partial<ModelRow>): ModelRow[] =>
  rows.map((row) => (row.key === key ? { ...row, ...patch } : row)).sort((a, b) => a.priority - b.priority);

/** `rows` with another model, tried after all of them. */
export const addModelRow = (
  rows: readonly ModelRow[],
  choice: Pick<RuntimeChoice, "runtime" | "model">
): ModelRow[] => [
  ...rows,
  {
    key: rowKey(),
    ...choice,
    priority: Math.min(Math.max(0, ...rows.map((row) => row.priority)) + 1, AGENT_LIMITS.priority),
  },
];

/** Says which models `row` takes turns with, or null when it has its priority to itself. */
export function turnsNote(row: ModelRow, rows: readonly ModelRow[], catalog: RuntimeInfo[] | null): string | null {
  const others = rows.filter((other) => other.key !== row.key && other.priority === row.priority);
  if (!others.length) return null;
  const names = others.map((other) => describeChoice(other, catalog).model);
  return `Takes turns with ${new Intl.ListFormat("en").format(names)}.`;
}

const PRIORITIES = Array.from({ length: AGENT_LIMITS.priority }, (_, index) => ({
  value: index + 1,
  label: `Priority ${index + 1}`,
}));

export function PrioritySelect({
  label,
  value,
  onChange,
  className,
}: {
  /** The trigger's accessible name. */
  label: string;
  value: number;
  onChange: (priority: number) => void;
  className?: string;
}) {
  return (
    <Select
      items={PRIORITIES}
      onValueChange={(next) => {
        if (typeof next === "number") onChange(next);
      }}
      value={value}
    >
      <SelectTrigger
        aria-label={label}
        className={cn("min-w-0", className)}
        title="1 is tried first. Models with the same priority take turns."
      >
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {PRIORITIES.map((item) => (
          <SelectItem key={item.value} value={item.value}>
            {item.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
