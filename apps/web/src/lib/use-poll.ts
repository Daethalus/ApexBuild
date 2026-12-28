import { useCallback, useEffect, useEffectEvent, useRef, useState } from "react";

/**
 * Read something again and again while the tab and the page are visible, and
 * as soon as they are shown again. `every` gives the pause after an answer, in
 * milliseconds, by what the answer was (null when there was none yet), or null
 * to stop asking. `load` must be stable: a new one starts over.
 *
 * `put` shows what a save answered. A read that was on its way then may still
 * have the old state, so its answer is dropped.
 */
export function usePoll<T>(load: () => Promise<T>, every: (data: T | null) => number | null) {
  const [state, setState] = useState<{ data: T | null; at: number; error: string | null }>({
    data: null,
    at: 0,
    error: null,
  });
  const [attempt, setAttempt] = useState(0);
  const writes = useRef(0);
  const pause = useEffectEvent(every);

  useEffect(() => {
    let cancelled = false;
    let inFlight = false;
    let latest: T | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = async () => {
      if (cancelled || inFlight) return;
      inFlight = true;
      clearTimeout(timer);
      const before = writes.current;
      try {
        const data = await load();
        latest = data;
        if (!cancelled && before === writes.current) setState({ data, at: Date.now(), error: null });
      } catch (err) {
        const error = err instanceof Error ? err.message : "Couldn't reach the server";
        if (!cancelled) setState((last) => ({ ...last, error }));
      } finally {
        inFlight = false;
      }
      const next = pause(latest);
      if (!cancelled && !document.hidden && next !== null) timer = setTimeout(() => void read(), next);
    };
    const onVisibility = () => {
      if (!document.hidden) void read();
    };
    void read();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [load, attempt]);

  const reload = useCallback(() => setAttempt((n) => n + 1), []);
  const put = useCallback((change: (data: T | null) => T | null) => {
    writes.current++;
    setState((last) => ({ data: change(last.data), at: Date.now(), error: null }));
  }, []);
  return { ...state, reload, put };
}
