import { createContext, type ReactNode, useContext } from "react";

import { useParams } from "@/lib/navigation";

/** The workspace a page provides; `undefined` where none does. */
const ScopeContext = createContext<string | undefined>(undefined);

/**
 * Says which workspace the page inside belongs to, where the URL doesn't: a
 * session's or a task's page, or a form with a workspace select. `null` is
 * none: a director session, or a workspace that isn't known yet.
 */
export function WorkspaceScope({
  workspace,
  children,
}: {
  /** Its slug. */
  workspace: string | null;
  children: ReactNode;
}) {
  return <ScopeContext value={workspace ?? ""}>{children}</ScopeContext>;
}

/**
 * The slug of the workspace this part of the page is about: the one its
 * `WorkspaceScope` names, else the URL's (`/{workspace}/...`), else "".
 * Components build their links and API paths with it.
 */
export function useWorkspaceSlug(): string {
  const params = useParams<{ workspace?: string }>();
  return useContext(ScopeContext) ?? params.workspace ?? "";
}
