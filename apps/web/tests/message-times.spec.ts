import type { SessionDetail } from "@apex/protocol/sessions";

import { expect, ids, test } from "./app.ts";
import { fixtures } from "./mock/api.ts";

test.use({ timezoneId: "America/New_York" });

const NOW = "2026-12-28T15:00:00-05:00";

/** When a message was sent, and what it shows. */
const TIMES = [
  ["2025-12-31T12:00:00-05:00", "Dec 31, 2025"],
  ["2026-09-03T12:00:00-04:00", "3 Sep"],
  ["2026-12-20T12:00:00-05:00", "20 Dec"],
  ["2026-12-21T23:00:00-05:00", "21 Dec"],
  ["2026-12-22T09:00:00-05:00", "6 days ago"],
  ["2026-12-23T16:00:00-05:00", "5 days ago"],
  // Less than 48 hours, but not yesterday.
  ["2026-12-26T23:00:00-05:00", "2 days ago"],
  ["2026-12-27T09:00:00-05:00", "yesterday"],
  // The day before too, but the hours say more.
  ["2026-12-27T20:00:00-05:00", "19 hours ago"],
  ["2026-12-28T11:00:00-05:00", "4 hours ago"],
  ["2026-12-28T13:30:00-05:00", "1 hour ago"],
  ["2026-12-28T14:18:00-05:00", "42 minutes ago"],
  ["2026-12-28T14:58:30-05:00", "1 minute ago"],
  ["2026-12-28T14:59:30-05:00", "just now"],
  // The server's clock is ahead.
  ["2026-12-28T15:00:20-05:00", "just now"],
] as const;

test("a message shows when it was sent while the pointer is on it", async ({ page }) => {
  await page.clock.setFixedTime(NOW);
  const { session } = fixtures[`/api/sessions/${ids.chat}`] as { session: SessionDetail };
  const messages: SessionDetail["messages"] = TIMES.map(([sentAt], i) => ({
    id: `msg-${i}`,
    role: i % 2 ? "assistant" : "user",
    sentAt,
    versions: [`Message number ${i}.`],
  }));
  messages.push(
    { id: "msg-report", role: "user", kind: "subagent-report", sentAt: TIMES[9][0], versions: ["A report"] },
    { id: "msg-brief", role: "user", kind: "task-assignment", sentAt: TIMES[10][0], versions: ["A brief"] }
  );
  await page.route(`**/api/sessions/${ids.chat}`, (route) =>
    route.fulfill({ json: { session: { ...session, messages } } })
  );
  await page.goto(`/sessions/${ids.chat}`);

  const times = page.getByRole("log").locator("time");
  await expect(times).toHaveText([...TIMES.map(([, text]) => text), "4 hours ago", "1 hour ago"]);
  for (const [i, text] of [
    ...TIMES.map((_, i) => `Message number ${i}.`),
    "0 subagents finished",
    "The task was handed to the manager",
  ].entries()) {
    await expect(times.nth(i)).toHaveCSS("opacity", "0");
    await page.getByText(text, { exact: true }).hover();
    await expect(times.nth(i)).toHaveCSS("opacity", "1");
  }
  await expect(times.first()).toHaveAttribute("title", "Dec 31, 2025, 12:00 PM");

  // Going on to the time itself keeps it.
  await page.getByText("Message number 14.").hover();
  await times.nth(14).hover();
  await expect(times.nth(14)).toHaveCSS("opacity", "1");
  await page.mouse.move(0, 0);
  await expect(times.nth(14)).toHaveCSS("opacity", "0");
});
