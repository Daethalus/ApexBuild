import { type FormEvent, useEffect, useState } from "react";

import { Button } from "@/components/ui/button";
import {
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { request } from "@/lib/api-client";
import { useAppMode } from "@/lib/app-mode";
import { useWorkspaces } from "@/components/workspaces/workspaces-provider";
import { organizationsApi } from "@/lib/organizations/client";
import type { OrganizationMembership } from "@/lib/organizations/types";
import {
  WORKSPACE_DESCRIPTION_LIMIT,
  WORKSPACE_NAME_LIMIT,
  type WorkspaceMembership,
} from "@/lib/workspaces/types";

/**
 * Create a workspace, from the overview, the workspace switcher or a workspace
 * select. It goes to the user's own organization, or
 * to another one they administer: everyone there can open it.
 */
export function CreateWorkspaceDialog({
  onClose,
  onCreated,
}: {
  onClose: () => void;
  onCreated: (workspace: WorkspaceMembership) => void | Promise<void>;
}) {
  const { putWorkspace } = useWorkspaces();
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The ones the user can create workspaces in, their own first.
  const [organizations, setOrganizations] = useState<OrganizationMembership[]>([]);
  const [chosen, setChosen] = useState<string | null>(null);
  const organization = organizations.find((item) => item.id === chosen) ?? organizations[0];

  const local = useAppMode() === "local";

  useEffect(() => {
    if (local) return;
    let cancelled = false;
    organizationsApi.list().then(
      (data) => {
        if (!cancelled) setOrganizations(data.organizations.filter((item) => item.role === "admin"));
      },
      () => {} // Without the list, the server picks the user's own.
    );
    return () => {
      cancelled = true;
    };
  }, [local]);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (saving || !name.trim()) return;
    setSaving(true);
    setError(null);
    try {
      const { workspace } = await request<{ workspace: WorkspaceMembership }>(
        "/api/workspaces",
        { method: "POST", body: JSON.stringify({ name, description, organizationId: organization?.id }) }
      );
      putWorkspace(workspace);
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
        {organizations.length > 1 && (
          <div className="space-y-2">
            <p className="font-medium text-sm" id="new-workspace-organization">
              Organization
            </p>
            <Select
              items={organizations.map((item) => ({ value: item.id, label: item.name }))}
              onValueChange={(value) => {
                if (typeof value === "string") setChosen(value);
              }}
              value={organization.id}
            >
              <SelectTrigger
                aria-labelledby="new-workspace-organization"
                className="w-full"
                disabled={saving}
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {organizations.map((item) => (
                  <SelectItem key={item.id} value={item.id}>
                    {item.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        )}
        {organization && organization.members > 1 && (
          <p className="text-muted-foreground text-sm">
            All {organization.members} people in {organization.name} can open it.
          </p>
        )}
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
