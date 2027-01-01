// The model list shared by Settings → Director and the welcome setup: the
// models a director runs on, with their priorities, and each one's thinking or
// effort level.
import { PlusIcon, TriangleAlertIcon, XIcon } from "lucide-react";

import {
  addModelRow,
  changeRow,
  type ModelRow,
  PrioritySelect,
  turnsNote,
} from "@/components/agents/model-priority";
import {
  capitalize,
  defaultLevelLabel,
  levelLabel,
  levelNoun,
} from "@/components/agents/shared";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { cn } from "@/lib/utils";
import { AGENT_LIMITS, type RuntimeChoice, type RuntimeInfo } from "@apex/protocol/agents";

/**
 * Select value for "no level configured". Not `""`: Base UI shows the
 * placeholder for that. No runtime reports a level by this name.
 */
const DEFAULT_LEVEL = "__default__";

/** Every row names a runtime and model the catalog currently offers. */
export const isChainReady = (rows: readonly ModelRow[], catalog: readonly RuntimeInfo[]) =>
  rows.length > 0 &&
  rows.every((row) =>
    catalog.some(
      (runtime) =>
        runtime.id === row.runtime && runtime.models.some((model) => model.id === row.model)
    )
  );

/** The model to add next: the first one the director doesn't have yet. */
const nextChoice = (
  catalog: readonly RuntimeInfo[],
  rows: readonly ModelRow[]
): RuntimeChoice | null => {
  for (const runtime of catalog) {
    for (const model of runtime.models) {
      if (rows.some((row) => row.runtime === runtime.id && row.model === model.id)) continue;
      return { runtime: runtime.id, model: model.id };
    }
  }
  return null;
};

/**
 * A director's exact list of models, by priority. Adding, changing or removing
 * one is the caller's to save.
 */
export function RuntimeChainEditor({
  catalog,
  rows,
  onChange,
}: {
  catalog: RuntimeInfo[];
  rows: ModelRow[];
  onChange: (rows: ModelRow[]) => void;
}) {
  const ready = isChainReady(rows, catalog);
  const next = nextChoice(catalog, rows);

  const removeRow = (key: string) => onChange(rows.filter((row) => row.key !== key));

  const addRow = () => {
    if (rows.length >= AGENT_LIMITS.runtimes) return;
    if (!next) return;
    onChange(addModelRow(rows, next));
  };

  return (
    <div className="space-y-3">
      <p className="text-muted-foreground text-sm">
        Priority 1 is tried first; the next priority takes over when it can&apos;t run or fails
        before replying. Models with the same priority take turns: each new session starts with
        the next one and stays with it.
      </p>
      {catalog.length === 0 ? (
        <p className="flex items-start gap-2 rounded-md bg-amber-500/10 px-3 py-2 text-amber-700 text-sm dark:text-amber-400">
          <TriangleAlertIcon className="mt-0.5 size-4 shrink-0" />
          No runtime is available yet. A worker must come online and report the models it can
          run; then choose one here.
        </p>
      ) : (
        <ul className="space-y-2">
          {rows.map((row, index) => (
            <RuntimeRow
              canRemove={rows.length > 1}
              catalog={catalog}
              index={index}
              key={row.key}
              onChange={(patch) => onChange(changeRow(rows, row.key, patch))}
              onRemove={() => removeRow(row.key)}
              row={row}
              turns={turnsNote(row, rows, catalog)}
            />
          ))}
        </ul>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          disabled={
            catalog.length === 0 ||
            rows.length >= AGENT_LIMITS.runtimes ||
            next === null
          }
          onClick={addRow}
          size="sm"
          type="button"
          variant="outline"
        >
          <PlusIcon />
          Add model
        </Button>
        {rows.length >= AGENT_LIMITS.runtimes && (
          <span className="text-muted-foreground text-xs">
            At most {AGENT_LIMITS.runtimes} models.
          </span>
        )}
        {!ready && catalog.length > 0 && (
          <span className="text-muted-foreground text-xs">
            Add a model to make your director runnable.
          </span>
        )}
      </div>
    </div>
  );
}

/** One model: its priority, runtime, name and thinking level. */
function RuntimeRow({
  row,
  index,
  catalog,
  turns,
  canRemove,
  onChange,
  onRemove,
}: {
  row: ModelRow;
  index: number;
  catalog: RuntimeInfo[];
  /** Which models it takes turns with. */
  turns: string | null;
  canRemove: boolean;
  onChange: (patch: Partial<ModelRow>) => void;
  onRemove: () => void;
}) {
  const runtime = catalog.find((entry) => entry.id === row.runtime);
  const model = runtime?.models.find((entry) => entry.id === row.model);
  const name = `Model ${index + 1}`;
  // The model's levels, plus a saved one it no longer offers so the picker
  // still shows it (the server reports the problem).
  const kind = model?.thinking?.kind;
  const levels = model?.thinking?.levels ?? [];
  const stale = row.thinking && !levels.includes(row.thinking) ? [row.thinking] : [];
  const levelItems = [
    { value: DEFAULT_LEVEL, label: defaultLevelLabel(model?.thinking) },
    ...[...levels, ...stale].map((level) => ({
      value: level,
      label: capitalize(levelLabel(level, kind)),
    })),
  ];
  return (
    <li className={cn("space-y-2 rounded-lg border bg-card p-3", !model && "border-destructive/40")}>
      <div className="flex flex-wrap items-center gap-2">
        <PrioritySelect
          className="w-full sm:w-30"
          label={`${name} priority`}
          onChange={(priority) => onChange({ priority })}
          value={row.priority}
        />
        <Select
          items={catalog.map((entry) => ({ value: entry.id, label: entry.name }))}
          onValueChange={(value) => {
            if (typeof value !== "string") return;
            const next = catalog.find((entry) => entry.id === value);
            onChange({ runtime: value, model: next?.models[0]?.id ?? "", thinking: undefined });
          }}
          value={row.runtime}
        >
          <SelectTrigger aria-label={`${name} runtime`} className="min-w-40 flex-1 sm:flex-none">
            <SelectValue placeholder="Runtime" />
          </SelectTrigger>
          <SelectContent>
            {catalog.map((entry) => (
              <SelectItem key={entry.id} value={entry.id}>
                {entry.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Select
          items={(runtime?.models ?? []).map((entry) => ({
            value: entry.id,
            label: entry.name,
          }))}
          onValueChange={(value) => {
            if (typeof value !== "string") return;
            // Keep the level when the new model offers it too.
            const next = runtime?.models.find((entry) => entry.id === value);
            const keeps = row.thinking && next?.thinking?.levels.includes(row.thinking);
            onChange({ model: value, thinking: keeps ? row.thinking : undefined });
          }}
          value={row.model}
        >
          <SelectTrigger aria-label={name} className="min-w-40 flex-1">
            <SelectValue placeholder="Model" />
          </SelectTrigger>
          <SelectContent>
            {(runtime?.models ?? []).map((entry) => (
              <SelectItem key={entry.id} value={entry.id}>
                {entry.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {levelItems.length > 1 && (
          <Select
            items={levelItems}
            onValueChange={(value) => {
              if (typeof value !== "string") return;
              onChange({ thinking: value === DEFAULT_LEVEL ? undefined : value });
            }}
            value={row.thinking ?? DEFAULT_LEVEL}
          >
            <SelectTrigger
              aria-label={`${name} ${levelNoun(model?.thinking)}`}
              className="min-w-36 flex-1 sm:flex-none"
            >
              <SelectValue placeholder={capitalize(levelNoun(model?.thinking))} />
            </SelectTrigger>
            <SelectContent>
              {levelItems.map((item) => (
                <SelectItem key={item.value} value={item.value}>
                  {item.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
        <div className="ml-auto flex">
          <Button
            aria-label={`Remove ${name.toLowerCase()}`}
            disabled={!canRemove}
            onClick={onRemove}
            size="icon-sm"
            type="button"
            variant="ghost"
          >
            <XIcon />
          </Button>
        </div>
      </div>
      {runtime ? (
        <p className="text-muted-foreground text-xs sm:pl-32">
          {turns && <span className="text-foreground">{turns} </span>}
          {runtime.description}
        </p>
      ) : (
        <p className="flex items-center gap-1.5 text-destructive text-xs sm:pl-32">
          <TriangleAlertIcon className="size-3.5" />
          This runtime is no longer available. Choose another one.
        </p>
      )}
    </li>
  );
}
