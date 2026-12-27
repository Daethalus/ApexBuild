import Link from "@/lib/link";
import { useEffect, useState } from "react";

import { SettingsPageHeader } from "@/components/settings/settings-page";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { organizationsApi } from "@/lib/organizations/client";
import type { OrganizationDetailResponse } from "@/lib/organizations/types";

import { OrganizationMembers } from "../organizations/organization-members";
import { useWorkspaces } from "./workspaces-provider";

/**
 * Settings → Members: who can open the workspace. They are the people of its
 * organization (docs/organizations.md), so this is the organization's list,
 * managed here for all its workspaces.
 */
export function WorkspaceMembersSettings() {
  const { workspace } = useWorkspaces();
  const organizationId = workspace?.organizationId;
  const [detail, setDetail] = useState<OrganizationDetailResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!organizationId) return;
    let cancelled = false;
    organizationsApi.get(organizationId).then(
      (data) => {
        if (cancelled) return;
        setDetail(data);
        setError(null);
      },
      (err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : "Could not load the members.");
        }
      }
    );
    return () => {
      cancelled = true;
    };
  }, [organizationId, attempt]);

  return (
    <>
      <SettingsPageHeader slug="members" />
      {error ? (
        <div className="flex items-center gap-3 rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm">
          <p className="min-w-0 flex-1 text-destructive" role="alert">
            {error}
          </p>
          <Button onClick={() => setAttempt((n) => n + 1)} size="sm" variant="outline">
            Try again
          </Button>
        </div>
      ) : !detail ? (
        <p className="flex items-center gap-2 text-muted-foreground text-sm">
          <Spinner />
          Loading members…
        </p>
      ) : (
        <>
          <p className="mb-6 rounded-lg border bg-muted/40 p-3 text-sm">
            This workspace belongs to{" "}
            <Link
              className="font-medium underline underline-offset-4"
              href={`/settings/organizations/${detail.organization.id}`}
            >
              {detail.organization.name}
            </Link>
            , and people are added to the organization.{" "}
            {detail.workspaces.length > 1
              ? `Whoever you add, change or remove here gets the same in all its ${detail.workspaces.length} workspaces.`
              : "They will be able to open its future workspaces too."}
          </p>
          <OrganizationMembers
            canManage={detail.organization.role === "admin"}
            initialMembers={detail.members}
            key={detail.organization.id}
            organization={detail.organization}
          />
        </>
      )}
    </>
  );
}
