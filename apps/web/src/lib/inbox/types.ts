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
  /** Session the item came from, if any. */
  sessionId?: string;
  /** Its title, when it is in the user's own list of sessions. The lists of items have it. */
  sessionTitle?: string;
  actions?: string[];
};

export type InboxResponse = { items: InboxItem[]; unread: number };
export type InboxUnreadResponse = { unread: number };

/** `GET /api/workspaces/{workspace}/inbox?archived=true`: the user's archived
 *  notifications in the workspace, most recently archived first. */
export type ArchivedInboxResponse = { items: InboxItem[] };
