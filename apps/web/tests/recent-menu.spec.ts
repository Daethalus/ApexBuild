// The menu beside the sidebar's "Recent": filters, groups and orders.
import type { Page } from "@playwright/test";

import { expect, ids, test } from "./app.ts";
import { fixtures, type Listed, sessionList } from "./mock/api.ts";

type Row = Listed & { title: string };
const recorded = (fixtures["/api/sessions"] as { sessions: Row[] }).sessions;
const [acme, lab, director] = [ids.chat, ids.lab, ids.director].map((id) => recorded.find((row) => row.id === id)!);

const HOUR = 60 * 60_000;
const NOW = new Date(2027, 0, 15, 12).getTime();

/** One that was changed so many hours ago, and started so many before now. */
const row = (n: number, title: string, of: Row, changed: number, started: number, more: Partial<Row> = {}): Row => ({
  ...of,
  pinnedAt: null,
  id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
  title,
  updatedAt: new Date(NOW - changed * HOUR).toISOString(),
  createdAt: new Date(NOW - started * HOUR).toISOString(),
  ...more,
});

const list = [
  // More of Acme than the sidebar lists.
  ...Array.from({ length: 25 }, (_, i) => row(i, `Many ${i}`, acme, 1 + i / 100, 2_000 - i)),
  row(30, "Broken build", acme, 26, 27, { lastRun: { status: "failed" } }),
  row(31, "At work", lab, 50, 60, { activeRun: { id: "run", status: "running" } }),
  row(32, "apples", lab, 24 * 5, 24 * 6),
  row(33, "Kept", acme, 24 * 6, 24 * 6, { pinnedAt: new Date(NOW).toISOString() }),
  row(34, "Zebra", director, 24 * 20, 24 * 21),
  row(35, "Long ago", director, 24 * 90, 24 * 91, { lastRun: null }),
];

const visible = { visible: true };
const sidebar = (page: Page) => page.getByRole("complementary").filter({ hasText: "ApexBuild" }).filter(visible);
const link = (page: Page, name: string | RegExp) => sidebar(page).getByRole("link", { name });
const button = (page: Page) => sidebar(page).getByRole("button", { name: /^Filter and sort sessions/ });
/** The sessions of the sidebar's lists, in order. */
const titles = (page: Page) =>
  sidebar(page)
    .getByRole("listitem")
    .locator("a[title] > span.truncate")
    .allTextContents();
const expectTitles = (page: Page, expected: string[]) => expect.poll(() => titles(page)).toEqual(expected);

async function choose(page: Page, line: string, option: string) {
  await button(page).click();
  await page.getByRole("menuitem", { name: new RegExp(`^${line}`) }).click();
  await page.getByRole("menuitemradio", { name: option, exact: true }).click();
  await expect(page.getByRole("menuitem", { name: new RegExp(`^${line}`) })).toContainText(option);
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);
}

test.beforeEach(async ({ page }) => {
  await page.clock.setFixedTime(NOW);
  await page.route(/\/api\/sessions\?/, (route) => {
    const params = new URL(route.request().url()).searchParams;
    // The mock's filter by days has the clock of this process.
    const now = Date.now;
    Date.now = () => NOW;
    const json = sessionList(params, { sessions: list });
    Date.now = now;
    return route.fulfill({ json });
  });
});

test("one workspace, or the director: older sessions take the places of the others", async ({ page }) => {
  await page.goto("/");
  await expect(link(page, /^Many/)).toHaveCount(20);
  await expect(link(page, "Zebra")).toHaveCount(0);

  await choose(page, "Workspace", "Director");
  // The pinned one stays.
  await expectTitles(page, ["Kept", "Zebra", "Long ago"]);
  await expect(button(page)).toHaveAccessibleName("Filter and sort sessions (filtered)");

  await choose(page, "Workspace", "Research lab");
  await expectTitles(page, ["Kept", "At work", "apples"]);

  // It is remembered, and read right away.
  const read = page.waitForRequest(/\/api\/sessions\?recent=/);
  await page.reload();
  expect(new URL((await read).url()).searchParams.get("workspace")).toBe(lab.workspace!.id);
  await expectTitles(page, ["Kept", "At work", "apples"]);

  await button(page).click();
  await page.getByRole("menuitem", { name: "Reset" }).click();
  await expect(link(page, /^Many/)).toHaveCount(20);
  await expect(button(page)).toHaveAccessibleName("Filter and sort sessions");
});

test("the open session is listed only where it belongs", async ({ page }) => {
  await page.goto("/");
  await choose(page, "Workspace", "Director");
  await expectTitles(page, ["Kept", "Zebra", "Long ago"]);
  list.push({ ...acme, pinnedAt: null });
  try {
    const read = page.waitForResponse(/\/api\/sessions\?recent=.*open=/);
    await page.goto(`/sessions/${ids.chat}`);
    expect(((await (await read).json()) as { sessions: Row[] }).sessions.map(({ id }) => id)).toContain(ids.chat);
    await expect(page.getByText(/The retry logic is in place/)).toBeVisible();
    await expectTitles(page, ["Kept", "Zebra", "Long ago"]);
  } finally {
    list.pop();
  }
});

test("by status and by last activity, and what says that nothing matches", async ({ page }) => {
  await page.goto("/");
  await choose(page, "Status", "In progress");
  await expectTitles(page, ["Kept", "At work"]);
  await choose(page, "Last activity", "Last 24 hours");
  await expectTitles(page, ["Kept"]);
  await expect(sidebar(page).getByText("No sessions match the filters.")).toBeVisible();
  await choose(page, "Status", "Failed");
  await choose(page, "Last activity", "Last 3 days");
  await expectTitles(page, ["Kept", "Broken build"]);
  await choose(page, "Status", "Cancelled");
  await sidebar(page).getByRole("button", { name: "Clear filters" }).click();
  await expect(link(page, /^Many/)).toHaveCount(20);
});

test("nothing is said to match before the server has answered", async ({ page }) => {
  await page.goto("/");
  await expect(link(page, /^Many/)).toHaveCount(20);
  let release = () => {};
  const released = new Promise<void>((resolve) => (release = resolve));
  await page.route(/\/api\/sessions\?.*workspace=director/, async (route) => {
    await released;
    await route.fallback();
  });
  await choose(page, "Workspace", "Director");
  await expect(sidebar(page).getByText("Loading sessions…")).toBeVisible();
  await expect(sidebar(page).getByText("No sessions match the filters.")).toHaveCount(0);
  release();
  await expectTitles(page, ["Kept", "Zebra", "Long ago"]);
});

test("someone whose filters leave nothing, and who has nothing pinned, can still change them", async ({ page }) => {
  await page.route(/\/api\/sessions\?.*status=/, (route) => route.fulfill({ json: { sessions: [] } }));
  await page.goto("/");
  await choose(page, "Status", "Failed");
  await expectTitles(page, []);
  await expect(sidebar(page).getByText("No sessions yet.")).toHaveCount(0);
  await choose(page, "Status", "All");
  await expect(link(page, /^Many/)).toHaveCount(20);
});

test("groups by workspace, date and status", async ({ page }) => {
  const groups = async () => {
    const lists = sidebar(page).getByRole("list").and(page.locator("[aria-label]"));
    return lists.evaluateAll((all) => all.map((one) => [one.getAttribute("aria-label"), one.children.length]));
  };
  await page.goto("/");
  await choose(page, "Last activity", "Last 30 days");
  await choose(page, "Status", "Finished");
  await choose(page, "Sort by", "Date started");
  await choose(page, "Group by", "Workspace");
  // The 20 started last: apples, Zebra and Many 24 to Many 7.
  await expect.poll(groups).toEqual([["Director", 1], ["Acme", 18], ["Research lab", 1]]);

  await button(page).click();
  await page.getByRole("menuitem", { name: "Reset" }).click();
  await choose(page, "Workspace", "Research lab");
  await choose(page, "Group by", "Date");
  await expect.poll(groups).toEqual([["Last 7 days", 2]]);
  await choose(page, "Workspace", "Director");
  await expect.poll(groups).toEqual([["Last 30 days", 1], ["Older", 1]]);
  await choose(page, "Workspace", "All");
  await expect.poll(groups).toEqual([["Today", 20]]);
  await choose(page, "Workspace", "Director");
  await choose(page, "Group by", "Status");
  await expect.poll(groups).toEqual([["Finished", 1], ["Not started", 1]]);
});

test("sorted by when they were started, or by title", async ({ page }) => {
  await page.goto("/");
  await choose(page, "Sort by", "Date started");
  await expect.poll(async () => (await titles(page)).slice(0, 6)).toEqual([
    "Kept",
    "Broken build",
    "At work",
    "apples",
    "Zebra",
    "Many 24",
  ]);
  // The last 20 still, in another order.
  await choose(page, "Sort by", "Title");
  await expectTitles(page, ["Kept", ...Array.from({ length: 20 }, (_, i) => `Many ${i}`)]);
  await choose(page, "Workspace", "Research lab");
  await expectTitles(page, ["Kept", "apples", "At work"]);
});

test("a workspace the user lost is no filter any more", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("apex.sidebar.recent.workspace", "11111111-1111-4111-8111-111111111111"));
  await page.goto("/");
  await expect(link(page, /^Many/)).toHaveCount(20);
  await expect(button(page)).toHaveAccessibleName("Filter and sort sessions");
});
