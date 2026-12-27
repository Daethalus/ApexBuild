import { useCallback, useEffect, useState } from "react";

import { useWorkspaceSlug } from "./use-workspace";

type Loaded<T> = { workspace: string; list: T[] };

/**
 * A list the page's workspace has (its members, labels or agents), read each
 * time the page is shown: `null` while it loads, empty when it couldn't be
 * read, so the page still works. Another workspace starts with `null`, and
 * what still arrives for the one before is never taken for its own.
 *
 * `load` must be stable. The second value changes the list here, after the
 * server took the change.
 */
export function useWorkspaceList<T>(
  load: (workspace: string) => Promise<T[]>
): [T[] | null, (change: (list: T[]) => T[]) => void] {
  const workspace = useWorkspaceSlug();
  const [loaded, setLoaded] = useState<Loaded<T> | null>(null);

  useEffect(() => {
    if (!workspace) return;
    let cancelled = false;
    load(workspace).then(
      (list) => {
        if (!cancelled) setLoaded({ workspace, list });
      },
      () => {
        if (!cancelled) {
          setLoaded((current) => (current?.workspace === workspace ? current : { workspace, list: [] }));
        }
      }
    );
    return () => {
      cancelled = true;
    };
  }, [load, workspace]);

  const change = useCallback(
    (update: (list: T[]) => T[]) =>
      setLoaded((current) =>
        current && current.workspace !== workspace
          ? current
          : { workspace, list: update(current?.list ?? []) }
      ),
    [workspace]
  );
  return [loaded?.workspace === workspace ? loaded.list : null, change];
}
