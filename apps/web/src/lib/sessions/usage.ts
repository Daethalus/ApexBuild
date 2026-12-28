// What runs used, added up: the session panel's totals and their breakdown.
import type { RunStats, SessionRun } from "@apex/protocol/sessions";

export type Usage = RunStats & {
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

/** The sum of what runs used. Tokens and cost stay absent when none of them reported any. */
export function sumUsage(runs: SessionRun[], now: number | null): Usage {
  const sum = (key: keyof RunStats) => {
    const known = runs.flatMap((run) => run[key] ?? []);
    return known.length ? known.reduce((a, b) => a + b, 0) : undefined;
  };
  return {
    tokens: sum("tokens"),
    costUsd: sum("costUsd"),
    elapsedMs: runs.reduce((ms, run) => ms + elapsedOf(run, now), 0),
  };
}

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
