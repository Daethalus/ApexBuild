import { PlusIcon, RefreshCwIcon } from "lucide-react";
import { useRouter } from "@/lib/navigation";
import { useCallback, useEffect, useState } from "react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";
import { PageHeader } from "@/components/page-header";
import { CreateWorkspaceDialog } from "@/components/workspaces/create-workspace-dialog";
import { useWorkspaces } from "@/components/workspaces/workspaces-provider";
import { request } from "@/lib/api-client";
import { sessionsHref } from "@/lib/workspaces/links";
import { selectWorkspace } from "@/lib/workspaces/workspace-choice";
import type { OverviewResponse, PlatformOverview } from "@apex/protocol/director";

import { OverviewSections } from "./overview-sections";

/** How often the dashboard re-reads its numbers while it is visible. */
const REFRESH_MS = 30_000;

/**
 * The account's home (docs/directors.md §7): the cross-workspace overview,
 * with KPIs, workspace activity and recent sessions.
 */
export function OverviewScreen({ loaded }: { loaded: PlatformOverview }) {
  const router = useRouter();
  const { refresh: refreshWorkspaces } = useWorkspaces();
  const [overview, setOverview] = useState(loaded);
  // The route loads it again each time the page is opened.
  const [last, setLast] = useState(loaded);
  if (loaded !== last) {
    setLast(loaded);
    setOverview(loaded);
  }
  const [creatingWorkspace, setCreatingWorkspace] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    setRefreshing(true);
    try {
      const { overview: next } = await request<OverviewResponse>("/api/overview");
      setOverview(next);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not refresh the overview.");
    } finally {
      setRefreshing(false);
    }
  }, []);

  // Runs finish while the page is open; a slow poll keeps the cards honest.
  useEffect(() => {
    const timer = setInterval(() => void refresh(), REFRESH_MS);
    return () => clearInterval(timer);
  }, [refresh]);

  // The sidebar lists the same workspaces: one added elsewhere shows in both.
  useEffect(() => void refreshWorkspaces(), [refreshWorkspaces]);

  return (
    <main className="flex min-w-0 flex-1 flex-col">
      <PageHeader error={error} title="Overview">
            <Button onClick={() => setCreatingWorkspace(true)} size="sm">
              <PlusIcon />
              Create workspace
            </Button>
            <Button
              aria-label="Refresh overview"
              disabled={refreshing}
              onClick={() => void refresh()}
              size="sm"
              variant="ghost"
            >
              {refreshing ? <Spinner className="size-3.5" /> : <RefreshCwIcon />}
              <span className="hidden sm:inline">Refresh</span>
            </Button>
            <Badge className="hidden sm:inline-flex" variant="outline">
              Personal account
            </Badge>
      </PageHeader>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-6xl space-y-10 px-4 py-6 sm:px-6 lg:px-8">
          <OverviewSections overview={overview} />
        </div>
      </div>
      <Dialog onOpenChange={setCreatingWorkspace} open={creatingWorkspace}>
        {creatingWorkspace && (
          <CreateWorkspaceDialog
            onClose={() => setCreatingWorkspace(false)}
            onCreated={(workspace) => {
              setCreatingWorkspace(false);
              selectWorkspace(workspace.slug);
              router.push(sessionsHref);
            }}
          />
        )}
      </Dialog>
    </main>
  );
}
