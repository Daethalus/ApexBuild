import { CheckIcon, CopyIcon } from "lucide-react";
import { type FormEvent, useCallback, useEffect, useState } from "react";

import { SaveBar, type SaveStatus, submitOnSave } from "@/components/settings/save-bar";
import { SettingsGroup, SettingsRow } from "@/components/settings/settings-page";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { useAppMode } from "@/lib/app-mode";
import {
  isWorkspaceAdmin,
  WORKSPACE_DESCRIPTION_LIMIT,
  WORKSPACE_NAME_LIMIT,
  type WorkspaceMembership,
} from "@/lib/workspaces/types";

import { WorkspaceDeletion } from "./workspace-deletion";
import { WorkspaceOrganization } from "./workspace-organization";
import { WorkspacePage } from "./workspace-page";
import { WorkspaceWorkers } from "./workspace-workers";
import { useWorkspaces } from "./workspaces-provider";

export function WorkspaceGeneralSettings() {
  const { workspace, workspaces, error, refresh } = useWorkspaces();
  return (
    <WorkspacePage slug="general">
      {workspace ? (
        <div className="space-y-10" key={workspace.id}>
          <GeneralForm workspace={workspace} />
          {isWorkspaceAdmin(workspace.role) && <WorkspaceDeletion workspace={workspace} />}
        </div>
      ) : error ? (
        <div className="flex items-center gap-3 rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm">
          <p className="text-destructive" role="alert">{error}</p>
          <Button className="ml-auto" onClick={() => void refresh()} size="sm" variant="outline">Try again</Button>
        </div>
      ) : workspaces ? (
        <p className="text-muted-foreground text-sm">This workspace was deleted, or you can no longer open it.</p>
      ) : <p className="flex items-center gap-2 text-muted-foreground text-sm"><Spinner />Loading workspace settings…</p>}
    </WorkspacePage>
  );
}

function GeneralForm({ workspace }: { workspace: WorkspaceMembership }) {
  const local = useAppMode() === "local";
  const { updateWorkspace } = useWorkspaces();
  const [name, setName] = useState(workspace.name);
  const [description, setDescription] = useState(workspace.description);
  const [workers, setWorkers] = useState(workspace.workers);
  const [status, setStatus] = useState<SaveStatus>("idle");
  const [error, setError] = useState<string | null>(null);
  const newWorkers = JSON.stringify(workers) !== JSON.stringify(workspace.workers);
  const dirty = name !== workspace.name || description !== workspace.description || newWorkers;
  const saving = status === "saving";

  const idle = useCallback(() => setStatus("idle"), []);

  const edit = (apply: () => void) => {
    apply();
    setError(null);
    if (status === "saved") setStatus("idle");
  };

  const discard = () => edit(() => {
    setName(workspace.name);
    setDescription(workspace.description);
    setWorkers(workspace.workers);
  });

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (saving || !dirty || !name.trim()) return;
    setStatus("saving");
    setError(null);
    try {
      await updateWorkspace({ name, description, ...(newWorkers && { workers }) });
      setName(name.replace(/\s+/g, " ").trim());
      setDescription(description.trim());
      setStatus("saved");
    } catch (error) {
      setError(error instanceof Error ? error.message : "Could not save workspace settings.");
      setStatus("idle");
    }
  };

  return (
    <form className="space-y-10" onKeyDown={submitOnSave} onSubmit={submit}>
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

      {!local && isWorkspaceAdmin(workspace.role) && (
        <SettingsGroup title="Workers">
          <WorkspaceWorkers
            disabled={saving}
            onChange={(next) => edit(() => setWorkers(next))}
            value={workers}
            workspace={workspace.slug}
          />
        </SettingsGroup>
      )}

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

      <SaveBar dirty={dirty} error={error} onDiscard={discard} onIdle={idle} status={status} />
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
