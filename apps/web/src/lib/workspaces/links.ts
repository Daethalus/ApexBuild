/**
 * Paths of pages and API routes. What belongs to a workspace is at
 * `/{slug}/...` and `/api/workspaces/{slug}/...`. Sessions and tasks are named
 * by their id alone (docs/architecture.md §11): always link to them with
 * `sessionHref` and `taskHref`.
 */

/** A page path inside a workspace: `/{slug}{path}` (`path` starts with `/`). */
export function workspaceHref(workspace: string, path = ""): string {
  return `/${encodeURIComponent(workspace)}${path}`;
}

/** Where a workspace opens: its board. */
export const workspaceHome = (workspace: string) => workspaceHref(workspace, "/tasks");

/** The new session page. */
export const sessionsHref = "/sessions";

/** Every session, with a filter. */
export const allSessionsHref = "/sessions/all";

/** A session's page: a chat, the director's, a task's, or a transcript. */
export const sessionHref = (id: string) => `/sessions/${encodeURIComponent(id)}`;

/** The session whose page `pathname` is, if it is one. */
export const sessionOfPath = (pathname: string) =>
  /^\/sessions\/([0-9a-f-]{36})$/i.exec(pathname)?.[1] ?? null;

/** The tasks assigned to the user. */
export const tasksHref = "/tasks";

/** The form for a new task, in any workspace; `status` is the one it starts with. */
export const newTaskHref = (status?: string) => `${tasksHref}/new${status ? `?status=${status}` : ""}`;

/** A task's page. */
export const taskHref = (id: string) => `/tasks/${encodeURIComponent(id)}`;

/** The inbox, of all workspaces. `item` opens one of its items, `workspace` (a slug) shows one workspace's. */
export function inboxHref(open: { item?: string; workspace?: string } = {}): string {
  const query = new URLSearchParams(open).toString();
  return `/inbox${query && `?${query}`}`;
}

/** A workspace-scoped API path: `/api/workspaces/{slug}{path}`. */
export function workspaceApi(workspace: string, path = ""): string {
  return `/api/workspaces/${encodeURIComponent(workspace)}${path}`;
}
