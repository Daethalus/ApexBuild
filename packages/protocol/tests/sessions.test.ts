import assert from "node:assert/strict";
import { test } from "node:test";

import { formatToolDuration, toolTimes } from "../src/sessions.ts";

test("a tool call's duration reads well from milliseconds to hours", () => {
  assert.deepEqual(
    [0, 340, 999, 1_000, 2_449, 59_999, 60_000, 187_400, 4_320_000].map(formatToolDuration),
    ["0ms", "340ms", "999ms", "1.0s", "2.4s", "59.9s", "1m 00s", "3m 07s", "1h 12m"]
  );
});

test("the time per tool leaves out calls without a duration, the slowest tool first", () => {
  assert.deepEqual(
    toolTimes([
      { name: "Read", durationMs: 0 },
      { name: "Bash", durationMs: 200 },
      { name: "Read", durationMs: 40 },
      { name: "Bash" },
      { name: "Bash", durationMs: 900 },
      { name: "Edit" },
    ]),
    [
      { name: "Bash", calls: 2, totalMs: 1_100, maxMs: 900 },
      { name: "Read", calls: 2, totalMs: 40, maxMs: 40 },
    ]
  );
});
