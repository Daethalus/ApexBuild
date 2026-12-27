import { createContext, type ReactNode, useCallback, useContext, useEffect, useState } from "react";
import { useParams } from "@/lib/navigation";

import { request } from "@/lib/api-client";
import type {
  WorkspaceInput,
  WorkspaceMembership,
  WorkspacePatch,
  WorkspaceRole,
  WorkspacesResponse,
} from "@/lib/workspaces/types";

type WorkspacesContextValue = {
  workspaces: WorkspaceMembership[] | null;
  /** The workspace the URL names — `null` while it loads or if it's unknown. */
  workspace: WorkspaceMembership | null;
  /** The signed-in user's role in the workspace the URL names. */
  role: WorkspaceRole | null;
  error: string | null;
  refresh: () => Promise<void>;
  /**
   * Open another workspace: a full load of its sessions. The only "current
   * workspace" is the one in the address bar — nothing is stored, so nothing
   * needs syncing.
   */
  switchWorkspace: (slug: string) => void;
  createWorkspace: (input: WorkspaceInput) => Promise<void>;
  updateWorkspace: (patch: WorkspacePatch) => Promise<void>;
};

const WorkspacesContext = createContext<WorkspacesContextValue | null>(null);

export function useWorkspaces() {
  const context = useContext(WorkspacesContext);
  if (!context) throw new Error("useWorkspaces must be used inside <WorkspacesProvider>");
  return context;
}

export function WorkspacesProvider({ children }: { children: ReactNode }) {
  const [data, setData] = useState<WorkspacesResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  // The URL's workspace segment. It is `undefined` until this client
  // component renders under a `/{workspace}` route.
  const params = useParams<{ workspace: string }>();
  const slug = params?.workspace;
  const workspace =
    data?.workspaces.find((item) => item.slug === slug || item.id === slug) ?? null;
  const role = workspace?.role ?? null;

  const refresh = useCallback(async () => {
    try {
      setData(await request<WorkspacesResponse>("/api/workspaces"));
      setError(null);
    } catch (error) {
      setError(error instanceof Error ? error.message : "Could not load workspaces.");
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    request<WorkspacesResponse>("/api/workspaces").then(
      (result) => { if (!cancelled) setData(result); },
      (error) => { if (!cancelled) setError(error instanceof Error ? error.message : "Could not load workspaces."); },
    );
    return () => { cancelled = true; };
  }, []);

  const switchWorkspace = useCallback((target: string) => {
    // A full load drops every page state, stream and cache of the workspace
    // being left — the same isolation switching had when it wrote a cookie.
    // It always lands on sessions: the rest of the old URL names something of
    // the old workspace (a session id, an admin-only settings page), which the
    // new one either doesn't have or the member can't open, so carrying it
    // over lands on a broken page.
    // the reload is the point: `useRouter().push()` keeps the previous workspace's state alive.
    window.location.assign(`/${target}/sessions`);
  }, []);

  const createWorkspace = async (input: WorkspaceInput) => {
    const { workspace: created } = await request<{ workspace: WorkspaceMembership }>("/api/workspaces", {
      method: "POST", body: JSON.stringify(input),
    });
    setData((current) => current && ({ ...current, workspaces: [...current.workspaces, created] }));
    // the reload is the point: the new workspace starts with a clean page.
    window.location.assign(`/${created.slug}/sessions`);
  };

  const updateWorkspace = async (patch: WorkspacePatch) => {
    if (!workspace) throw new Error("The URL does not name one of your workspaces.");
    const { workspace: updated } = await request<{ workspace: WorkspaceMembership }>(`/api/workspaces/${workspace.slug}`, {
      method: "PATCH", body: JSON.stringify(patch),
    });
    setData((current) => current && ({
      ...current, workspaces: current.workspaces.map((item) => item.id === updated.id ? updated : item),
    }));
  };

  return (
    <WorkspacesContext.Provider value={{
      workspaces: data?.workspaces ?? null, workspace, role, error, refresh,
      switchWorkspace, createWorkspace, updateWorkspace,
    }}>
      {children}
    </WorkspacesContext.Provider>
  );
}
