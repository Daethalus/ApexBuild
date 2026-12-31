import { useCallback, useEffect, useRef } from "react";

/** A function that never changes and calls the latest `fn`. */
export function useStable<A extends unknown[]>(fn: (...args: A) => void) {
  const latest = useRef(fn);
  useEffect(() => {
    latest.current = fn;
  });
  return useCallback((...args: A) => latest.current(...args), []);
}
