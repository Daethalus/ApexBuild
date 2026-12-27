import { type FormEvent, useState } from "react";

import { Button } from "@/components/ui/button";
import {
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { request } from "@/lib/api-client";
import {
  WORKSPACE_DESCRIPTION_LIMIT,
  WORKSPACE_NAME_LIMIT,
  type WorkspaceMembership,
} from "@/lib/workspaces/types";

/**
 * Create a workspace from anywhere in the account chrome. The dashboard and
 * the workspace switcher share it: the creator becomes its admin.
 */
export function CreateWorkspaceDialog({
  onClose,
  onCreated,
}: {
  onClose: () => void;
  onCreated: (workspace: WorkspaceMembership) => void | Promise<void>;
}) {
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (saving || !name.trim()) return;
    setSaving(true);
    setError(null);
    try {
      const { workspace } = await request<{ workspace: WorkspaceMembership }>(
        "/api/workspaces",
        { method: "POST", body: JSON.stringify({ name, description }) }
      );
      await onCreated(workspace);
    } catch (error) {
      setError(error instanceof Error ? error.message : "Could not create workspace.");
      setSaving(false);
    }
  };

  return (
    <DialogContent className="sm:max-w-md" showCloseButton={!saving}>
      <form className="space-y-5" onSubmit={submit}>
        <DialogHeader>
          <DialogTitle>Create workspace</DialogTitle>
          <DialogDescription>
            Give your sessions, tasks, and agents a space of their own.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-2">
          <label className="font-medium text-sm" htmlFor="new-workspace-name">
            Workspace name
          </label>
          <Input
            autoFocus
            disabled={saving}
            id="new-workspace-name"
            maxLength={WORKSPACE_NAME_LIMIT}
            onChange={(event) => setName(event.target.value)}
            placeholder="e.g. Product team"
            required
            value={name}
          />
        </div>
        <div className="space-y-2">
          <label className="font-medium text-sm" htmlFor="new-workspace-description">
            Description{" "}
            <span className="font-normal text-muted-foreground">(optional)</span>
          </label>
          <Textarea
            disabled={saving}
            id="new-workspace-description"
            maxLength={WORKSPACE_DESCRIPTION_LIMIT}
            onChange={(event) => setDescription(event.target.value)}
            placeholder="What is this workspace for?"
            rows={3}
            value={description}
          />
        </div>
        {error && (
          <p className="text-destructive text-sm" role="alert">
            {error}
          </p>
        )}
        <DialogFooter>
          <Button disabled={saving} onClick={onClose} type="button" variant="outline">
            Cancel
          </Button>
          <Button disabled={saving || !name.trim()} type="submit">
            {saving && <Spinner />}Create workspace
          </Button>
        </DialogFooter>
      </form>
    </DialogContent>
  );
}
