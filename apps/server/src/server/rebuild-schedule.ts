// When a workspace's image is made again by itself (docs/runtimes.md §4): a time
// of day on some days of the week, by the clocks of one time zone.
import type { RebuildSchedule } from "@apex/protocol/workspace-image";

import { WorkspaceImageError } from "./workspace-image-error.ts";

const DAY_MS = 24 * 60 * 60_000;
const MAX_ZONE_CHARS = 64;

const invalid = (message: string) => new WorkspaceImageError(message, 400);

function clockOf(timeZone: string): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat("en-US", {
    timeZone,
    calendar: "gregory",
    numberingSystem: "latn",
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
  });
}

/** Checks the body of `PUT /api/workspaces/:workspace/image/schedule`. Null: no schedule. */
export function parseRebuildSchedule(body: unknown): RebuildSchedule | null {
  const schedule = typeof body === "object" && body !== null ? (body as Record<string, unknown>).schedule : undefined;
  if (schedule === null) return null;
  if (typeof schedule !== "object" || Array.isArray(schedule)) {
    throw invalid("schedule must be an object, or null for none.");
  }
  const { time, days, timeZone, ...rest } = schedule as Record<string, unknown>;
  const [other] = Object.keys(rest);
  if (other) throw invalid(`A schedule has no "${other}".`);
  if (typeof time !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) {
    throw invalid("The time must be like 03:00, from 00:00 to 23:59.");
  }
  if (!Array.isArray(days) || !days.every((day) => Number.isInteger(day) && day >= 0 && day <= 6)) {
    throw invalid("The days must be numbers from 0 for Sunday to 6 for Saturday.");
  }
  if (!days.length) throw invalid("Choose at least one day.");
  if (typeof timeZone !== "string" || !timeZone || timeZone.length > MAX_ZONE_CHARS) {
    throw invalid("The time zone is missing.");
  }
  try {
    clockOf(timeZone);
  } catch {
    throw invalid("The server doesn't know this time zone. It must be like Europe/Berlin or UTC.");
  }
  return { time, days: [...new Set<number>(days)].sort(), timeZone };
}

/** The first time of the schedule after `now`. */
export function nextRebuildAt({ time, days, timeZone }: RebuildSchedule, now: Date): Date {
  const clock = clockOf(timeZone);
  /** What the clocks show at an instant, as if they were UTC's. */
  const shown = (at: number) => {
    const parts = Object.fromEntries(clock.formatToParts(at).map(({ type, value }) => [type, Number(value)]));
    return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
  };
  const [hours, minutes] = time.split(":").map(Number);
  const today = Math.floor(shown(now.getTime()) / DAY_MS) * DAY_MS;
  // The same day next week is the last one it can be.
  for (let day = today; day <= today + 7 * DAY_MS; day += DAY_MS) {
    if (!days.includes(new Date(day).getUTCDay())) continue;
    const at = instantOf(day + (hours * 60 + minutes) * 60_000, shown);
    if (at > now.getTime()) return new Date(at);
  }
  throw new Error("The schedule has no days.");
}

/**
 * When the clocks show `wanted`. Of a time they show twice, as they are set
 * back, the first; one that they skip, as they are set forward, comes as much later.
 */
function instantOf(wanted: number, shown: (at: number) => number): number {
  const offsetAt = (at: number) => shown(at) - at;
  const before = wanted - offsetAt(wanted - DAY_MS);
  if (shown(before) === wanted) return before;
  const after = wanted - offsetAt(wanted + DAY_MS);
  return shown(after) === wanted ? after : before;
}
