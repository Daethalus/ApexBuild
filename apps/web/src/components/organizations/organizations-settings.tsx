import { Building2Icon, ChevronRightIcon, PlusIcon } from "lucide-react";
import Link from "@/lib/link";
import { useRouter } from "@/lib/navigation";
import { type FormEvent, useEffect, useState } from "react";

import { SettingsPageHeader } from "@/components/settings/settings-page";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { organizationsApi } from "@/lib/organizations/client";
import { ORGANIZATION_NAME_LIMIT, type OrganizationMembership } from "@/lib/organizations/types";

import { count, roleLabel } from "./shared";

/** Settings → Organizations: the ones the signed-in user belongs to. */
export function OrganizationsSettings() {
  const [organizations, setOrganizations] = useState<OrganizationMembership[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [creating, setCreating] = useState(false);

  useEffect(() => {
    let cancelled = false;
    organizationsApi.list().then(
      (data) => {
        if (cancelled) return;
        setOrganizations(data.organizations);
        setError(null);
      },
      (err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : "Could not load your organizations.");
        }
      }
    );
    return () => {
      cancelled = true;
    };
  }, [attempt]);

  return (
    <>
      <SettingsPageHeader slug="organizations">
        <Button onClick={() => setCreating(true)} size="sm">
          <PlusIcon />
          New organization
        </Button>
      </SettingsPageHeader>

      {error ? (
        <div className="flex items-center gap-3 rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm">
          <p className="min-w-0 flex-1 text-destructive" role="alert">
            {error}
          </p>
          <Button onClick={() => setAttempt((n) => n + 1)} size="sm" variant="outline">
            Try again
          </Button>
        </div>
      ) : !organizations ? (
        <p className="flex items-center gap-2 text-muted-foreground text-sm">
          <Spinner />
          Loading organizations…
        </p>
      ) : (
        <ul className="divide-y overflow-hidden rounded-xl border bg-card">
          {organizations.map((organization) => (
            <li key={organization.id}>
              <Link
                className="flex min-w-0 items-center gap-3 px-4 py-3.5 transition-colors hover:bg-muted/50 focus-visible:outline-2 focus-visible:outline-ring focus-visible:-outline-offset-2"
                href={`/settings/organizations/${organization.id}`}
              >
                <span className="flex size-9 shrink-0 items-center justify-center rounded-lg border bg-muted/50 text-muted-foreground">
                  <Building2Icon className="size-4" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                    <span className="truncate font-medium text-sm">{organization.name}</span>
                    {organization.personal && (
                      <Badge title="Your new workspaces go here by default" variant="secondary">
                        Yours
                      </Badge>
                    )}
                    <Badge variant="outline">{roleLabel[organization.role]}</Badge>
                  </span>
                  <span className="block truncate text-muted-foreground text-xs">
                    {count(organization.workspaces, "workspace")} ·{" "}
                    {count(organization.members, "member")}
                    {organization.workers > 0 && ` · ${count(organization.workers, "worker")}`}
                  </span>
                </span>
                <ChevronRightIcon className="size-4 shrink-0 text-muted-foreground" />
              </Link>
            </li>
          ))}
        </ul>
      )}

      <Dialog onOpenChange={setCreating} open={creating}>
        {creating && <CreateOrganizationDialog onClose={() => setCreating(false)} />}
      </Dialog>
    </>
  );
}

function CreateOrganizationDialog({ onClose }: { onClose: () => void }) {
  const router = useRouter();
  const [name, setName] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (saving || !name.trim()) return;
    setSaving(true);
    setError(null);
    try {
      const { organization } = await organizationsApi.create(name);
      router.push(`/settings/organizations/${organization.id}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not create the organization.");
      setSaving(false);
    }
  };

  return (
    <DialogContent className="sm:max-w-md" showCloseButton={!saving}>
      <form className="space-y-5" onSubmit={submit}>
        <DialogHeader>
          <DialogTitle>New organization</DialogTitle>
          <DialogDescription>
            The people you add to it can open all its workspaces.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-2">
          <label className="font-medium text-sm" htmlFor="new-organization-name">
            Name
          </label>
          <Input
            autoFocus
            disabled={saving}
            id="new-organization-name"
            maxLength={ORGANIZATION_NAME_LIMIT}
            onChange={(event) => setName(event.target.value)}
            placeholder="e.g. Acme"
            required
            value={name}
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
            {saving && <Spinner />}Create organization
          </Button>
        </DialogFooter>
      </form>
    </DialogContent>
  );
}
