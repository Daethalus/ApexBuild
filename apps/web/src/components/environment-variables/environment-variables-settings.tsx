import {
  PencilIcon,
  PlusIcon,
  Trash2Icon,
  TriangleAlertIcon,
  VariableIcon,
} from "lucide-react";
import { type FormEvent, useCallback, useEffect, useState } from "react";

import { SettingsGroup } from "@/components/settings/settings-page";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { request } from "@/lib/api-client";
import { isWorkspaceAdmin } from "@/lib/workspaces/types";
import {
  ENV_VAR_LIMITS,
  type EnvironmentVariable,
  type EnvironmentVariableResponse,
  type EnvironmentVariablesInfo,
} from "@apex/protocol/env-vars";

import { WorkspacePage } from "../workspaces/workspace-page";
import { useWorkspaces } from "../workspaces/workspaces-provider";

const message = (err: unknown, fallback: string) => (err instanceof Error ? err.message : fallback);

const when = (iso: string) => {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString();
};

/**
 * Workspace → Environment variables (docs/environment-variables.md):
 * the encrypted name/value pairs injected into every agent run's sandbox
 * environment. Values are write-only: once saved only the name is shown.
 * Admins add, change and remove them; members see the names read-only.
 */
export function EnvironmentVariablesSettings() {
  const { workspace, role } = useWorkspaces();
  const admin = role !== null && isWorkspaceAdmin(role);
  const apiBase = workspace ? `/api/workspaces/${workspace.slug}/environment-variables` : null;
  const [info, setInfo] = useState<EnvironmentVariablesInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [editing, setEditing] = useState<EnvironmentVariable | "new" | null>(null);
  const [deleting, setDeleting] = useState<EnvironmentVariable | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    if (!apiBase) return;
    try {
      setInfo(await request<EnvironmentVariablesInfo>(apiBase));
      setError(null);
    } catch (err) {
      setError(message(err, "Could not load the environment variables."));
    } finally {
      setLoading(false);
    }
  }, [apiBase]);

  useEffect(() => {
    if (!apiBase) return;
    let cancelled = false;
    request<EnvironmentVariablesInfo>(apiBase).then(
      (loaded) => {
        if (cancelled) return;
        setInfo(loaded);
        setError(null);
        setLoading(false);
      },
      (err) => {
        if (cancelled) return;
        setError(message(err, "Could not load the environment variables."));
        setLoading(false);
      }
    );
    return () => {
      cancelled = true;
    };
  }, [apiBase]);

  const remove = async () => {
    if (!apiBase || !deleting) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await request<void>(`${apiBase}/${encodeURIComponent(deleting.name)}`, { method: "DELETE" });
      setNotice(`Removed ${deleting.name}. Runs queued from now on don't get it.`);
      setDeleting(null);
      await load();
    } catch (err) {
      setError(message(err, "Could not remove it."));
    } finally {
      setBusy(false);
    }
  };

  return (
    <WorkspacePage
      actions={
        admin && (
          <Button disabled={!info} onClick={() => setEditing("new")} size="sm">
            <PlusIcon />
            Add variable
          </Button>
        )
      }
      slug="environment-variables"
    >
      {info?.developmentKey && (
        <div className="mb-6 flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/5 p-3 text-sm">
          <TriangleAlertIcon className="mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-400" />
          <p>
            Values are encrypted with the development key. Set{" "}
            <code className="font-mono">APEX_SECRETS_KEY</code> before storing real secrets.
          </p>
        </div>
      )}
      {error && (
        <div className="mb-6 flex items-center gap-3 rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm">
          <p className="min-w-0 flex-1 text-destructive" role="alert">
            {error}
          </p>
          <Button onClick={() => void load()} size="sm" variant="outline">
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
          Loading the environment variables…
        </p>
      ) : (
        info && (
          <div className="space-y-4">
            <SettingsGroup title="Variables">
              <div className="flex items-start gap-3 py-4">
                <div className="min-w-0 flex-1">
                  <p className="font-medium text-sm">Sandbox environment variables</p>
                  <p className="mt-1 text-muted-foreground text-sm">
                    Every run started in this workspace gets these in its sandbox environment: managers, subagents,
                    task sessions and workflow nodes (not the director). Values are encrypted at rest and never shown
                    again; only their names are kept here. Scripts and tools in the sandbox read them as environment
                    variables, so nothing goes in a repository or a chat message.{admin ? "" : " Only workspace admins can add, change or remove them."}
                  </p>
                </div>
              </div>
              {info.variables.length === 0 ? (
                <p className="py-5 text-muted-foreground text-sm">
                  No environment variables yet.{admin ? "" : " A workspace admin adds them."}
                </p>
              ) : (
                info.variables.map((variable) => (
                  <div className="flex min-w-0 items-center gap-3 py-4" key={variable.name}>
                    <VariableIcon className="size-4 shrink-0 text-muted-foreground" />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="truncate font-mono font-medium text-sm">{variable.name}</span>
                        <Badge variant={variable.readable ? "secondary" : "destructive"}>
                          {variable.readable ? "Saved" : "Unreadable"}
                        </Badge>
                      </div>
                      <p className="text-muted-foreground text-xs">
                        {variable.readable
                          ? `Value saved (hidden) · updated ${when(variable.updatedAt)}`
                          : `The saved value can't be decrypted with the current key; set it again (updated ${when(variable.updatedAt)})`}
                      </p>
                    </div>
                    {admin && (
                      <>
                        <Button
                          aria-label={`Edit ${variable.name}`}
                          onClick={() => setEditing(variable)}
                          size="icon-sm"
                          title="Set a new value"
                          variant="ghost"
                        >
                          <PencilIcon />
                        </Button>
                        <Button
                          aria-label={`Remove ${variable.name}`}
                          onClick={() => setDeleting(variable)}
                          size="icon-sm"
                          variant="ghost"
                        >
                          <Trash2Icon />
                        </Button>
                      </>
                    )}
                  </div>
                ))
              )}
            </SettingsGroup>
            {info.variables.length > 0 && (
              <p className="text-muted-foreground text-xs">
                Changes apply to runs queued after them; a run already queued or running keeps the values it started
                with. Values are masked in run logs, transcripts and tool output where they appear.
              </p>
            )}
          </div>
        )
      )}

      <Dialog onOpenChange={(open) => !open && setEditing(null)} open={editing !== null}>
        {editing !== null && apiBase && (
          <EnvironmentVariableDialog
            apiBase={apiBase}
            key={editing === "new" ? "new" : editing.name}
            onSaved={async (variable, created) => {
              setEditing(null);
              setNotice(
                `${created ? "Added" : "Updated"} ${variable.name}. Runs queued from now on get the ${
                  created ? "new variable" : "new value"
                } in their sandbox environment.`
              );
              await load();
            }}
            variable={editing === "new" ? null : editing}
          />
        )}
      </Dialog>

      <Dialog onOpenChange={(open) => !open && setDeleting(null)} open={deleting !== null}>
        {deleting && (
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Remove {deleting.name}?</DialogTitle>
              <DialogDescription>
                Runs queued from now on no longer get {deleting.name} in their sandbox environment. Runs already queued
                keep the value they started with.
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <DialogClose render={<Button variant="outline" />}>Cancel</DialogClose>
              <Button disabled={busy} onClick={() => void remove()} variant="destructive">
                {busy && <Spinner />}
                Remove
              </Button>
            </DialogFooter>
          </DialogContent>
        )}
      </Dialog>
    </WorkspacePage>
  );
}

/** Add a variable, or replace the value of an existing one (the saved value is never shown). */
function EnvironmentVariableDialog({
  apiBase,
  variable,
  onSaved,
}: {
  apiBase: string;
  variable: EnvironmentVariable | null;
  onSaved: (variable: EnvironmentVariable, created: boolean) => void;
}) {
  const [name, setName] = useState(variable?.name ?? "");
  const [value, setValue] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setError(null);
    const target = (variable?.name ?? name).trim();
    if (!variable && !target) {
      setError("Enter a name for the environment variable.");
      return;
    }
    if (!value.trim()) {
      setError("Enter a value.");
      return;
    }
    setSaving(true);
    try {
      const result = await request<EnvironmentVariableResponse>(
        `${apiBase}/${encodeURIComponent(target)}`,
        { method: "PUT", body: JSON.stringify({ value }) }
      );
      onSaved(result.variable, !variable);
    } catch (err) {
      setError(message(err, "Could not save the environment variable."));
      setSaving(false);
    }
  };

  return (
    <DialogContent className="sm:max-w-md">
      <form className="grid gap-4" onSubmit={(event) => void submit(event)}>
        <DialogHeader>
          <DialogTitle>{variable ? `Set a new value for ${variable.name}` : "Add an environment variable"}</DialogTitle>
          <DialogDescription>
            {variable
              ? "The saved value is never shown. Enter a new value to replace it."
              : "The value is encrypted and never shown again. Every run queued in this workspace gets it in its sandbox environment."}
          </DialogDescription>
        </DialogHeader>
        {!variable && (
          <label className="grid gap-1.5 text-sm">
            <span className="font-medium">Name</span>
            <Input
              autoComplete="off"
              autoFocus
              className="font-mono"
              id="env-var-name"
              maxLength={ENV_VAR_LIMITS.nameMax}
              onChange={(event) => setName(event.target.value)}
              placeholder="ELEVENLABS_API_KEY"
              required
              value={name}
            />
            <span className="text-muted-foreground text-xs">
              Letters, digits and underscores, starting with a letter or underscore.
            </span>
          </label>
        )}
        <label className="grid gap-1.5 text-sm">
          <span className="font-medium">{variable ? "New value" : "Value"}</span>
          <Input
            autoComplete="off"
            autoFocus={Boolean(variable)}
            id="env-var-value"
            maxLength={ENV_VAR_LIMITS.valueMax}
            onChange={(event) => setValue(event.target.value)}
            placeholder={variable ? "Enter a new value" : "Paste the value"}
            type="password"
            value={value}
          />
          <span className="text-muted-foreground text-xs">
            One line. Values are encrypted at rest and never returned to the browser.
          </span>
        </label>
        {error && (
          <p className="text-destructive text-sm" role="alert">
            {error}
          </p>
        )}
        <DialogFooter>
          <DialogClose render={<Button type="button" variant="outline" />}>Cancel</DialogClose>
          <Button disabled={saving} type="submit">
            {saving && <Spinner />}
            {variable ? "Save" : "Add"}
          </Button>
        </DialogFooter>
      </form>
    </DialogContent>
  );
}
