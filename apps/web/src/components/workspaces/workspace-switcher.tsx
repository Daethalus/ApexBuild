import { Building2Icon, CheckIcon, ChevronDownIcon, HouseIcon, PlusIcon, SettingsIcon, SparklesIcon } from "lucide-react";
import Link from "@/lib/link";
import { useState } from "react";

import { Dialog } from "@/components/ui/dialog";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem,
  DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useAppMode } from "@/lib/app-mode";
import { isWorkspaceAdmin, type WorkspaceMembership } from "@/lib/workspaces/types";

import { CreateWorkspaceDialog } from "./create-workspace-dialog";
import { useWorkspaces } from "./workspaces-provider";

/** The workspaces by organization, in the order the list first names each. */
function byOrganization(workspaces: WorkspaceMembership[]) {
  const groups = new Map<string, { name: string; workspaces: WorkspaceMembership[] }>();
  for (const workspace of workspaces) {
    const { id, name } = workspace.organization;
    const group = groups.get(id);
    if (group) group.workspaces.push(workspace);
    else groups.set(id, { name, workspaces: [workspace] });
  }
  return [...groups].map(([id, group]) => ({ id, ...group }));
}

export function WorkspaceSwitcher() {
  const { workspace, workspaces, role, error, refresh, switchWorkspace } = useWorkspaces();
  const [creating, setCreating] = useState(false);
  const local = useAppMode() === "local";
  const groups = local
    ? [{ id: "", name: "Workspaces", workspaces: workspaces ?? [] }]
    : byOrganization(workspaces ?? []);

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger
          aria-label={workspace ? `${workspace.name}, switch workspace` : "Select workspace"}
          className="flex min-w-0 flex-1 items-center gap-2 rounded-md p-1.5 text-left hover:bg-sidebar-accent focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50"
        >
          <span className="flex size-7 shrink-0 items-center justify-center rounded-md bg-primary text-primary-foreground">
            <SparklesIcon className="size-4" />
          </span>
          <span className="truncate text-sm font-semibold">{workspace?.name ?? (error ? "Workspaces unavailable" : "Loading workspaces…")}</span>
          <ChevronDownIcon className="ml-auto size-4 shrink-0 text-muted-foreground" />
        </DropdownMenuTrigger>
        <DropdownMenuContent className="w-64" sideOffset={8}>
          {groups.map((group) => (
            <DropdownMenuGroup key={group.id}>
              <DropdownMenuLabel className="truncate">{group.name}</DropdownMenuLabel>
              {group.workspaces.map((item) => (
                <DropdownMenuItem className="gap-2 py-2" key={item.id} onClick={() => item.id !== workspace?.id && switchWorkspace(item.slug)}>
                  <span className="flex size-6 shrink-0 items-center justify-center rounded bg-muted text-xs font-medium">{item.name.slice(0, 2).toUpperCase()}</span>
                  <span className="truncate">{item.name}</span>
                  {item.id === workspace?.id && <CheckIcon aria-label="Current workspace" className="ml-auto size-4" />}
                </DropdownMenuItem>
              ))}
            </DropdownMenuGroup>
          ))}
          {error && <DropdownMenuItem onClick={() => void refresh()}>Retry loading workspaces</DropdownMenuItem>}
          <DropdownMenuSeparator />
          <DropdownMenuItem className="py-2" render={<Link href="/" />}>
            <HouseIcon />Account home
          </DropdownMenuItem>
          {role && isWorkspaceAdmin(role) && (
            <DropdownMenuItem className="py-2" disabled={!workspace} render={<Link href={`/${workspace?.slug}/settings/general`} />}>
              <SettingsIcon />Workspace settings
            </DropdownMenuItem>
          )}
          {!local && (
            <DropdownMenuItem className="py-2" render={<Link href="/settings/organizations" />}>
              <Building2Icon />Organizations
            </DropdownMenuItem>
          )}
          <DropdownMenuItem className="py-2" disabled={!workspaces} onClick={() => setCreating(true)}>
            <PlusIcon />Create workspace
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <Dialog open={creating} onOpenChange={setCreating}>
        {creating && (
          <CreateWorkspaceDialog
            onClose={() => setCreating(false)}
            onCreated={(workspace) => {
              setCreating(false);
              switchWorkspace(workspace.slug);
            }}
          />
        )}
      </Dialog>
    </>
  );
}
