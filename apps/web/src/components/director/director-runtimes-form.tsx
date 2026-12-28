// The welcome setup's "Runtimes and model" step: choose the runtime and model
// the signed-in user's director starts with. It saves each valid change as
// it is made (docs/directors.md §9); the director's name and instructions
// stay in Settings → Director.
import { useCallback, useEffect, useRef, useState } from "react";

import { IssueList } from "@/components/agents/shared";
import {
  type ChainRow,
  choicesFromRows,
  isChainReady,
  rowsFromChoices,
  RuntimeChainEditor,
} from "@/components/director/runtime-chain";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { agentsApi } from "@/lib/agents/client";
import { directorApi } from "@/lib/director/client";
import type { RuntimeInfo } from "@apex/protocol/agents";
import type { DirectorAgent } from "@apex/protocol/director";

/** A director can run when its chain resolves to at least one usable entry. */
const configured = (director: DirectorAgent) =>
  director.runtimes.length > 0 && !director.issues.some((issue) => issue.level === "error");

export function DirectorRuntimesForm({
  onConfiguredChange,
}: {
  /** Whether the director can run, once loaded or after a save. */
  onConfiguredChange?: (configured: boolean) => void;
} = {}) {
  const [catalog, setCatalog] = useState<RuntimeInfo[]>([]);
  const [rows, setRows] = useState<ChainRow[]>([]);
  const [director, setDirector] = useState<DirectorAgent | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // Saves run one at a time in the order the changes were made, so a slow
  // earlier PATCH can't overwrite a later choice; only the latest result
  // updates the page.
  const saveSeq = useRef(0);
  const saveQueue = useRef<Promise<void>>(Promise.resolve());

  const apply = useCallback(
    (loaded: DirectorAgent, runtimes: RuntimeInfo[]) => {
      setDirector(loaded);
      setRows(rowsFromChoices(loaded.runtimes));
      setCatalog(runtimes);
      onConfiguredChange?.(configured(loaded));
    },
    [onConfiguredChange]
  );

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      const [loaded, runtimes] = await Promise.all([directorApi.get(), agentsApi.runtimes()]);
      apply(loaded, runtimes);
    } catch (err) {
      setLoadError(
        err instanceof Error ? err.message : "Could not load your director's runtimes."
      );
    } finally {
      setLoading(false);
    }
  }, [apply]);

  useEffect(() => {
    let cancelled = false;
    Promise.all([directorApi.get(), agentsApi.runtimes()]).then(
      ([loaded, runtimes]) => {
        if (cancelled) return;
        apply(loaded, runtimes);
        setLoading(false);
      },
      (err) => {
        if (cancelled) return;
        setLoadError(
          err instanceof Error ? err.message : "Could not load your director's runtimes."
        );
        setLoading(false);
      }
    );
    return () => {
      cancelled = true;
    };
  }, [apply]);

  const changeRows = (next: ChainRow[]) => {
    setRows(next);
    setSaveError(null);
    setNotice(null);
    if (!isChainReady(next, catalog)) return;

    const runtimes = choicesFromRows(next);
    const seq = ++saveSeq.current;
    setSaving(true);
    saveQueue.current = saveQueue.current
      .catch(() => {})
      .then(async () => {
        try {
          const updated = await directorApi.update({ runtimes });
          if (seq !== saveSeq.current) return;
          setDirector(updated);
          setNotice("Saved your director's runtime and model.");
          onConfiguredChange?.(configured(updated));
        } catch (err) {
          if (seq !== saveSeq.current) return;
          setSaveError(
            err instanceof Error
              ? err.message
              : "Could not save your director's runtime and model."
          );
        } finally {
          if (seq === saveSeq.current) setSaving(false);
        }
      });
  };

  if (loadError) {
    return (
      <div className="flex items-center gap-3 rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm">
        <p className="min-w-0 flex-1 text-destructive" role="alert">
          {loadError}
        </p>
        <Button
          onClick={() => {
            setLoading(true);
            void load();
          }}
          size="sm"
          variant="outline"
        >
          Try again
        </Button>
      </div>
    );
  }

  if (loading) {
    return (
      <p className="flex items-center gap-2 text-muted-foreground text-sm">
        <Spinner />
        Loading your director&apos;s runtimes…
      </p>
    );
  }

  if (!director) return null;

  return (
    <div className="space-y-3">
      <RuntimeChainEditor catalog={catalog} onChange={changeRows} rows={rows} />
      {director.issues.length > 0 && <IssueList issues={director.issues} />}
      {saveError && (
        <p className="text-destructive text-sm" role="alert">
          {saveError}
        </p>
      )}
      <p aria-live="polite" className="min-h-5 text-muted-foreground text-xs">
        {saving ? (
          <span className="flex items-center gap-2">
            <Spinner />
            Saving…
          </span>
        ) : (
          notice
        )}
      </p>
    </div>
  );
}
