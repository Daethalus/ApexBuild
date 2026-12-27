// The account landing page's inbox: every workspace's inbox in one place. Each item carries the workspace it came from, so the
// UI can filter by workspace and link into `/sessions/{id}`.
import type { InboxItem } from "./types.ts";

/** The workspace an all-inbox item belongs to. */
export type AllInboxWorkspace = {
  id: string;
  name: string;
  slug: string;
};

/** One notification, tagged with the workspace it came from. */
export type AllInboxItem = InboxItem & {
  workspace: AllInboxWorkspace;
};

/** What `GET /api/inbox` returns. `unread` is the sum of `counts`. */
export type AllInboxResponse = {
  items: AllInboxItem[];
  /** Unread, non-archived items across every workspace the caller can open. */
  unread: number;
  /** Unread, non-archived item counts by workspace id: every workspace the caller can open, 0 included. */
  counts: Record<string, number>;
};

/** `GET /api/inbox?archived=true`: the caller's archived items across every
 *  workspace they belong to, newest archived first. */
export type AllArchivedInboxResponse = { items: AllInboxItem[] };

export type AllInboxAction = "read-all" | "archive-all";

/** `PATCH /api/inbox`: mark everything read, or archive everything. With
 *  `workspaceId`, only that workspace's items. */
export type AllInboxActionRequest = {
  action: AllInboxAction;
  workspaceId?: string;
};

/** `PATCH /api/inbox/:id`: one item's read state. */
export type AllInboxItemPatchRequest = { unread: boolean };
