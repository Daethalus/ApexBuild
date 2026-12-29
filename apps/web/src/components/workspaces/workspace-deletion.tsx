import { type FormEvent, useState } from "react";

import { INBOX_CHANGE } from "@/components/inbox/inbox-provider";
import { SettingsGroup, SettingsRow } from "@/components/settings/settings-page";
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
import { useAppMode } from "@/lib/app-mode";
import { useRouter } from "@/lib/navigation";
import { workspaceApi } from "@/lib/workspaces/links";
import type { WorkspaceMembership } from "@/lib/workspaces/types";
import { useShown } from "@/router/keep-alive";

import { useWorkspaces } from "./workspaces-provider";

/**
 * Workspace → General: delete the workspace. It takes other people's work along
 * and nothing brings it back, so the admin types its name first.
 */
export function WorkspaceDeletion({ workspace }: { workspace: WorkspaceMembership }) {
  const local = useAppMode() === "local";
  const router = useRouter();
  const shown = useShown();
  const { refresh } = useWorkspaces();
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState("");
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const confirmed = typed.trim() === workspace.name;

  const remove = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!confirmed || deleting) return;
    setDeleting(true);
    setError(null);
    try {
      await request(workspaceApi(workspace.slug), { method: "DELETE" });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not delete the workspace.");
      setDeleting(false);
      return;
    }
    if (shown.current) router.push("/");
    void refresh();
    window.dispatchEvent(new Event(INBOX_CHANGE));
  };

  return (
    <SettingsGroup title="Delete">
      <SettingsRow
        description={`Deletes its sessions, tasks and settings${local ? "" : ", for everyone in it"}. This can't be undone.`}
        label="Delete this workspace"
      >
        <Button onClick={() => setOpen(true)} size="sm" variant="destructive">
          Delete workspace
        </Button>
        <Dialog
          onOpenChange={(next) => {
            if (deleting) return;
            setOpen(next);
            setTyped("");
            setError(null);
          }}
          open={open}
        >
          <DialogContent className="sm:max-w-md" showCloseButton={!deleting}>
            <form className="space-y-4" onSubmit={remove}>
              <DialogHeader>
                <DialogTitle>Delete {workspace.name}?</DialogTitle>
                <DialogDescription>
                  Its sessions, tasks, workflows, agents, knowledge and settings are deleted for good
                  {local ? "" : ", for everyone in it"}, and agents working in it are stopped. What
                  is in your git repositories stays there.
                </DialogDescription>
              </DialogHeader>
              <div className="space-y-2">
                <label className="block text-sm" htmlFor="delete-workspace-name">
                  Type <strong className="break-words font-medium">{workspace.name}</strong> to confirm
                </label>
                <Input
                  autoComplete="off"
                  autoFocus
                  disabled={deleting}
                  id="delete-workspace-name"
                  onChange={(event) => setTyped(event.target.value)}
                  spellCheck={false}
                  value={typed}
                />
              </div>
              {error && (
                <p className="text-destructive text-sm" role="alert">
                  {error}
                </p>
              )}
              <DialogFooter>
                <DialogClose disabled={deleting} render={<Button variant="outline" />}>
                  Cancel
                </DialogClose>
                <Button disabled={!confirmed || deleting} type="submit" variant="destructive">
                  {deleting && <Spinner />}
                  Delete workspace
                </Button>
              </DialogFooter>
            </form>
          </DialogContent>
        </Dialog>
      </SettingsRow>
    </SettingsGroup>
  );
}
