// What the sidebar's "Recent" list shows and how: its menu's choices, in this
// browser. The server narrows the list (`recentQuery`), so older sessions take
// the places of the ones left out; the same is applied here to what is loaded,
// which has the open page's session too, and changes before the next read.
import { useCallback, useMemo } from "react";

import { useWorkspaces } from "@/components/workspaces/workspaces-provider";
import { usePreference } from "@/lib/use-preference";
import { DIRECTOR } from "@/lib/workspaces/workspace-choice";
import {
  type AccountSession,
  type RecentSessionsQuery,
  SESSION_STATUSES,
  sessionStatus,
} from "@apex/protocol/sessions";

/** The choice of a filter that leaves nothing out. */
export const ANY = "any";

const STATUSES = [ANY, ...SESSION_STATUSES] as const;
const DAYS = [ANY, "1", "3", "7", "30"] as const;
const GROUPS = ["none", "workspace", "date", "status"] as const;
const ORDERS = ["updated", "created", "title"] as const;

export type RecentView = {
  /** A workspace's id, `DIRECTOR` or `ANY`. */
  workspace: string;
  status: (typeof STATUSES)[number];
  /** Changed in the last so many days. */
  days: (typeof DAYS)[number];
  group: (typeof GROUPS)[number];
  sort: (typeof ORDERS)[number];
};

const NO_FILTERS = { workspace: ANY, status: ANY, days: ANY } as const;
const DEFAULT_VIEW: RecentView = { ...NO_FILTERS, group: "none", sort: "updated" };

type Labels<K extends keyof RecentView> = Record<RecentView[K], string>;

export const STATUS_LABELS: Labels<"status"> = {
  [ANY]: "All",
  working: "In progress",
  completed: "Finished",
  failed: "Failed",
  cancelled: "Cancelled",
};
export const DAYS_LABELS: Labels<"days"> = {
  [ANY]: "Any time",
  1: "Last 24 hours",
  3: "Last 3 days",
  7: "Last 7 days",
  30: "Last 30 days",
};
export const GROUP_LABELS: Labels<"group"> = {
  none: "None",
  workspace: "Workspace",
  date: "Date",
  status: "Status",
};
export const SORT_LABELS: Labels<"sort"> = {
  updated: "Last activity",
  created: "Date started",
  title: "Title",
};

const key = (name: keyof RecentView) => `apex.sidebar.recent.${name}`;

/** The view, kept in this browser. A workspace the user can't open any more counts as `ANY`. */
export function useRecentView() {
  const { workspaces } = useWorkspaces();
  const [workspace, setWorkspace] = usePreference<string>(key("workspace"), ANY, [
    ANY,
    DIRECTOR,
    ...(workspaces ?? []).map(({ id }) => id),
  ]);
  const [status, setStatus] = usePreference(key("status"), DEFAULT_VIEW.status, STATUSES);
  const [days, setDays] = usePreference(key("days"), DEFAULT_VIEW.days, DAYS);
  const [group, setGroup] = usePreference(key("group"), DEFAULT_VIEW.group, GROUPS);
  const [sort, setSort] = usePreference(key("sort"), DEFAULT_VIEW.sort, ORDERS);

  const view = useMemo<RecentView>(
    () => ({ workspace, status, days, group, sort }),
    [workspace, status, days, group, sort]
  );
  const change = useCallback(
    (next: Partial<RecentView>) => {
      if (next.workspace) setWorkspace(next.workspace);
      if (next.status) setStatus(next.status);
      if (next.days) setDays(next.days);
      if (next.group) setGroup(next.group);
      if (next.sort) setSort(next.sort);
    },
    [setWorkspace, setStatus, setDays, setGroup, setSort]
  );
  return {
    view,
    change,
    clearFilters: () => change(NO_FILTERS),
    reset: () => change(DEFAULT_VIEW),
  };
}

export const isFiltered = ({ workspace, status, days }: RecentView) =>
  workspace !== ANY || status !== ANY || days !== ANY;

export const isDefault = (view: RecentView) =>
  !isFiltered(view) && view.group === DEFAULT_VIEW.group && view.sort === DEFAULT_VIEW.sort;

/** What the server has to know of it. By title, it is still the last sessions that are listed. */
export const recentQuery = ({ workspace, status, days, sort }: RecentView): RecentSessionsQuery => ({
  ...(workspace !== ANY && { workspace }),
  ...(status !== ANY && { status }),
  ...(days !== ANY && { days: Number(days) }),
  ...(sort === "created" && { sort }),
});

const DAY_MS = 24 * 60 * 60_000;

const passes = (session: AccountSession, { workspace, status, days }: RecentView) =>
  (workspace === ANY ||
    (workspace === DIRECTOR ? session.kind === "director" : session.workspace?.id === workspace)) &&
  (status === ANY || sessionStatus(session) === status) &&
  (days === ANY || Date.parse(session.updatedAt) >= Date.now() - Number(days) * DAY_MS);

/** The time a session is listed by. */
const timeOf = (session: AccountSession, { sort }: RecentView) =>
  Date.parse(sort === "created" ? session.createdAt : session.updatedAt);

/** The newest `limit` of the unpinned sessions that pass the filters, in the view's order. */
export function recentSessions(list: AccountSession[], view: RecentView, limit: number) {
  const recent = list
    .filter((session) => !session.pinnedAt && passes(session, view))
    .sort((a, b) => timeOf(b, view) - timeOf(a, view))
    .slice(0, limit);
  return view.sort === "title"
    ? recent.sort((a, b) => a.title.localeCompare(b.title, undefined, { numeric: true, sensitivity: "base" }))
    : recent;
}

export type RecentGroup = { id: string; label: string; sessions: AccountSession[] };

/** The dates' groups, newest first: each has the sessions since the start of a day. */
const DATE_GROUPS = [
  { label: "Today", daysAgo: 0 },
  { label: "Yesterday", daysAgo: 1 },
  { label: "Last 7 days", daysAgo: 7 },
  { label: "Last 30 days", daysAgo: 30 },
  { label: "Older", daysAgo: Infinity },
];

function dateGroup(time: number) {
  const now = new Date();
  const index = DATE_GROUPS.findIndex(
    ({ daysAgo }) =>
      daysAgo === Infinity ||
      // Not a multiple of 24 hours: the clocks may have changed meanwhile.
      time >= new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysAgo).getTime()
  );
  return { id: String(index), label: DATE_GROUPS[index].label, place: index };
}

const STATUS_GROUPS = ["working", "failed", "cancelled", "completed"] as const;

function statusGroup(session: AccountSession) {
  const status = sessionStatus(session);
  return status
    ? { id: status, label: STATUS_LABELS[status], place: STATUS_GROUPS.indexOf(status) }
    : { id: "new", label: "Not started", place: STATUS_GROUPS.length };
}

/** The director's first, then the workspaces by name: they keep their places as sessions change. */
const workspaceGroup = ({ workspace }: AccountSession) =>
  workspace
    ? { id: workspace.id, label: workspace.name, place: 1 }
    : { id: DIRECTOR, label: "Director", place: 0 };

/** `sessions` under the headings the view asks for, each group in their order; `null` without any. */
export function groupRecent(sessions: AccountSession[], view: RecentView): RecentGroup[] | null {
  if (view.group === "none") return null;
  const groups = new Map<string, RecentGroup & { place: number }>();
  for (const session of sessions) {
    const group =
      view.group === "workspace"
        ? workspaceGroup(session)
        : view.group === "status"
          ? statusGroup(session)
          : dateGroup(timeOf(session, view));
    const known = groups.get(group.id);
    if (known) known.sessions.push(session);
    else groups.set(group.id, { ...group, sessions: [session] });
  }
  return [...groups.values()].sort(
    (a, b) => a.place - b.place || a.label.localeCompare(b.label) || a.id.localeCompare(b.id)
  );
}
