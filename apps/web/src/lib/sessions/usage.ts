// What runs used, added up: the session panel's totals and their breakdown.
import { addTokens, type ContextUse, type RunStats, type SessionRun, type TokenCounts } from "@apex/protocol/sessions";

export type Usage = Omit<RunStats, "context"> & {
  /** Time spent working: runs at the same time each count in full, waiting between runs doesn't. */
  elapsedMs: number;
};

/** How long a run worked; one still working is measured up to `now`, `null` until it is known. */
function elapsedOf(run: SessionRun, now: number | null): number {
  if (!run.startedAt) return 0;
  const end = run.finishedAt ? Date.parse(run.finishedAt) : now;
  // Never negative: the server's clock may be ahead of this one.
  return end === null ? 0 : Math.max(0, end - Date.parse(run.startedAt));
}

/** The sum of what runs used. What none of them reported stays absent. */
export function sumUsage(runs: SessionRun[], now: number | null): Usage {
  const sum = (key: "costUsd" | "compactions") => {
    const known = runs.flatMap((run) => run[key] ?? []);
    return known.length ? known.reduce((a, b) => a + b, 0) : undefined;
  };
  const tokens = runs.flatMap((run) => run.tokens ?? []);
  return {
    tokens: tokens.length ? tokens.reduce(addTokens) : undefined,
    costUsd: sum("costUsd"),
    compactions: sum("compactions"),
    elapsedMs: runs.reduce((ms, run) => ms + elapsedOf(run, now), 0),
  };
}

/** What the agent these runs belong to holds in its context now: each run goes on from the last one's. */
export function currentContext(runs: SessionRun[]): ContextUse | undefined {
  const last = runs.findLast((run) => run.context);
  if (!last?.context || last.context.window) return last?.context;
  // An SDK may know the window only later in a run; an earlier run's is the same model's.
  const known = runs.findLast((run) => run.model === last.model && run.context?.window);
  return { ...last.context, window: known?.context?.window };
}

/** How full a context is in whole percents, or undefined when its window isn't known. */
export function contextPercent({ tokens, window }: ContextUse) {
  return window ? Math.min(100, Math.round((tokens / window) * 100)) : undefined;
}

/** What each kind of token is called, in the order they are shown. */
export const TOKEN_KINDS: { kind: keyof TokenCounts; label: string; hint: string }[] = [
  { kind: "input", label: "Input", hint: "Sent to the model at the full price" },
  { kind: "cacheWrite", label: "Cache write", hint: "Sent to the model and stored in its cache" },
  { kind: "cacheRead", label: "Cache read", hint: "Read again from the model's cache, at a fraction of the price" },
  { kind: "output", label: "Output", hint: "Written by the model, its thinking included" },
];

/** "950", "12.3k", "4.56M"; a dash when it isn't known. */
export function formatTokens(tokens: number | undefined) {
  if (tokens === undefined) return "—";
  if (tokens < 1_000) return String(tokens);
  // What would round to "1000.0k" is a million.
  return tokens < 999_950 ? `${(tokens / 1_000).toFixed(1)}k` : `${(tokens / 1_000_000).toFixed(2)}M`;
}

/** "$12.35", or "$0.0421" below a dollar; a dash when it isn't known. */
export function formatCost(costUsd: number | undefined) {
  if (costUsd === undefined) return "—";
  return `$${costUsd.toFixed(costUsd === 0 || costUsd >= 1 ? 2 : 4)}`;
}
