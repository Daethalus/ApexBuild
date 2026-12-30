// Someone with many sessions: the sidebar reads what it shows, "View all" reads pages.
import type { Page } from "@playwright/test";

import { expect, ids, test } from "./app.ts";
import { fixtures, type Listed, sessionList } from "./mock/api.ts";

type Row = Listed & { title: string; updatedAt: string };
const recorded = (fixtures["/api/sessions"] as { sessions: Row[] }).sessions;
const acme = recorded.find(({ id }) => id === ids.chat)!;
const lab = recorded.find(({ id }) => id === ids.lab)!;

/** `count` newer sessions before the recorded ones; every third is the lab's. Returns the list, to change it. */
async function withMany(page: Page, count: number) {
  const list = {
    sessions: [
      ...Array.from({ length: count }, (_, i) => ({
        ...(i % 3 === 2 ? lab : acme),
        id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
        title: `Many ${i}`,
        updatedAt: new Date(Date.UTC(2027, 0, 1) - i * 60_000).toISOString(),
      })),
      ...recorded,
    ],
  };
  const reads: { query: string; rows: number }[] = [];
  await page.route(/\/api\/sessions(\?.*)?$/, (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    const { search, searchParams } = new URL(route.request().url());
    const json = sessionList(searchParams, list);
    reads.push({ query: search, rows: json.sessions.length });
    return route.fulfill({ json });
  });
  await page.route("**/api/sessions/bulk", (route) => {
    const { ids: gone } = route.request().postDataJSON() as { ids: string[] };
    list.sessions = list.sessions.filter(({ id }) => !gone.includes(id));
    return route.fulfill({ json: { count: gone.length } });
  });
  return { list, reads };
}

const visible = { visible: true };
const main = (page: Page) => page.getByRole("main").filter(visible);
const rows = (page: Page) => main(page).getByRole("listitem");
const sidebar = (page: Page) => page.getByRole("complementary").filter({ hasText: "ApexBuild" }).filter(visible);

test("the sidebar reads the pinned sessions, the last ones and the open one", async ({ page }) => {
  const { reads } = await withMany(page, 300);
  await page.goto(`/sessions/${ids.chat}`);
  await expect(main(page).getByText(/The retry logic is in place/)).toBeVisible();
  await expect(sidebar(page).getByRole("link", { name: /^Many/ })).toHaveCount(20);
  await expect(sidebar(page).getByRole("link", { name: /Compare queue/ })).toBeVisible();
  await expect(sidebar(page).getByRole("link", { name: /Retry failed/ })).toHaveCount(0);
  await expect.poll(() => reads.length).toBeGreaterThan(1);
  // 20, the pinned one and the open one.
  for (const { rows } of reads) expect(rows).toBeLessThanOrEqual(22);
});

test("an old session's page still follows the list: its pin and its subagents", async ({ page }) => {
  const { list } = await withMany(page, 300);
  list.sessions = list.sessions.map((s) => (s.id === ids.chat ? { ...s, waitingForSubagents: true } : s));
  await page.goto(`/sessions/${ids.chat}`);
  await expect(main(page).getByText("Waiting for subagents").first()).toBeVisible();
  await expect(main(page).getByRole("button", { name: "Pin session to top" })).toBeVisible();
  // Pinned and done meanwhile, in another tab.
  list.sessions = list.sessions.map((s) =>
    s.id === ids.chat ? { ...s, waitingForSubagents: false, pinnedAt: new Date().toISOString() } : s
  );
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect(main(page).getByRole("button", { name: "Unpin session" })).toBeVisible();
  await expect(main(page).getByText("Waiting for subagents")).toHaveCount(0);
});

test("archiving a recent session brings the next one up", async ({ page }) => {
  const { list } = await withMany(page, 300);
  await page.route(/\/api\/sessions\/00000000-/, (route) => {
    list.sessions = list.sessions.filter(({ title }) => title !== "Many 3");
    return route.fulfill({ status: 204 });
  });
  await page.goto("/");
  await expect(sidebar(page).getByRole("link", { name: "Many 20" })).toHaveCount(0);
  await sidebar(page).getByRole("link", { name: /^Many 3\b/ }).hover();
  await page.getByRole("button", { name: 'Options for session "Many 3"' }).click();
  await page.getByRole("menuitem", { name: "Archive" }).click();
  await expect(sidebar(page).getByRole("link", { name: "Many 20" })).toBeVisible();
  await expect(sidebar(page).getByRole("link", { name: /^Many 3\b/ })).toHaveCount(0);
});

test("all sessions come in pages, and what is ticked on several is archived together", async ({ page }) => {
  const { reads } = await withMany(page, 124);
  await page.goto("/sessions/all");
  await expect(rows(page)).toHaveCount(50);
  await expect(main(page).getByText("130 total")).toBeVisible();
  for (const { rows } of reads) expect(rows).toBeLessThanOrEqual(50);
  await main(page).getByLabel('Select "Many 2"', { exact: true }).check();

  await main(page).getByRole("button", { name: "Show more" }).click();
  await expect(rows(page)).toHaveCount(100);
  // The first page's tick is still there.
  await expect(main(page).getByText("1 selected of 130")).toBeVisible();
  await main(page).getByLabel('Select "Many 72"', { exact: true }).check();
  let sent = page.waitForRequest("**/api/sessions/bulk");
  await main(page).getByRole("button", { name: "Archive selected" }).click();
  expect((await sent).postDataJSON().ids).toHaveLength(2);
  await expect(main(page).getByText("2 sessions archived.")).toBeVisible();
  // The next ones take their places.
  await expect(rows(page)).toHaveCount(100);
  await expect(main(page).getByText("128 total")).toBeVisible();

  // "Select all" says that it is about the ones shown, and is.
  await main(page).getByLabel("Select all 100 shown").check();
  await expect(main(page).getByText("100 selected of 128")).toBeVisible();
  await main(page).getByRole("button", { name: "Delete selected" }).click();
  await expect(page.getByRole("dialog")).toContainText("100 sessions");
  sent = page.waitForRequest("**/api/sessions/bulk");
  await page.getByRole("button", { name: "Delete permanently" }).click();
  expect((await sent).postDataJSON().ids).toHaveLength(100);
  await expect(rows(page)).toHaveCount(28);
  await expect(main(page).getByRole("button", { name: "Show more" })).toHaveCount(0);
  await expect(main(page).getByLabel("Select all", { exact: true })).not.toBeChecked();
  await expect(main(page).getByText("28 total")).toBeVisible();
});

test("only the list scrolls, however many sessions are shown", async ({ page }) => {
  await withMany(page, 294);
  await page.goto("/sessions/all");
  const overflow = () =>
    page.evaluate(() => document.documentElement.scrollHeight - document.documentElement.clientHeight);
  for (let shown = 50; shown < 300; shown += 50) {
    await expect(rows(page)).toHaveCount(shown);
    expect(await overflow()).toBe(0);
    await main(page).getByRole("button", { name: "Show more" }).click();
  }
  await expect(rows(page)).toHaveCount(300);
  expect(await overflow()).toBe(0);
  // Past the end of the list the wheel has nothing else to scroll: the page's header stays.
  const scroller = main(page).locator(".overflow-y-auto");
  await scroller.evaluate((element) => (element.scrollTop = element.scrollHeight));
  await scroller.hover();
  await page.mouse.wheel(0, 5_000);
  await page.waitForTimeout(300);
  await expect(rows(page).last()).toBeInViewport();
  await expect(main(page).getByRole("heading", { name: "All sessions" })).toBeInViewport();
});

test("a workspace's sessions are found however old, and have pages of their own", async ({ page }) => {
  await withMany(page, 300);
  await page.goto("/sessions/all");
  await expect(rows(page)).toHaveCount(50);
  await main(page).getByRole("button", { name: "Show more" }).click();
  await expect(rows(page)).toHaveCount(100);
  await main(page).getByRole("button", { name: "All sessions" }).click();
  await page.getByRole("option", { name: /Research lab/ }).click();
  await expect(main(page).getByText("101 total")).toBeVisible();
  await expect(rows(page)).toHaveCount(50);
  await main(page).getByRole("button", { name: "Research lab" }).click();
  await page.getByRole("option", { name: /Director/ }).click();
  await expect(rows(page)).toHaveCount(1);
  await expect(rows(page)).toContainText("What is Acme working on?");
});

test("the pages read and the place in them stay while another page is looked at", async ({ page }) => {
  const { list } = await withMany(page, 300);
  await page.goto("/sessions/all");
  await main(page).getByRole("button", { name: "Show more" }).click();
  await expect(rows(page)).toHaveCount(100);
  const scroller = main(page).locator(".overflow-y-auto");
  await scroller.evaluate((element) => (element.scrollTop = 3_000));
  await sidebar(page).getByRole("link", { name: "Overview", exact: true }).click();
  await expect(page.getByText("Workspace activity")).toBeVisible();
  // Nothing new comes: what is there is what was kept.
  let release = () => {};
  const released = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/api/sessions?limit=*", async (route) => {
    await released;
    await route.fulfill({ json: sessionList(new URL(route.request().url()).searchParams, list) });
  });
  await page.goBack();
  await expect(rows(page)).toHaveCount(100);
  expect(await scroller.evaluate((element) => element.scrollTop)).toBe(3_000);
  release();
  await page.unrouteAll({ behavior: "wait" });
});

test("another filter never shows the last one's sessions, even when they come late", async ({ page }) => {
  const { list } = await withMany(page, 300);
  await page.goto("/sessions/all");
  await expect(rows(page)).toHaveCount(50);
  let release = () => {};
  const released = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/api/sessions?limit=100", async (route) => {
    await released;
    await route.fulfill({ json: sessionList(new URL(route.request().url()).searchParams, list) });
  });
  await main(page).getByRole("button", { name: "Show more" }).click();
  await main(page).getByRole("button", { name: "All sessions" }).click();
  await page.getByRole("option", { name: /Director/ }).click();
  await expect(rows(page)).toHaveCount(1);
  release();
  await page.waitForTimeout(300);
  await expect(rows(page)).toHaveCount(1);
});

test("an inbox item links to its session, however old it is", async ({ page }) => {
  const inbox = fixtures["/api/inbox"] as { items: object[] };
  await withMany(page, 300);
  await page.route("**/api/inbox", (route) =>
    route.fulfill({
      json: { ...inbox, unread: 1, items: [{ ...inbox.items[0], sessionId: ids.chat, sessionTitle: "Retry failed webhook deliveries" }] },
    })
  );
  await page.goto("/inbox");
  await page.getByText("Something needs attention in Acme").filter(visible).first().click();
  await expect(page.getByRole("link", { name: "Open session: Retry failed webhook deliveries" })).toHaveAttribute(
    "href",
    `/sessions/${ids.chat}`
  );
});
