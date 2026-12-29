import Link from "@/lib/link";
import { useEffect, useState } from "react";

import { SettingsRow } from "@/components/settings/settings-page";
import { Button, buttonVariants } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { organizationsApi } from "@/lib/organizations/client";
import type { OrganizationMembership } from "@/lib/organizations/types";
import type { WorkspaceMembership } from "@/lib/workspaces/types";

import { useWorkspaces } from "./workspaces-provider";

/**
 * Workspace → General: the organization that owns the workspace, and moving it
 * to another one the admin administers too. Moving changes who can open the
 * workspace, so it asks first instead of being saved with the form.
 */
export function WorkspaceOrganization({ workspace }: { workspace: WorkspaceMembership }) {
  const { updateWorkspace } = useWorkspaces();
  const [others, setOthers] = useState<OrganizationMembership[]>([]);
  const [target, setTarget] = useState<string | null>(null);
  const [moving, setMoving] = useState(false);
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    organizationsApi.list().then(
      ({ organizations }) => {
        if (cancelled) return;
        setOthers(
          organizations.filter(
            (item) => item.role === "admin" && item.id !== workspace.organizationId
          )
        );
      },
      () => {} // The name still shows; moving waits for the next visit.
    );
    return () => {
      cancelled = true;
    };
  }, [workspace.organizationId]);

  const chosen = others.find((item) => item.id === target) ?? null;

  const move = async () => {
    if (!chosen) return;
    setMoving(true);
    setError(null);
    try {
      await updateWorkspace({ organizationId: chosen.id });
      setOpen(false);
      setTarget(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not move the workspace.");
    } finally {
      setMoving(false);
    }
  };

  return (
    <SettingsRow
      description="Its members can open this workspace, and its workers run the work here."
      label="Organization"
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="min-w-0 truncate text-sm">
          {workspace.organization.name}
        </span>
        <Link
          className={buttonVariants({ size: "sm", variant: "ghost" })}
          href={`/settings/organizations/${workspace.organization.id}`}
        >
          Open
        </Link>
        {others.length > 0 && (
          <Button onClick={() => setOpen(true)} size="sm" type="button" variant="outline">
            Move…
          </Button>
        )}
      </div>

      <Dialog
        onOpenChange={(next) => {
          if (moving) return;
          setOpen(next);
          setTarget(null);
          setError(null);
        }}
        open={open}
      >
        <DialogContent showCloseButton={!moving}>
          <DialogHeader>
            <DialogTitle>Move {workspace.name}</DialogTitle>
            <DialogDescription>
              Everyone in the organization you choose can open the workspace from then on, with the
              role they have there. Whoever is only in{" "}
              {workspace.organization.name} no longer can. Its sessions, tasks and settings move
              along.
            </DialogDescription>
          </DialogHeader>
          <Select
            items={others.map((item) => ({ value: item.id, label: item.name }))}
            onValueChange={(value) => {
              if (typeof value === "string") setTarget(value);
            }}
            value={target}
          >
            <SelectTrigger aria-label="Move to organization" className="w-full" disabled={moving}>
              <SelectValue placeholder="Choose an organization" />
            </SelectTrigger>
            <SelectContent>
              {others.map((item) => (
                <SelectItem key={item.id} value={item.id}>
                  {item.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {error && (
            <p className="text-destructive text-sm" role="alert">
              {error}
            </p>
          )}
          <DialogFooter>
            <DialogClose disabled={moving} render={<Button variant="outline" />}>
              Cancel
            </DialogClose>
            <Button disabled={!chosen || moving} onClick={() => void move()}>
              {moving && <Spinner />}
              {chosen ? `Move to ${chosen.name}` : "Move"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </SettingsRow>
  );
}
