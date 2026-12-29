import { ArrowLeftIcon } from "lucide-react";
import Link from "@/lib/link";
import { useRouter } from "@/lib/navigation";
import { type FormEvent, type ReactNode, useEffect, useState } from "react";

import { SettingsGroup, SettingsRow } from "@/components/settings/settings-page";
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
import { organizationsApi } from "@/lib/organizations/client";
import {
  ORGANIZATION_NAME_LIMIT,
  type OrganizationDetailResponse,
  type OrganizationMembership,
} from "@/lib/organizations/types";
import { cn } from "@/lib/utils";
import { workspaceHome, workspaceHref } from "@/lib/workspaces/links";

import { OrganizationMembers } from "./organization-members";
import { roleLabel } from "./shared";

/**
 * Settings → Organizations → one of them: its name, people, workspaces and
 * workers. Members read it; its admins change it.
 */
export function OrganizationSettings({ organizationId }: { organizationId: string }) {
  const [detail, setDetail] = useState<OrganizationDetailResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    organizationsApi.get(organizationId).then(
      (data) => {
        if (cancelled) return;
        setDetail(data);
        setError(null);
      },
      (err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : "Could not load the organization.");
        }
      }
    );
    return () => {
      cancelled = true;
    };
  }, [organizationId, attempt]);

  return (
    <>
      <Link
        className="mb-4 inline-flex items-center gap-1.5 text-muted-foreground text-sm hover:text-foreground"
        href="/settings/organizations"
      >
        <ArrowLeftIcon className="size-3.5" />
        Organizations
      </Link>
      {error ? (
        <div className="flex items-center gap-3 rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm">
          <p className="min-w-0 flex-1 text-destructive" role="alert">
            {error}
          </p>
          <Button onClick={() => setAttempt((n) => n + 1)} size="sm" variant="outline">
            Try again
          </Button>
        </div>
      ) : !detail || detail.organization.id !== organizationId ? (
        <p className="flex items-center gap-2 text-muted-foreground text-sm">
          <Spinner />
          Loading the organization…
        </p>
      ) : (
        <Detail
          detail={detail}
          key={organizationId}
          onRenamed={(organization) => setDetail({ ...detail, organization })}
        />
      )}
    </>
  );
}

function Detail({
  detail: { organization, members, workspaces, workers },
  onRenamed,
}: {
  detail: OrganizationDetailResponse;
  onRenamed: (organization: OrganizationMembership) => void;
}) {
  const canManage = organization.role === "admin";
  return (
    <>
      <div className="mb-8 space-y-1">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <h2 className="min-w-0 truncate font-semibold text-2xl tracking-tight">
            {organization.name}
          </h2>
          <Badge variant="outline">{roleLabel[organization.role]}</Badge>
        </div>
        <p className="text-muted-foreground text-sm">
          {organization.personal
            ? "Created with your account: new workspaces go here unless you choose another organization."
            : "Its members can open all its workspaces, with the same role in each."}
        </p>
      </div>

      <div className="space-y-10">
        {canManage && (
          <SettingsGroup title="Profile">
            <RenameRow onRenamed={onRenamed} organization={organization} />
          </SettingsGroup>
        )}

        <OrganizationMembers
          canManage={canManage}
          initialMembers={members}
          organization={organization}
        />

        <SettingsGroup title={`Workspaces (${workspaces.length})`}>
          {workspaces.length === 0 && (
            <Empty>
              None yet.{" "}
              {canManage &&
                "Create one from the workspace menu, or move one here from its General settings."}
            </Empty>
          )}
          {workspaces.map((workspace) => (
            <div className="flex min-w-0 items-center gap-3 py-3" key={workspace.id}>
              <Link
                className="min-w-0 truncate font-medium text-sm underline-offset-4 hover:underline"
                href={workspaceHome(workspace.slug)}
              >
                {workspace.name}
              </Link>
              {canManage && (
                <Link
                  className="ml-auto shrink-0 text-muted-foreground text-xs underline-offset-4 hover:text-foreground hover:underline"
                  href={workspaceHref(workspace.slug, "/general")}
                >
                  Manage
                </Link>
              )}
            </div>
          ))}
        </SettingsGroup>

        <SettingsGroup title={`Workers (${workers.length})`}>
          {workers.length === 0 ? (
            <Empty>
              No worker of its own: the server&apos;s public workers run its work. A server admin
              gives it one in Server settings → Workers.
            </Empty>
          ) : (
            <>
              {workers.map((worker) => (
                <div className="flex min-w-0 items-center gap-2.5 py-3 text-sm" key={worker.id}>
                  <span
                    aria-hidden
                    className={cn(
                      "size-1.5 shrink-0 rounded-full",
                      worker.online ? "bg-emerald-500" : "bg-muted-foreground/40"
                    )}
                  />
                  <span className="truncate font-medium">{worker.id}</span>
                  <span className="text-muted-foreground text-xs">
                    {worker.provider ? `${worker.provider} · ${worker.online ? "online" : "offline"}` : "never connected"}
                  </span>
                </div>
              ))}
              <Empty>They run only this organization&apos;s work.</Empty>
            </>
          )}
        </SettingsGroup>

        {canManage && !organization.personal && (
          <SettingsGroup title="Delete">
            <DeleteRow
              blocked={
                workspaces.length
                  ? "Move its workspaces to another organization first, or delete them, in each one's General settings."
                  : workers.length
                    ? "It still has workers. A server admin gives them to another organization first, in Server settings → Workers."
                    : null
              }
              organization={organization}
            />
          </SettingsGroup>
        )}
      </div>
    </>
  );
}

const Empty = ({ children }: { children: ReactNode }) => (
  <p className="py-3 text-muted-foreground text-sm">{children}</p>
);

function RenameRow({
  organization,
  onRenamed,
}: {
  organization: OrganizationMembership;
  onRenamed: (organization: OrganizationMembership) => void;
}) {
  const [name, setName] = useState(organization.name);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (saving || !name.trim() || name === organization.name) return;
    setSaving(true);
    setError(null);
    try {
      const { organization: renamed } = await organizationsApi.rename(organization.id, name);
      setName(renamed.name);
      onRenamed(renamed);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not rename the organization.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <SettingsRow
      description="Appears in the workspace switcher."
      htmlFor="organization-name"
      label="Name"
    >
      <form className="flex gap-2" onSubmit={submit}>
        <Input
          aria-describedby="organization-name-description"
          disabled={saving}
          id="organization-name"
          maxLength={ORGANIZATION_NAME_LIMIT}
          onChange={(event) => setName(event.target.value)}
          required
          value={name}
        />
        <Button
          disabled={saving || !name.trim() || name === organization.name}
          type="submit"
          variant="outline"
        >
          {saving && <Spinner />}
          Save
        </Button>
      </form>
      {error && (
        <p className="mt-2 text-destructive text-sm" role="alert">
          {error}
        </p>
      )}
    </SettingsRow>
  );
}

function DeleteRow({
  organization,
  blocked,
}: {
  organization: OrganizationMembership;
  /** Why it can't be deleted yet. */
  blocked: string | null;
}) {
  const router = useRouter();
  const [confirming, setConfirming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const remove = async () => {
    setDeleting(true);
    setError(null);
    try {
      await organizationsApi.delete(organization.id);
      router.push("/settings/organizations");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not delete the organization.");
      setDeleting(false);
    }
  };

  return (
    <SettingsRow
      description={blocked ?? "It has no workspaces and no workers, so no work is lost."}
      label="Delete this organization"
    >
      <Button
        disabled={blocked !== null}
        onClick={() => setConfirming(true)}
        size="sm"
        variant="destructive"
      >
        Delete organization
      </Button>
      <Dialog
        onOpenChange={(open) => {
          if (deleting) return;
          setConfirming(open);
          setError(null);
        }}
        open={confirming}
      >
        <DialogContent showCloseButton={!deleting}>
          <DialogHeader>
            <DialogTitle>Delete {organization.name}?</DialogTitle>
            <DialogDescription>
              Its members stop sharing it. Nobody loses a workspace: it has none.
            </DialogDescription>
          </DialogHeader>
          {error && (
            <p className="text-destructive text-sm" role="alert">
              {error}
            </p>
          )}
          <DialogFooter>
            <DialogClose disabled={deleting} render={<Button variant="outline" />}>
              Cancel
            </DialogClose>
            <Button disabled={deleting} onClick={() => void remove()} variant="destructive">
              {deleting && <Spinner />}
              Delete organization
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </SettingsRow>
  );
}
