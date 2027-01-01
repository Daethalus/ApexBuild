// Settings → Director (docs/directors.md §9): the account-level agent's name,
// instructions and runtime chain, and the way into its sessions. It runs with
// the user's model secrets (Settings → Model secrets, docs/user-ownership.md).
// The director belongs to the account, so this page lives at
// `/settings/director`, under no workspace.
import { SparklesIcon } from "lucide-react";
import { useRouter } from "@/lib/navigation";
import { type FormEvent, useCallback, useEffect, useState } from "react";

import { IssueList } from "@/components/agents/shared";
import { choicesFromRows, type ModelRow, rowsFromChoices } from "@/components/agents/model-priority";
import { isChainReady, RuntimeChainEditor } from "@/components/director/runtime-chain";
import { SettingsGroup, SettingsPageHeader, SettingsRow } from "@/components/settings/settings-page";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { agentsApi } from "@/lib/agents/client";
import { useSessions } from "@/components/sessions/sessions-provider";
import { directorApi } from "@/lib/director/client";
import { sessionHref } from "@/lib/workspaces/links";
import { AGENT_LIMITS, type RuntimeInfo } from "@apex/protocol/agents";
import type { DirectorAgent } from "@apex/protocol/director";

type Draft = { name: string; instructions: string; runtimes: ModelRow[] };

const draftOf = (director: DirectorAgent): Draft => ({
  name: director.name,
  instructions: director.instructions,
  runtimes: rowsFromChoices(director.runtimes),
});

export function DirectorSettings() {
  const router = useRouter();
  const { createSession } = useSessions();
  const [director, setDirector] = useState<DirectorAgent | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [catalog, setCatalog] = useState<RuntimeInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [starting, setStarting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const apply = useCallback((loaded: DirectorAgent, runtimes: RuntimeInfo[]) => {
    setDirector(loaded);
    setDraft(draftOf(loaded));
    setCatalog(runtimes);
  }, []);

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      const [loaded, runtimes] = await Promise.all([directorApi.get(), agentsApi.runtimes()]);
      apply(loaded, runtimes);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : "Could not load your director.");
    } finally {
      setLoading(false);
    }
  }, [apply]);

  // The first load runs in the effect itself (not through a callback that sets
  // state synchronously), and `load` serves the retry button.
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
        setLoadError(err instanceof Error ? err.message : "Could not load your director.");
        setLoading(false);
      }
    );
    return () => {
      cancelled = true;
    };
  }, [apply]);

  const chainReady = !!draft && isChainReady(draft.runtimes, catalog);

  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!draft || saving) return;
    setSaving(true);
    setFormError(null);
    setNotice(null);
    try {
      const updated = await directorApi.update({
        name: draft.name,
        instructions: draft.instructions,
        // While no runtime is available (no worker reported one yet) the
        // stored empty chain stays, so the rest of the settings still save.
        ...(chainReady && { runtimes: choicesFromRows(draft.runtimes) }),
      });
      setDirector(updated);
      setDraft(draftOf(updated));
      setNotice("Saved your director.");
    } catch (err) {
      setFormError(err instanceof Error ? err.message : "Could not save your director.");
    } finally {
      setSaving(false);
    }
  };

  /** Create a session and open it. */
  const start = async () => {
    if (starting) return;
    setStarting(true);
    setFormError(null);
    try {
      const session = await createSession({ kind: "director" });
      router.push(sessionHref(session.id));
    } catch (err) {
      setFormError(err instanceof Error ? err.message : "Could not start a director session.");
    } finally {
      setStarting(false);
    }
  };

  return (
    <>
      <SettingsPageHeader slug="director">
        <Button disabled={starting} onClick={() => void start()} size="sm">
          {starting ? <Spinner /> : <SparklesIcon />}
          Start a director session
        </Button>
      </SettingsPageHeader>

      {loadError && (
        <div className="mb-6 flex items-center gap-3 rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm">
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
      )}
      {notice && (
        <p aria-live="polite" className="mb-6 rounded-lg border bg-muted/40 p-3 text-sm">
          {notice}
        </p>
      )}

      {loading ? (
        <p className="flex items-center gap-2 text-muted-foreground text-sm">
          <Spinner />
          Loading your director…
        </p>
      ) : director && draft ? (
        <div className="space-y-10">
          <form className="space-y-8" onSubmit={save}>
            <SettingsGroup title="Identity">
              <SettingsRow
                description="What the director is called in its sessions and in the settings."
                htmlFor="director-name"
                label="Name"
              >
                <Input
                  id="director-name"
                  maxLength={AGENT_LIMITS.name}
                  onChange={(event) => setDraft({ ...draft, name: event.target.value })}
                  value={draft.name}
                />
              </SettingsRow>
              <SettingsRow
                description="The system prompt. It works as you, within your own access, so say how you want it to work and what it should do without asking."
                htmlFor="director-instructions"
                label="Instructions"
              >
                <Textarea
                  className="min-h-64 font-mono text-[13px]"
                  id="director-instructions"
                  maxLength={AGENT_LIMITS.instructions}
                  onChange={(event) =>
                    setDraft({ ...draft, instructions: event.target.value })
                  }
                  value={draft.instructions}
                />
              </SettingsRow>
            </SettingsGroup>

            <SettingsGroup title="Models">
              <div className="py-4">
                <RuntimeChainEditor
                  catalog={catalog}
                  onChange={(runtimes) =>
                    setDraft((current) => current && { ...current, runtimes })
                  }
                  rows={draft.runtimes}
                />
              </div>
            </SettingsGroup>

            {director.issues.length > 0 && <IssueList issues={director.issues} />}

            {formError && (
              <p className="text-destructive text-sm" role="alert">
                {formError}
              </p>
            )}

            <div className="flex items-center gap-3">
              <Button disabled={saving} type="submit">
                {saving && <Spinner />}
                {saving ? "Saving…" : "Save"}
              </Button>
              {notice && <span className="text-muted-foreground text-sm">{notice}</span>}
            </div>
          </form>
        </div>
      ) : null}
    </>
  );
}

