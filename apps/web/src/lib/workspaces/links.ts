/**
 * Path helpers for workspace-scoped URLs. A workspace only ever exists in the
 * address bar: pages live at `/{slug}/...` and their API at
 * `/api/workspaces/{slug}/...`, so every link and request is built from the
 * slug the URL named — nothing is stored.
 */

/** A page path inside a workspace: `/{slug}{path}` (`path` starts with `/`). */
export function workspaceHref(workspace: string, path = ""): string {
  return `/${encodeURIComponent(workspace)}${path}`;
}

/** A workspace-scoped API path: `/api/workspaces/{slug}{path}`. */
export function workspaceApi(workspace: string, path = ""): string {
  return `/api/workspaces/${encodeURIComponent(workspace)}${path}`;
}
