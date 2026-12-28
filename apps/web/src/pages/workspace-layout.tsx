import type { LoaderFunctionArgs } from "react-router";

import { WorkspaceShell } from "@/components/shell/workspace-shell";
import { workspaceAccess } from "@/router/data";
import { KeepAliveOutlet } from "@/router/keep-alive";

/** Only members get past it: to everyone else the workspace doesn't exist. */
export async function workspaceLoader({ params }: LoaderFunctionArgs): Promise<null> {
  await workspaceAccess(params.workspace!);
  return null;
}

export function WorkspaceLayout() {
  return (
    <WorkspaceShell>
      <KeepAliveOutlet depth={1} />
    </WorkspaceShell>
  );
}
