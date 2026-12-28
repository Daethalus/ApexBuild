import { CheckIcon, CopyIcon } from "lucide-react";
import { type FormEvent, type KeyboardEvent, useEffect, useState } from "react";

import { SettingsGroup, SettingsPageHeader, SettingsRow } from "@/components/settings/settings-page";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { useAppMode } from "@/lib/app-mode";
import { WORKSPACE_DESCRIPTION_LIMIT, WORKSPACE_NAME_LIMIT, type WorkspaceMembership } from "@/lib/workspaces/types";

import { WorkspaceOrganization } from "./workspace-organization";
import { useWorkspaces } from "./workspaces-provider";

export function WorkspaceGeneralSettings() {
  const { workspace, error, refresh } = useWorkspaces();
  return (
    <>
      <SettingsPageHeader slug="general" />
      {workspace ? <GeneralForm key={workspace.id} workspace={workspace} /> : error ? (
        <div className="flex items-center gap-3 rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm">
          <p className="text-destructive" role="alert">{error}</p>
          <Button className="ml-auto" onClick={() => void refresh()} size="sm" variant="outline">Try again</Button>
        </div>
      ) : <p className="flex items-center gap-2 text-muted-foreground text-sm"><Spinner />Loading workspace settings…</p>}
    </>
  );
}

type SaveStatus = "idle" | "saving" | "saved";

function GeneralForm({ workspace }: { workspace: WorkspaceMembership }) {
  const local = useAppMode() === "local";
  const { updateWorkspace } = useWorkspaces();
  const [name, setName] = useState(workspace.name);
  const [description, setDescription] = useState(workspace.description);
  const [status, setStatus] = useState<SaveStatus>("idle");
  const [error, setError] = useState<string | null>(null);
  const dirty = name !== workspace.name || description !== workspace.description;
  const saving = status === "saving";

  // Let the "saved" confirmation linger briefly before the bar slides away.
  useEffect(() => {
    if (status !== "saved") return;
    const timer = setTimeout(() => setStatus("idle"), 2000);
    return () => clearTimeout(timer);
  }, [status]);

  const edit = (apply: () => void) => {
    apply();
    setError(null);
    if (status === "saved") setStatus("idle");
  };

  const discard = () => edit(() => {
    setName(workspace.name);
    setDescription(workspace.description);
  });

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (saving || !dirty || !name.trim()) return;
    setStatus("saving");
    setError(null);
    try {
      await updateWorkspace({ name, description });
      setName(name.replace(/\s+/g, " ").trim());
      setDescription(description.trim());
      setStatus("saved");
    } catch (error) {
      setError(error instanceof Error ? error.message : "Could not save workspace settings.");
      setStatus("idle");
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLFormElement>) => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
      event.preventDefault();
      event.currentTarget.requestSubmit();
    }
  };

  return (
    <form className="space-y-10" onKeyDown={onKeyDown} onSubmit={submit}>
      <SettingsGroup title="Profile">
        <SettingsRow description="Appears in the workspace switcher." htmlFor="workspace-name" label="Name">
          <Input
            aria-describedby="workspace-name-description"
            disabled={saving}
            id="workspace-name"
            maxLength={WORKSPACE_NAME_LIMIT}
            onChange={(event) => edit(() => setName(event.target.value))}
            required
            value={name}
          />
        </SettingsRow>
        <SettingsRow description="A short note on what this workspace is for." htmlFor="workspace-description" label="Description">
          <Textarea
            aria-describedby="workspace-description-description"
            className="min-h-24"
            disabled={saving}
            id="workspace-description"
            maxLength={WORKSPACE_DESCRIPTION_LIMIT}
            onChange={(event) => edit(() => setDescription(event.target.value))}
            placeholder="What is this workspace for?"
            rows={4}
            value={description}
          />
          <p className="mt-1.5 text-right text-muted-foreground text-xs tabular-nums">
            {description.length}/{WORKSPACE_DESCRIPTION_LIMIT}
          </p>
        </SettingsRow>
      </SettingsGroup>

      <SettingsGroup title="Details">
        {!local && <WorkspaceOrganization workspace={workspace} />}
        <SettingsRow description="Identifies this workspace in API requests." label="Workspace ID">
          <div className="flex h-8 items-center gap-2 rounded-lg border bg-muted/40 pr-0.5 pl-2.5">
            <code className="min-w-0 flex-1 truncate font-mono text-muted-foreground text-xs">{workspace.id}</code>
            <CopyButton label="Copy workspace ID" value={workspace.id} />
          </div>
        </SettingsRow>
        <SettingsRow label="Created">
          <p className="text-sm">
            {new Date(workspace.createdAt).toLocaleDateString(undefined, { year: "numeric", month: "long", day: "numeric" })}
          </p>
        </SettingsRow>
      </SettingsGroup>

      <p aria-live="polite" className="sr-only">
        {error ?? (status === "saved" ? "Changes saved" : "")}
      </p>
      {(dirty || status !== "idle" || error) && (
        <div className="fade-in-0 slide-in-from-bottom-2 sticky bottom-6 z-10 flex animate-in items-center gap-3 rounded-xl border bg-popover py-2 pr-2 pl-4 text-popover-foreground shadow-lg duration-200">
          {status === "saved" && !dirty ? (
            <p className="flex items-center gap-2 py-1 text-sm">
              <CheckIcon className="size-4 text-emerald-600 dark:text-emerald-400" />Changes saved
            </p>
          ) : (
            <>
              <p className={error ? "min-w-0 flex-1 text-destructive text-sm" : "min-w-0 flex-1 text-sm"}>
                {error ?? "You have unsaved changes"}
              </p>
              <Button disabled={saving || !dirty} onClick={discard} type="button" variant="ghost">Discard</Button>
              <Button disabled={saving || !dirty || !name.trim()} type="submit">
                {saving && <Spinner />}{saving ? "Saving…" : "Save changes"}
              </Button>
            </>
          )}
        </div>
      )}
    </form>
  );
}

function CopyButton({ value, label }: { value: string; label: string }) {
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
    } catch {
      // Clipboard access can be denied; the ID stays selectable as text.
    }
  };

  return (
    <Button aria-label={copied ? "Copied" : label} onClick={() => void copy()} size="icon-sm" type="button" variant="ghost">
      {copied ? <CheckIcon /> : <CopyIcon />}
    </Button>
  );
}
