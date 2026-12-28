import { createContext, type ReactNode, useContext, useEffect } from "react";

/** The workspace whose pages these are; `null` on every other page. */
const WorkspaceNameContext = createContext<string | null>(null);

/** Puts the workspace's name in the titles of the pages inside; `null` while it isn't known. */
export function WorkspaceTitle({ name, children }: { name: string | null; children: ReactNode }) {
  return <WorkspaceNameContext value={name}>{children}</WorkspaceNameContext>;
}

/**
 * The browser tab's title while this page is shown: `<what> · ApexBuild`, or
 * `<what> · <workspace> · ApexBuild` for a workspace's own pages. Every page
 * sets one, most through their `PageHeader`.
 *
 * It must be an effect: those of a page the router keeps hidden
 * (`@/router/keep-alive`) don't run, and run again when it is shown.
 */
export function useTitle(what: string) {
  const workspace = useContext(WorkspaceNameContext);
  useEffect(() => {
    document.title = [what, workspace, "ApexBuild"].filter(Boolean).join(" · ");
  }, [what, workspace]);
}
