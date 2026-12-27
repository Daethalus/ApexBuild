import { useCallback, useSyncExternalStore } from "react";

// Preferences live in localStorage when it is available, and in memory
// otherwise, so they still apply for the rest of the visit.
const memory = new Map<string, string>();
const listeners = new Set<() => void>();

function readPreference(key: string) {
  if (memory.has(key)) return memory.get(key) ?? null;
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  window.addEventListener("storage", listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", listener);
  };
}

/** A per-browser view preference (one of `allowed`), e.g. board or list. */
export function usePreference<T extends string>(
  key: string,
  fallback: T,
  allowed: readonly T[]
): [T, (value: T) => void] {
  const stored = useSyncExternalStore(
    subscribe,
    () => readPreference(key),
    () => null
  );
  const value = allowed.includes(stored as T) ? (stored as T) : fallback;
  const set = useCallback(
    (next: T) => {
      memory.set(key, next);
      try {
        localStorage.setItem(key, next);
      } catch {
        // Kept in memory only.
      }
      for (const listener of listeners) listener();
    },
    [key]
  );
  return [value, set];
}
