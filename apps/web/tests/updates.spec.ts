import type { Page } from "@playwright/test";

import type { Updates } from "@apex/protocol/updates";

import { toLocalTime, toUtcMinute } from "../src/lib/updates/time.ts";
import { expect, pathOf, setCookies, test } from "./app.ts";

const CURRENT = { id: "sha-74986e5a8cbb", builtAt: "2026-12-29T20:11:00.000Z" };
const NEXT = { id: "sha-0123456789ab", builtAt: "2026-12-30T05:20:00.000Z" };
const OLD = { build: "sha-000000000001", updatable: true };
const SINCE = "2026-12-30T08:00:00.000Z";

type Worker = Updates["workers"][number];
const worker = (id: string, more: Partial<Worker>): Worker => ({ id, online: true, active: 0, version: OLD, update: null, ...more });
const update = (state: string, message?: string) =>
  ({ build: CURRENT.id, state, since: SINCE, ...(message && { message }) }) as Worker["update"];

/** Answers with these updates, which a test can change again. */
async function serve(page: Page, change: Partial<Updates> = {}) {
  const state = {
    updates: { current: CURRENT, settings: { minute: 480 }, workers: [], ...change } as Updates,
    sent: [] as { path: string; body: unknown }[],
    refuse: null as string | null,
    down: false,
    /** What a request does that isn't a read. */
    act: () => {},
  };
  await page.route("**/api/updates**", (route) => {
    if (state.down) return route.abort();
    const request = route.request();
    if (request.method() !== "GET") {
      state.sent.push({ path: new URL(request.url()).pathname, body: request.postDataJSON() });
      if (state.refuse) return route.fulfill({ status: 409, json: { error: state.refuse } });
      state.act();
    }
    return route.fulfill({ json: state.updates });
  });
  return state;
}

// The refusals and the server that is away.
test.use({ allowed: [/\/api\/updates/] });

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });

test("each worker says how far it is with the server's version", async ({ page }) => {
  await serve(page, {
    workers: [
      worker("done", { version: { build: CURRENT.id, updatable: true } }),
      worker("next", {}),
      worker("working", { active: 2 }),
      worker("away", { online: false }),
      worker("loading", { update: update("downloading") }),
      worker("busy", { active: 3, update: update("waiting") }),
      worker("broken", { update: update("failed", "no space left on device") }),
      worker("fixed", { version: { ...OLD, updatable: false, reason: "It can't update itself: APEX_IMAGE says which image it uses." } }),
      worker("ancient", { version: null }),
    ],
  });
  await page.goto("/settings/updates");
  await expect(page.getByRole("link", { name: "74986e5a8cbb" })).toHaveAttribute("href", /commit\/74986e5a8cbb$/);
  const time = await page.getByLabel("Busy workers update from").inputValue();
  for (const [id, text] of [
    ["done", "Same version as the server"],
    ["next", "It updates in a moment."],
    ["working", `It updates as soon as it has no runs, and from ${time} on takes no new ones for that.`],
    ["away", "It updates when it is online again."],
    ["loading", "Downloading the new version"],
    ["busy", "Takes no new runs, waiting for 3 runs to end"],
    ["broken", "The update failed: no space left on device"],
    ["fixed", "APEX_IMAGE says which image it uses."],
    ["ancient", "Update it by hand once, then it can follow."],
  ]) {
    await expect(page.getByRole("listitem").filter({ has: page.getByRole("link", { name: id, exact: true }) })).toContainText(text);
  }
});

test("busy workers can be told to update now", async ({ page }) => {
  const state = await serve(page, { workers: [worker("working", { active: 2 })] });
  await page.goto("/settings/updates");
  state.refuse = "This server wasn't started from a published image.";
  await button(page, "Update now").click();
  await expect(page.getByRole("alert")).toContainText("published image");
  state.refuse = null;
  state.act = () => {
    state.updates = { ...state.updates, workers: [worker("working", { active: 2, update: update("downloading") })] };
  };
  await button(page, "Update now").click();
  await expect(page.getByText("Downloading the new version")).toBeVisible();
  await expect(button(page, "Update now")).toHaveCount(0);
  expect(state.sent.map(({ path }) => path)).toEqual(["/api/updates/start", "/api/updates/start"]);
  state.updates = { ...state.updates, workers: [worker("working", { version: { build: CURRENT.id, updatable: true } })] };
  // The page reads again 10 seconds after it last did.
  await expect(page.getByText("Same version as the server")).toBeVisible({ timeout: 15_000 });
});

test("the time is saved in UTC and shown as the browser's", async ({ page }) => {
  const state = await serve(page);
  await page.goto("/settings/updates");
  const field = page.getByLabel("Busy workers update from");
  await field.fill("23:30");
  state.refuse = "The time must be a minute of the day.";
  await button(page, "Save changes").click();
  await expect(page.getByText("The time must be a minute").last()).toBeVisible();
  await expect(field).toHaveValue("23:30");
  state.refuse = null;
  const minute = await page.evaluate(() => (23 * 60 + 30 + new Date().getTimezoneOffset() + 1440) % 1440);
  state.act = () => {
    state.updates = { ...state.updates, settings: { minute } };
  };
  await button(page, "Save changes").click();
  await expect(page.getByText("Changes saved").last()).toBeVisible();
  expect(state.sent.at(-1)).toEqual({ path: "/api/updates", body: { minute } });
  await expect(field).toHaveValue("23:30");
});

test("the page loads itself again when the server has become another version", async ({ page }) => {
  const state = await serve(page, { workers: [worker("loading", { update: update("downloading") })] });
  await page.goto("/settings/updates");
  await expect(page.getByRole("link", { name: "74986e5a8cbb" })).toBeVisible();
  state.updates = { ...state.updates, current: NEXT };
  await page.waitForEvent("load");
  await expect(page.getByRole("link", { name: "0123456789ab" })).toBeVisible();
});

test("a server nobody published says so, and the desktop app has no such page", async ({ page, context }) => {
  await serve(page, { current: null });
  await page.goto("/settings/updates");
  await expect(page.getByText("wasn't started from a published image")).toBeVisible();
  await expect(page.getByLabel("Busy workers update from")).toHaveCount(0);
  await setCookies(context, { "mock-mode": "local" });
  await page.goto("/settings/updates");
  await expect.poll(() => pathOf(page)).toBe("/settings/github-app");
  await expect(page.getByRole("link", { name: "Updates" })).toHaveCount(0);
});

test("the time is converted both ways, over midnight too", () => {
  // Minutes to add to local time for UTC: 180 in São Paulo, -330 in India.
  expect(toLocalTime(480, 180)).toBe("05:00");
  expect(toUtcMinute("05:00", 180)).toBe(480);
  expect(toLocalTime(60, 180)).toBe("22:00");
  expect(toUtcMinute("22:00", 180)).toBe(60);
  expect(toLocalTime(1200, -330)).toBe("01:30");
  expect(toUtcMinute("01:30", -330)).toBe(1200);
  expect(toUtcMinute("5")).toBeNull();
});
