import { useEffect, useState } from "react";

/** "1m 05s" between two ISO times; no end means the ticking `now`. */
export function formatElapsed(from: string, to: string | undefined, now: number | null) {
  const start = Date.parse(from);
  const end = to ? Date.parse(to) : now;
  if (end === null) return "";
  const s = Math.max(0, Math.round((end - start) / 1000));
  return s >= 60 ? `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s` : `${s}s`;
}

/** A clock that ticks every `intervalMs`, for elapsed times; `null` until mounted. */
export function useNow(intervalMs = 1_000) {
  const [now, setNow] = useState<number | null>(null);
  useEffect(() => {
    const tick = () => setNow(Date.now());
    const first = setTimeout(tick, 0);
    const timer = setInterval(tick, intervalMs);
    return () => {
      clearTimeout(first);
      clearInterval(timer);
    };
  }, [intervalMs]);
  return now;
}
