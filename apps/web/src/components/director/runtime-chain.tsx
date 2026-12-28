// The runtime chain editor shared by Settings → Director and the welcome
// setup: a director's primary runtime and model, its fallbacks, and each
// model's thinking or effort level (docs/directors.md §9).
import { ArrowDownIcon, ArrowUpIcon, PlusIcon, TriangleAlertIcon, XIcon } from "lucide-react";

import {
  capitalize,
  chainPosition,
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

/** One editable entry of the chain. `thinking` absent: the runtime's default level. */
export type ChainRow = { key: string; runtime: string; model: string; thinking?: string };

/**
 * Select value for "no level configured". Not `""`: Base UI shows the
 * placeholder for that. No runtime reports a level by this name.
 */
const DEFAULT_LEVEL = "__default__";

const rowKey = () => crypto.randomUUID();

export const rowsFromChoices = (choices: readonly RuntimeChoice[]): ChainRow[] =>
  choices.map((choice) => ({ key: rowKey(), ...choice }));

export const choicesFromRows = (rows: readonly ChainRow[]): RuntimeChoice[] =>
  rows.map(({ key: _key, ...choice }) => choice);

/** Every row names a runtime and model the catalog currently offers. */
export const isChainReady = (rows: readonly ChainRow[], catalog: readonly RuntimeInfo[]) =>
  rows.length > 0 &&
  rows.every((row) =>
    catalog.some(
      (runtime) =>
        runtime.id === row.runtime && runtime.models.some((model) => model.id === row.model)
    )
  );

/** A new fallback: the first runtime and model the chain doesn't already use. */
const emptyRow = (
  catalog: readonly RuntimeInfo[],
  rows: readonly ChainRow[]
): ChainRow | null => {
  for (const runtime of catalog) {
    for (const model of runtime.models) {
      if (rows.some((row) => row.runtime === runtime.id && row.model === model.id)) continue;
      return { key: rowKey(), runtime: runtime.id, model: model.id };
    }
  }
  return null;
};

/**
 * A director's exact list of runtime/model choices. The primary comes first;
 * adding, reordering or removing a row is the caller's to save.
 */
export function RuntimeChainEditor({
  catalog,
  rows,
  onChange,
}: {
  catalog: RuntimeInfo[];
  rows: ChainRow[];
  onChange: (rows: ChainRow[]) => void;
}) {
  const ready = isChainReady(rows, catalog);
  const nextRow = emptyRow(catalog, rows);

  const updateRow = (key: string, patch: Partial<ChainRow>) =>
    onChange(rows.map((row) => (row.key === key ? { ...row, ...patch } : row)));

  const moveRow = (index: number, by: -1 | 1) => {
    const next = [...rows];
    const [row] = next.splice(index, 1);
    if (!row) return;
    next.splice(index + by, 0, row);
    onChange(next);
  };

  const removeRow = (key: string) => onChange(rows.filter((row) => row.key !== key));

  const addRow = () => {
    if (rows.length >= AGENT_LIMITS.runtimes) return;
    if (!nextRow) return;
    onChange([...rows, nextRow]);
  };

  return (
    <div className="space-y-3">
      <p className="text-muted-foreground text-sm">
        The primary runtime first; the rest are fallbacks, tried when the ones before them
        can&apos;t run or fail before replying.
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
              canMoveDown={index < rows.length - 1}
              canMoveUp={index > 0}
              canRemove={rows.length > 1}
              catalog={catalog}
              index={index}
              key={row.key}
              onChange={(patch) => updateRow(row.key, patch)}
              onMove={(by) => moveRow(index, by)}
              onRemove={() => removeRow(row.key)}
              row={row}
            />
          ))}
        </ul>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          disabled={
            catalog.length === 0 ||
            rows.length >= AGENT_LIMITS.runtimes ||
            nextRow === null
          }
          onClick={addRow}
          size="sm"
          type="button"
          variant="outline"
        >
          <PlusIcon />
          {rows.length === 0 ? "Add a runtime" : "Add a fallback"}
        </Button>
        {rows.length >= AGENT_LIMITS.runtimes && (
          <span className="text-muted-foreground text-xs">
            At most {AGENT_LIMITS.runtimes} runtimes.
          </span>
        )}
        {!ready && catalog.length > 0 && (
          <span className="text-muted-foreground text-xs">
            Add a runtime and model to make your director runnable.
          </span>
        )}
      </div>
    </div>
  );
}

/** One entry of the runtime chain: runtime, model, thinking level and order. */
function RuntimeRow({
  row,
  index,
  catalog,
  canMoveUp,
  canMoveDown,
  canRemove,
  onChange,
  onMove,
  onRemove,
}: {
  row: ChainRow;
  index: number;
  catalog: RuntimeInfo[];
  canMoveUp: boolean;
  canMoveDown: boolean;
  canRemove: boolean;
  onChange: (patch: Partial<ChainRow>) => void;
  onMove: (by: -1 | 1) => void;
  onRemove: () => void;
}) {
  const runtime = catalog.find((entry) => entry.id === row.runtime);
  const model = runtime?.models.find((entry) => entry.id === row.model);
  const position = chainPosition(index);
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
        <span className="w-full font-medium text-[11px] text-muted-foreground uppercase tracking-wide sm:w-20">
          {position}
        </span>
        <Select
          items={catalog.map((entry) => ({ value: entry.id, label: entry.name }))}
          onValueChange={(value) => {
            if (typeof value !== "string") return;
            const next = catalog.find((entry) => entry.id === value);
            onChange({ runtime: value, model: next?.models[0]?.id ?? "", thinking: undefined });
          }}
          value={row.runtime}
        >
          <SelectTrigger aria-label={`${position} runtime`} className="min-w-40 flex-1 sm:flex-none">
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
          <SelectTrigger aria-label={`${position} model`} className="min-w-40 flex-1">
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
              aria-label={`${position} ${levelNoun(model?.thinking)}`}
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
        <div className="ml-auto flex gap-0.5">
          <Button
            aria-label={`Move ${position.toLowerCase()} up`}
            disabled={!canMoveUp}
            onClick={() => onMove(-1)}
            size="icon-sm"
            type="button"
            variant="ghost"
          >
            <ArrowUpIcon />
          </Button>
          <Button
            aria-label={`Move ${position.toLowerCase()} down`}
            disabled={!canMoveDown}
            onClick={() => onMove(1)}
            size="icon-sm"
            type="button"
            variant="ghost"
          >
            <ArrowDownIcon />
          </Button>
          <Button
            aria-label={`Remove ${position.toLowerCase()}`}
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
        <p className="text-muted-foreground text-xs sm:pl-22">{runtime.description}</p>
      ) : (
        <p className="flex items-center gap-1.5 text-destructive text-xs sm:pl-22">
          <TriangleAlertIcon className="size-3.5" />
          This runtime is no longer available. Choose another one.
        </p>
      )}
    </li>
  );
}
