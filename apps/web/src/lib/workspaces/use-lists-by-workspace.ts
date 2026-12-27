import { useCallback, useEffect, useRef, useState } from "react";

export type LoadedList<T> = {
  /** `null` until loaded. */
  list: T[] | null;
  failed: boolean;
};

const NOTHING: LoadedList<never> = { list: null, failed: false };

/**
 * Lists of several workspaces (their members, their labels), for a page that
 * shows things of many at once. `need` loads a workspace's the first time it
 * is asked for, and again after the page was left or loading failed.
 *
 * `load` must be stable.
 */
export function useListsByWorkspace<T>(load: (workspace: string) => Promise<T[]>) {
  /** By the workspace's slug. */
  const [lists, setLists] = useState<Record<string, LoadedList<T>>>({});
  const asked = useRef(new Set<string>());

  // Like everything a page shows, they are read again when it is shown again.
  useEffect(() => {
    const slugs = asked.current;
    return () => slugs.clear();
  }, []);

  const need = useCallback(
    (workspace: string) => {
      if (asked.current.has(workspace)) return;
      asked.current.add(workspace);
      load(workspace).then(
        (list) => setLists((prev) => ({ ...prev, [workspace]: { list, failed: false } })),
        () => {
          asked.current.delete(workspace);
          setLists((prev) => ({
            ...prev,
            [workspace]: { list: prev[workspace]?.list ?? null, failed: true },
          }));
        }
      );
    },
    [load]
  );
  const of = (workspace: string): LoadedList<T> => lists[workspace] ?? NOTHING;
  return { lists, of, need };
}
