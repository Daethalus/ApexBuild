// When a scheduled rebuild of a workspace's image is due, by the clocks of its
// time zone, also on the days they are set forward or back.
import assert from "node:assert/strict";
import { test } from "node:test";

import { nextRebuildAt } from "../src/server/rebuild-schedule.ts";

const EVERY_DAY = [0, 1, 2, 3, 4, 5, 6];
const next = (time: string, days: number[], timeZone: string, now: string) =>
  nextRebuildAt({ time, days, timeZone }, new Date(now)).toISOString();

test("the next time is today's, or the next chosen day's", () => {
  assert.equal(next("03:00", EVERY_DAY, "UTC", "2026-12-30T02:59:59.999Z"), "2026-12-30T03:00:00.000Z");
  assert.equal(next("03:00", EVERY_DAY, "UTC", "2026-12-30T03:00:00.000Z"), "2026-12-31T03:00:00.000Z");
  assert.equal(next("00:00", EVERY_DAY, "UTC", "2026-12-31T00:00:01.000Z"), "2027-01-01T00:00:00.000Z");
  // 2026-12-30 is a Wednesday.
  assert.equal(next("03:00", [3], "UTC", "2026-12-30T01:00:00.000Z"), "2026-12-30T03:00:00.000Z");
  assert.equal(next("03:00", [3], "UTC", "2026-12-30T04:00:00.000Z"), "2027-01-06T03:00:00.000Z");
  assert.equal(next("03:00", [1, 5], "UTC", "2026-12-30T04:00:00.000Z"), "2027-01-01T03:00:00.000Z");
});

test("the day and the time are those of the time zone", () => {
  // Thursday there already, and still Tuesday there.
  assert.equal(next("03:00", [4], "Pacific/Auckland", "2026-12-30T12:00:00.000Z"), "2026-12-30T14:00:00.000Z");
  assert.equal(next("22:00", [2], "America/Los_Angeles", "2026-12-30T05:00:00.000Z"), "2026-12-30T06:00:00.000Z");
  assert.equal(next("03:00", EVERY_DAY, "Asia/Kolkata", "2026-12-30T00:00:00.000Z"), "2026-12-30T21:30:00.000Z");
});

test("clocks that are set forward or back: once a day, at the same time of day", () => {
  // Berlin, 2026-03-29: 02:00 is followed by 03:00.
  assert.equal(next("03:00", EVERY_DAY, "Europe/Berlin", "2026-03-28T12:00:00.000Z"), "2026-03-29T01:00:00.000Z");
  assert.equal(next("02:30", EVERY_DAY, "Europe/Berlin", "2026-03-28T12:00:00.000Z"), "2026-03-29T01:30:00.000Z");
  assert.equal(next("02:30", EVERY_DAY, "Europe/Berlin", "2026-03-29T01:30:00.000Z"), "2026-03-30T00:30:00.000Z");
  // 2026-10-25: 02:00 to 03:00 comes twice.
  assert.equal(next("02:30", EVERY_DAY, "Europe/Berlin", "2026-10-24T12:00:00.000Z"), "2026-10-25T00:30:00.000Z");
  assert.equal(next("02:30", EVERY_DAY, "Europe/Berlin", "2026-10-25T00:30:00.000Z"), "2026-10-26T01:30:00.000Z");
  // A year of nights is a year of rebuilds.
  let at = new Date("2026-01-01T00:00:00.000Z");
  for (let night = 0; night < 365; night++) at = nextRebuildAt({ time: "02:30", days: EVERY_DAY, timeZone: "America/New_York" }, at);
  assert.equal(at.toISOString(), "2026-12-31T07:30:00.000Z");
});
