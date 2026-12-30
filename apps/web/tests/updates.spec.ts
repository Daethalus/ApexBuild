import type { Page } from "@playwright/test";

import type { Updates } from "@apex/protocol/updates";

import { toLocalTime, toUtcMinute } from "../src/lib/updates/time.ts";
import { expect, pathOf, setCookies, test } from "./app.ts";

const CURRENT = { id: "sha-74986e5a8cbb", builtAt: "2026-12-29T20:11:00.000Z" };
const NEWEST = { id: "sha-0123456789ab", builtAt: "2026-12-30T05:20:00.000Z" };
const RESTART = "https://coolify.example.com/api/v1/services/abc123/restart?latest=true";

/** Answers with these updates, which a test can change again. */
async function serve(page: Page, change: Partial<Updates> = {}) {
  const state = {
    updates: {
      current: CURRENT,
      newest: null,
      checkedAt: null,
      checkError: null,
      settings: { automatic: false, minute: 180, restartUrl: null, restartTokenHint: null },
      coolifyResource: null,
      server: null,
      workers: [],
      workersFollow: false,
      ...change,
    } as Updates,
    sent: [] as { path: string; body: unknown }[],
    refuse: null as string | null,
    down: false,
    /** What a request to start or look does. */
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

test("a newer version is found, and the update is watched to its end", async ({ page }) => {
  const state = await serve(page, { settings: { automatic: false, minute: 180, restartUrl: RESTART, restartTokenHint: "oken" } });
  await page.goto("/settings/updates");
  await expect(page.getByText("Nobody has looked for a newer version yet.")).toBeVisible();
  await expect(button(page, "Update now")).toHaveCount(0);

  state.act = () => Object.assign(state.updates, { newest: NEWEST, checkedAt: new Date().toISOString() });
  await button(page, "Look for updates").click();
  await expect(page.getByText("A newer version is there:")).toBeVisible();
  await expect(page.getByRole("link", { name: "What changed" })).toHaveAttribute("href", /compare\/74986e5a8cbb\.\.\.0123456789ab$/);

  const server = { build: NEWEST.id, from: CURRENT.id, state: "copying", startedAt: new Date().toISOString(), finishedAt: null, error: null, copy: null };
  state.act = () => Object.assign(state.updates, { server });
  await button(page, "Update now").click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("those on other workers go on");
  await dialog.getByRole("button", { name: "Update now" }).click();
  await expect(page.getByText("Copying the database first")).toBeVisible();
  expect(state.sent.map(({ path, body }) => [path, body])).toEqual([
    ["/api/updates/check", null],
    ["/api/updates/start", { what: "server" }],
  ]);

  state.updates = { ...state.updates, server: { ...server, state: "restarting" } as Updates["server"] };
  await expect(page.getByText("This page comes back by itself.")).toBeVisible({ timeout: 10_000 });
  state.down = true;
  await page.waitForTimeout(2_500);
  await expect(page.getByRole("alert")).toHaveCount(0);

  // The new server: the page loads itself again, to be the new build's too.
  state.updates = {
    ...state.updates,
    current: NEWEST,
    server: { ...server, state: "done", finishedAt: new Date().toISOString(), copy: "/data/before-update/apex.db" } as Updates["server"],
  };
  const loaded = page.waitForEvent("load");
  state.down = false;
  await loaded;
  await expect(page.getByText("This is the newest version.")).toBeVisible();
  await expect(page.getByText("/data/before-update/apex.db")).toBeVisible();
});

test("a failure says why and can be tried again", async ({ page }) => {
  const state = await serve(page, {
    newest: NEWEST,
    checkedAt: "2026-12-30T08:00:00.000Z",
    settings: { automatic: true, minute: 180, restartUrl: RESTART, restartTokenHint: null },
    server: {
      build: NEWEST.id, from: CURRENT.id, state: "failed", startedAt: "2026-12-30T08:00:00.000Z", finishedAt: "2026-12-30T08:01:00.000Z",
      error: "coolify.example.com answered 403 to the request for a restart.", copy: null,
    },
  });
  await page.goto("/settings/updates");
  await expect(page.getByRole("alert")).toContainText("The update to 0123456789ab failed: coolify.example.com answered 403");
  state.refuse = "An update is under way.";
  await button(page, "Update now").click();
  await page.getByRole("dialog").getByRole("button", { name: "Update now" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "An update is under way." })).toBeVisible();
});

test("the settings are saved, only what changed, and the token is never shown", async ({ page }) => {
  const state = await serve(page, { newest: NEWEST, checkedAt: "2026-12-30T08:00:00.000Z", coolifyResource: "abc123" });
  await page.goto("/settings/updates");
  await expect(button(page, "Update now")).toBeDisabled();
  await expect(page.getByText("say below how this server is restarted")).toBeVisible();
  await expect(page.getByText("/api/v1/services/abc123/restart?latest=true")).toBeVisible();
  await expect(page.getByLabel("Each day at")).toBeDisabled();

  await page.getByLabel("Update automatically").check();
  await page.getByLabel("Each day at").fill("05:00");
  await page.getByLabel("Restart address").fill(RESTART);
  await page.getByLabel("Token").fill("3|secret-token");
  state.refuse = "The address must start with https:// or http://.";
  await button(page, "Save changes").click();
  await expect(page.getByText("The address must start with").last()).toBeVisible();
  await expect(page.getByLabel("Restart address")).toHaveValue(RESTART);

  state.refuse = null;
  const minute = await page.evaluate(() => (5 * 60 + new Date().getTimezoneOffset() + 1440) % 1440);
  state.act = () => {
    state.updates = { ...state.updates, settings: { automatic: true, minute, restartUrl: RESTART, restartTokenHint: "oken" } };
  };
  await button(page, "Save changes").click();
  await expect(page.getByText("Changes saved").last()).toBeVisible();
  expect(state.sent.at(-1)!.body).toEqual({ automatic: true, minute, restartUrl: RESTART, restartToken: "3|secret-token" });
  await expect(page.getByLabel("Token")).toHaveValue("");
  await expect(page.getByText("One that ends with oken is stored.")).toBeVisible();
  await expect(page.getByLabel("Each day at")).toHaveValue("05:00");
  await expect(button(page, "Update now")).toBeEnabled();
});

test("each worker says how far it is", async ({ page }) => {
  const since = "2026-12-30T08:00:00.000Z";
  const old = { build: "sha-000000000001", updatable: true };
  const worker = (id: string, more: Partial<Updates["workers"][number]>) => ({ id, online: true, active: 0, version: old, update: null, ...more });
  const update = (state: string, message?: string) => ({ build: CURRENT.id, state, since, ...(message && { message }) }) as Updates["workers"][number]["update"];
  const state = await serve(page, {
    workers: [
      worker("done", { version: { build: CURRENT.id, updatable: true } }),
      worker("loading", { update: update("downloading") }),
      worker("busy", { active: 3, update: update("waiting") }),
      worker("broken", { update: update("failed", "no space left on device") }),
      worker("fixed", { version: { ...old, updatable: false, reason: "It can't update itself: APEX_IMAGE says which image it uses." } }),
      worker("ancient", { version: null }),
    ],
  });
  await page.goto("/settings/updates");
  for (const [id, text] of [
    ["done", "Same version as the server"],
    ["loading", "Downloading the new version"],
    ["busy", "Takes no new runs, waiting for 3 runs to end"],
    ["broken", "The update failed: no space left on device"],
    ["fixed", "APEX_IMAGE says which image it uses."],
    ["ancient", "Update it by hand once, then it can follow."],
  ]) {
    await expect(page.getByRole("listitem").filter({ has: page.getByRole("link", { name: id, exact: true }) })).toContainText(text);
  }
  state.act = () => {
    state.updates = { ...state.updates, workersFollow: true, workers: [worker("broken", { update: update("downloading") })] };
  };
  await button(page, "Try again").click();
  await expect(button(page, "Try again")).toHaveCount(0);
  expect(state.sent).toEqual([{ path: "/api/updates/start", body: { what: "workers" } }]);
});

test("a server nobody published says so, and the desktop app has no such page", async ({ page, context }) => {
  await serve(page, { current: null });
  await page.goto("/settings/updates");
  await expect(page.getByText("wasn't started from a published image")).toBeVisible();
  await expect(page.getByLabel("Restart address")).toHaveCount(0);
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
