import type { WorkspaceRef } from "@apex/protocol/sessions";

export const INBOX_KINDS = ["approval", "review", "failure", "mention", "done", "workflow"] as const;
export type InboxKind = (typeof INBOX_KINDS)[number];

/** One notification, as the browser sees it. */
export type InboxItem = {
  id: string;
  kind: InboxKind;
  title: string;
  from: string;
  preview: string;
  body: string;
  /** ISO 8601; the UI formats it relative to now. */
  when: string;
  unread: boolean;
  /** ISO 8601; set when the item was archived. */
  archivedAt?: string;
  /** The workspace it is about. */
  workspace: WorkspaceRef;
  /** Session the item came from, if any. */
  sessionId?: string;
  /** Its title, when it is in the user's own list of sessions. */
  sessionTitle?: string;
  actions?: string[];
};

/**
 * `GET /api/inbox`: the user's one inbox, with the items of every workspace
 * they can open. With `?workspace=` (a slug or an id), that one's items only.
 */
export type InboxResponse = {
  /** Newest first. */
  items: InboxItem[];
  /** How many of `items` are unread. */
  unread: number;
  /** Unread items by workspace id: every workspace the user can open, 0 included, whatever `?workspace=` says. */
  counts: Record<string, number>;
};

/** `GET /api/inbox?archived=true`: the archived items instead, last archived first. */
export type ArchivedInboxResponse = { items: InboxItem[] };

/** `PATCH /api/inbox`: mark everything read, or archive everything. With `workspace` (a slug or an id), its items only. */
export type InboxActionRequest = {
  action: "read-all" | "archive-all";
  workspace?: string;
};
