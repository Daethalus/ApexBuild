import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
} from "react";

import { request, setNotFoundHandler } from "@/lib/api-client";
import type {
  WorkspaceMembership,
  WorkspacePatch,
  WorkspaceRole,
  WorkspacesResponse,
} from "@/lib/workspaces/types";
import { useWorkspaceSlug } from "@/lib/workspaces/use-workspace";

type WorkspacesContextValue = {
  /** The ones the user can open; `null` until the first load completes. */
  workspaces: WorkspaceMembership[] | null;
  error: string | null;
  refresh: () => Promise<void>;
  /** Put a workspace that was just created or changed in the list. */
  putWorkspace: (workspace: WorkspaceMembership) => void;
};

const WorkspacesContext = createContext<WorkspacesContextValue | null>(null);

/** The user's workspaces, and the one this part of the page is about. */
export function useWorkspaces() {
  const context = useContext(WorkspacesContext);
  if (!context) throw new Error("useWorkspaces must be used inside <WorkspacesProvider>");
  const { workspaces, putWorkspace } = context;
  const slug = useWorkspaceSlug();
  /** `null` while the list loads, and where the page has no workspace. */
  const workspace =
    workspaces?.find((item) => item.slug === slug || item.id === slug) ?? null;
  /** The signed-in user's role in it. */
  const role: WorkspaceRole | null = workspace?.role ?? null;

  const updateWorkspace = async (patch: WorkspacePatch) => {
    if (!workspace) throw new Error("This page isn't in one of your workspaces.");
    const { workspace: updated } = await request<{ workspace: WorkspaceMembership }>(
      `/api/workspaces/${workspace.slug}`,
      { method: "PATCH", body: JSON.stringify(patch) }
    );
    putWorkspace(updated);
  };

  return { ...context, workspace, role, updateWorkspace };
}

/** The user's workspaces, once for the account's pages and every workspace's. */
export function WorkspacesProvider({
  initialWorkspaces,
  children,
}: {
  /** `null` when they aren't loaded yet. */
  initialWorkspaces: WorkspaceMembership[] | null;
  children: ReactNode;
}) {
  const [workspaces, setWorkspaces] = useState(initialWorkspaces);
  const [error, setError] = useState<string | null>(null);

  /** How often they were asked for: an earlier answer that arrives late doesn't count. */
  const reads = useRef(0);
  const refresh = useCallback(() => {
    const read = ++reads.current;
    return request<WorkspacesResponse>("/api/workspaces").then(
      (result) => {
        if (read !== reads.current) return;
        setWorkspaces(result.workspaces);
        setError(null);
      },
      (error) => {
        if (read !== reads.current) return;
        setError(error instanceof Error ? error.message : "Could not load workspaces.");
      }
    );
  }, []);

  // One the user lost answers 404, and so does everything in it. A session or
  // a task doesn't say which workspace it was in.
  const onNotFound = useEffectEvent((url: string) => {
    const [, , kind, name] = url.split(/[/?]/);
    const lost =
      kind === "workspaces"
        ? workspaces?.some(({ id, slug }) => slug === name || id === name)
        : kind === "sessions" || kind === "tasks" || kind === "runs";
    if (lost) void refresh();
  });
  useEffect(() => {
    setNotFoundHandler((url) => onNotFound(url));
    return () => setNotFoundHandler(null);
  }, []);

  useEffect(() => {
    if (!initialWorkspaces) void refresh();
  }, [initialWorkspaces, refresh]);

  const putWorkspace = useCallback(
    (workspace: WorkspaceMembership) => {
      setWorkspaces(
        (current) =>
          current && [
            ...current.filter((item) => item.id !== workspace.id),
            workspace,
          ].sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      );
      void refresh();
    },
    [refresh]
  );

  const value = useMemo(
    () => ({ workspaces, error, refresh, putWorkspace }),
    [workspaces, error, refresh, putWorkspace]
  );
  return <WorkspacesContext value={value}>{children}</WorkspacesContext>;
}
