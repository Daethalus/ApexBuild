import type { Page } from "@playwright/test";

import { expect, ids, openWorkspace, pathOf, setCookies, test } from "./app.ts";
import { fixtures } from "./mock/api.ts";

const sidebar = (page: Page) =>
  page.getByRole("complementary").filter({ hasText: "ApexBuild" }).filter({ visible: true });
const link = (page: Page, name: string | RegExp) => sidebar(page).getByRole("link", { name });
const current = (page: Page) => sidebar(page).locator('[aria-current="page"]');

const chat = /Retry/;
const archive = async (page: Page, title: RegExp) => {
  await link(page, title).hover();
  await sidebar(page).getByRole("button", { name: title }).click();
  await page.getByRole("menuitem", { name: "Archive" }).click();
};

test("the session list is on every page of the account, and the page shown is marked", async ({ page }) => {
  const pages: [string, string][] = [
    ["/", "Overview"],
    ["/inbox", "Inbox"],
    ["/tasks", "Tasks"],
    [`/tasks/${ids.task}`, "Tasks"],
    ["/knowledge", "Knowledge"],
    ["/sessions", "New session"],
    ["/sessions/all", "View all"],
  ];
  for (const [path, marked] of pages) {
    await page.goto(path);
    await expect(link(page, chat)).toBeVisible();
    await expect(link(page, "New session")).toBeVisible();
    await expect(link(page, "View all")).toBeVisible();
    // The workspaces are in the menu at the top only.
    await expect(link(page, /Research lab$/)).toHaveCount(0);
    await expect(sidebar(page).getByRole("navigation").getByRole("link")).toHaveText([
      "Overview",
      /^Inbox/,
      "Tasks",
      "Knowledge",
    ]);
    await expect(current(page)).toHaveText([new RegExp(`^${marked}`)]);
  }

  await link(page, "Tasks").click();
  await link(page, chat).click();
  await expect(page.getByText(/The retry logic is in place/)).toBeVisible();
  expect(pathOf(page)).toBe(`/sessions/${ids.chat}`);
  await expect(current(page)).toHaveCount(1);
  await expect(current(page)).toContainText(chat);
});

const own = (page: Page) => page.getByRole("navigation", { name: "Main" }).filter({ visible: true });
const settings = ["General", "Repositories", "Connectors", "Environment variables", "Image", "Members"];

const work = ["Tasks", "Workflows", "Agents", "Knowledge"];
const home = /^Account home/;

test("a workspace's settings are pages of its sidebar, in one list with the others", async ({ page }) => {
  await page.goto("/acme/tasks");
  await expect(own(page).getByRole("link")).toHaveText(["General", ...work, ...settings.slice(1), home]);
  for (const name of settings) {
    await own(page).getByRole("link", { name }).click();
    await expect.poll(() => pathOf(page)).toBe(`/acme/${name.toLowerCase().replace(" ", "-")}`);
    await expect(page.getByRole("heading", { level: 1, name, exact: true })).toBeVisible();
    await expect(page.getByRole("complementary").filter({ visible: true }).locator('[aria-current="page"]')).toHaveText([name]);
    // No second list, here or beside the page.
    await expect(page.getByRole("navigation").filter({ visible: true })).toHaveCount(1);
  }
  for (const menu of [/switch workspace/, /account menu/]) {
    await page.getByRole("button", { name: menu }).click();
    await expect(page.getByRole("menuitem").first()).toBeVisible();
    await expect(page.getByRole("menuitem", { name: "Workspace settings" })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toHaveCount(0);
  }
});

test("a member's sidebar has only the settings they may open", async ({ page, context }) => {
  await setCookies(context, { mock: "member" });
  // The mock's list of workspaces is the admin's.
  const { workspaces } = fixtures["/api/workspaces"] as { workspaces: object[] };
  await page.route("**/api/workspaces", (route) =>
    route.fulfill({ json: { workspaces: workspaces.map((workspace) => ({ ...workspace, role: "member" })) } })
  );
  await page.goto("/acme/tasks");
  await expect(own(page).getByRole("link")).toHaveText([...work, "Repositories", "Environment variables", "Image", home]);
});

test("the desktop app's sidebar has no members", async ({ page, context }) => {
  await setCookies(context, { "mock-mode": "local" });
  await page.goto("/acme/tasks");
  await expect(own(page).getByRole("link")).toHaveText(["General", ...work, ...settings.slice(1, -1), home]);
});

test("a workspace's links scroll in a low window", async ({ page }) => {
  await page.setViewportSize({ width: 1000, height: 380 });
  await page.goto("/acme/tasks");
  const last = own(page).getByRole("link", { name: home });
  await last.scrollIntoViewIfNeeded();
  await expect(last).toBeInViewport({ ratio: 1 });
  await expect(page.getByRole("button", { name: /account menu/ })).toBeInViewport({ ratio: 1 });
});

test("archiving leaves the session's own page only, and is said until the next page", async ({ page }) => {
  const said = sidebar(page).getByText("Session archived.");
  await page.goto(`/tasks/${ids.task}`);
  await archive(page, /Compare queue/);
  await expect(said).toBeVisible();
  expect(pathOf(page)).toBe(`/tasks/${ids.task}`);
  await link(page, "Overview").click();
  await expect(said).toHaveCount(0);

  await link(page, chat).click();
  await expect.poll(() => pathOf(page)).toBe(`/sessions/${ids.chat}`);
  await archive(page, chat);
  await expect.poll(() => pathOf(page)).toBe("/sessions");
  await expect(said).toBeVisible();
  await link(page, "Tasks").click();
  await expect(said).toHaveCount(0);

  // Moved on before the answer: the page the user is on stays.
  let release = () => {};
  const released = new Promise<void>((resolve) => (release = resolve));
  await page.route(`**/api/sessions/${ids.subagents}`, async (route) => {
    if (route.request().method() !== "GET") await released;
    await route.fallback();
  });
  await link(page, /Audit/).click();
  await expect.poll(() => pathOf(page)).toBe(`/sessions/${ids.subagents}`);
  await archive(page, /Audit/);
  await link(page, "Tasks").click();
  await expect.poll(() => pathOf(page)).toBe("/tasks");
  await expect(current(page)).toHaveText("Tasks");
  release();
  await expect(said).toBeVisible();
  expect(pathOf(page)).toBe("/tasks");
});

test("the list is read again on another page, every 30 seconds, and not while the window is hidden", async ({ page }) => {
  await page.clock.install();
  let reads = 0;
  page.on("request", (request) => void (new URL(request.url()).pathname === "/api/sessions" && reads++));
  await page.goto("/knowledge");
  await expect(link(page, chat)).toBeVisible();
  let before = reads;
  await link(page, "Tasks").click();
  await expect.poll(() => reads).toBe(before + 1);
  await page.clock.runFor(30_100);
  await expect.poll(() => reads).toBe(before + 2);

  const setHidden = (hidden: boolean) =>
    page.evaluate((value) => {
      Object.defineProperty(document, "hidden", { configurable: true, value });
      document.dispatchEvent(new Event("visibilitychange"));
    }, hidden);
  await setHidden(true);
  before = reads;
  await page.clock.runFor(90_000);
  expect(reads).toBe(before);
  await setHidden(false);
  await expect.poll(() => reads).toBe(before + 1);
});

/** 30 more sessions than the fixtures have. */
async function longList(page: Page) {
  const { sessions } = fixtures["/api/sessions"] as { sessions: { id: string }[] };
  const more = Array.from({ length: 30 }, (_, i) => ({ ...sessions[1], id: `more-${i}`, title: `More ${i}` }));
  await page.route("**/api/sessions?*", (route) => route.fulfill({ json: { sessions: [...more, ...sessions] } }));
}

test("New session stays in sight while the sessions scroll", async ({ page }) => {
  await longList(page);
  await page.setViewportSize({ width: 1440, height: 700 });
  await page.goto("/");
  await expect(link(page, "More 0")).toBeVisible();
  const button = link(page, "New session");
  const place = await button.boundingBox();
  await link(page, "View all").scrollIntoViewIfNeeded();
  await expect(link(page, "View all")).toBeInViewport({ ratio: 1 });
  await expect(link(page, "More 0")).not.toBeInViewport();
  await expect(button).toBeInViewport({ ratio: 1 });
  expect(await button.boundingBox()).toEqual(place);
  await button.click();
  await expect.poll(() => pathOf(page)).toBe("/sessions");

  // A phone on its side has no room for both: there it scrolls with them, and every session can be reached.
  await page.setViewportSize({ width: 1000, height: 360 });
  await link(page, "View all").scrollIntoViewIfNeeded();
  await expect(link(page, "View all")).toBeInViewport({ ratio: 1 });
  await button.scrollIntoViewIfNeeded();
  await expect(button).toBeInViewport({ ratio: 1 });
});

test("a long list keeps its place while the user moves around", async ({ page }) => {
  await longList(page);
  await page.setViewportSize({ width: 1440, height: 600 });
  await page.goto("/");
  await expect(link(page, "More 0")).toBeVisible();
  const scroller = sidebar(page).locator(".overflow-y-auto");
  await scroller.evaluate((element) => (element.scrollTop = 250));
  await link(page, "Tasks").click();
  await expect.poll(() => pathOf(page)).toBe("/tasks");
  expect(await scroller.evaluate((element) => element.scrollTop)).toBe(250);
  // Into a workspace, which has a sidebar of its own, and back.
  await openWorkspace(page, "Acme");
  await page.getByRole("link", { name: "Account home" }).click();
  await expect(link(page, "Overview")).toBeVisible();
  expect(await scroller.evaluate((element) => element.scrollTop)).toBeGreaterThan(200);
});
