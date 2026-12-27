import { SparklesIcon } from "lucide-react";

import { WorkspaceTile } from "@/components/workspaces/workspace-tile";
import type { AccountSession } from "@apex/protocol/sessions";

/** Where a session in a list belongs: its workspace's tile, or the director's sparkle. */
export function SessionOrigin({ session }: { session: Pick<AccountSession, "kind" | "workspace"> }) {
  const name = session.workspace?.name ?? "Director";
  return (
    <span className="flex shrink-0 items-center" title={name}>
      {session.workspace ? (
        <WorkspaceTile name={name} />
      ) : (
        <span aria-hidden className="flex size-5 items-center justify-center text-muted-foreground">
          <SparklesIcon className="size-3.5" />
        </span>
      )}
      <span className="sr-only">{name}</span>
    </span>
  );
}
