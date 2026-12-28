// What happens to the files a worker keeps for its sessions between their runs:
// the table in docs/runtimes.md §5, as a function of what the worker reported
// and what the database knows (`session-files-store.ts`).
//
// The files are a cache: the conversation, the attachments and the pushed
// branches are on the server. Still, a session may have work in them that was
// never pushed, so only a session that is done loses its files early.
import type { SessionDataAction, SessionDataItem, SessionDataReport } from "@apex/protocol/dispatch";
import type { SessionDataSettings } from "@apex/protocol/worker-settings";

import { copyKey } from "./worker-report.ts";

/** What the database knows of a session, and of one copy of its files. */
export type SessionFacts = {
  subagent: boolean;
  archived: boolean;
  /**
   * It has a run, queued or running, a message that waits for one, or subagents
   * whose results will start one.
   */
  active: boolean;
  /** When its last run ended, in ms. */
  idleSince: number;
  /**
   * The last run that worked in these files left nothing that exists nowhere
   * else. Not the session's last run: that may have worked in another copy.
   */
  clean: boolean;
  /** Every branch it pushed was merged, or it pushed none. */
  merged: boolean;
};

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
/** How long a session that is done keeps its files, in case it goes on after all. */
const DONE_SUBAGENT_MS = HOUR_MS;
const DONE_MS = DAY_MS;
/** The GB people see, as in `formatBytes`. */
const GB = 1024 ** 3;
/**
 * How much of its size a session is assumed to free when it is packed. A guess:
 * the next report has the real size, and what is still missing is freed then.
 */
const PACKING_FREES = 0.5;

const longerThan = (idleMs: number, limit: number | null, unitMs: number) => limit !== null && idleMs >= limit * unitMs;

/** What the table's first four rows say about one session. */
function byItself(
  item: SessionDataItem,
  facts: SessionFacts | undefined,
  settings: SessionDataSettings,
  now: number
): SessionDataAction["action"] | null {
  if (!facts) return "delete";
  const idleMs = now - facts.idleSince;
  if (facts.clean && facts.merged && idleMs >= (facts.subagent ? DONE_SUBAGENT_MS : DONE_MS)) return "delete";
  if (longerThan(idleMs, facts.subagent ? settings.subagentKeepDays : settings.keepDays, DAY_MS)) return "delete";
  if (item.state === "ready" && (facts.archived || longerThan(idleMs, settings.compactAfterHours, HOUR_MS))) {
    return "compact";
  }
  return null;
}

/**
 * What the worker should pack and delete now. `facts` has, by `copyKey`, every
 * item of the report whose session exists. A session that is in use, there or
 * here, is left alone.
 */
export function decideSessionFiles(
  report: SessionDataReport,
  facts: ReadonlyMap<string, SessionFacts>,
  settings: SessionDataSettings,
  now = Date.now()
): SessionDataAction[] {
  const actions = new Map<SessionDataItem, SessionDataAction["action"]>();
  const idle = report.items.filter((item) => !item.busy && !facts.get(copyKey(item))?.active);
  for (const item of idle) {
    const action = byItself(item, facts.get(copyKey(item)), settings, now);
    if (action) actions.set(item, action);
  }
  if (settings.maxGb !== null) makeRoom(report, idle, facts, settings.maxGb * GB, actions);
  return [...actions].map(([{ sessionId, engine, isolation }, action]) => ({
    sessionId,
    ...(engine !== undefined && { engine }),
    ...(isolation !== undefined && { isolation }),
    action,
  }));
}

/**
 * The table's last row: pack, then delete, the longest idle first, until enough
 * is on its way out. Work that was never pushed is deleted after all the rest.
 */
function makeRoom(
  report: SessionDataReport,
  idle: SessionDataItem[],
  facts: ReadonlyMap<string, SessionFacts>,
  limit: number,
  actions: Map<SessionDataItem, SessionDataAction["action"]>
): void {
  let over = report.items.reduce((sum, item) => sum + (item.bytes ?? 0), 0) - limit;
  for (const item of idle) {
    const action = actions.get(item);
    if (action) over -= (item.bytes ?? 0) * (action === "delete" ? 1 : PACKING_FREES);
  }
  if (over <= 0) return;
  // One that wasn't measured can't be counted, so it waits for the next report.
  const left = idle
    .filter((item) => item.bytes && !actions.has(item))
    .map((item) => ({ item, ...facts.get(copyKey(item))! }))
    .sort((a, b) => a.idleSince - b.idleSince);
  // The archive is written before the files go. On a disk too full for that,
  // packing would fail each time and nothing would ever be freed.
  const packs = (item: SessionDataItem) =>
    item.state === "ready" && (report.freeBytes === undefined || report.freeBytes >= item.bytes! * PACKING_FREES);
  for (const { item } of left) {
    if (over <= 0) return;
    if (!packs(item)) continue;
    actions.set(item, "compact");
    over -= item.bytes! * PACKING_FREES;
  }
  for (const { item } of left.toSorted((a, b) => Number(b.clean) - Number(a.clean))) {
    if (over <= 0) return;
    if (actions.has(item)) continue;
    actions.set(item, "delete");
    over -= item.bytes!;
  }
}
