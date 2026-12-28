import { useCallback, useLayoutEffect, useRef, useState } from "react";

/**
 * What `read` answers, for a list that is read often. Answers can arrive in
 * another order than they were asked for: one from before the last `change`
 * here (an archive, a pin) would undo it on the screen, so it is read again.
 */
export function useLatestRead<T>(read: () => Promise<T>, failed: string) {
  /** `null` until the first read. */
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const readRef = useRef(read);
  useLayoutEffect(() => {
    readRef.current = read;
  });

  const reads = useRef({ started: 0, shown: 0, changes: 0 });
  const refresh = useCallback(async () => {
    const state = reads.current;
    for (;;) {
      const turn = ++state.started;
      const { changes } = state;
      let answer: T;
      try {
        answer = await readRef.current();
      } catch (err) {
        if (turn > state.shown) setError(err instanceof Error ? err.message : failed);
        return;
      }
      if (turn < state.shown) return;
      if (changes === state.changes) {
        state.shown = turn;
        setData(answer);
        setError(null);
        return;
      }
    }
  }, [failed]);

  /** Show a change the server has made, without waiting for the next read. */
  const change = useCallback((next: (prev: T | null) => T | null) => {
    reads.current.changes += 1;
    setData(next);
  }, []);

  return { data, error, refresh, change };
}
