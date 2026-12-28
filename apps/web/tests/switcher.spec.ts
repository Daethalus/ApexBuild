import type { Page } from "@playwright/test";

import { expect, openWorkspace, pathOf, placeButton, setCookies, test } from "./app.ts";
import { fixtures } from "./mock/api.ts";

type Workspace = { id: string; name: string; slug: string };
const { workspaces: all } = fixtures["/api/workspaces"] as { workspaces: Workspace[] };
const inbox = fixtures["/api/inbox"] as { counts: object };
const lab = all.find(({ slug }) => slug === "research-lab")!;

const serve = (page: Page, workspaces: Workspace[], counts: Record<string, number> = {}) =>
  Promise.all([
    page.route("**/api/workspaces", (route) => route.fulfill({ json: { workspaces } })),
    page.route("**/api/inbox", (route) =>
      route.fulfill({
        json: {
          items: [],
          unread: 0,
          counts: { ...Object.fromEntries(workspaces.map(({ id }) => [id, 0])), ...counts },
        },
      })
    ),
  ]);
const item = (page: Page, name: string | RegExp) => page.getByRole("menuitem", { name });
const mark = (page: Page) => page.getByRole("menuitem").filter({ has: page.getByLabel(/^(Current workspace|You are here)$/) });

test("the menu at the top leads from the account to a workspace and back", async ({ page }) => {
  for (const path of ["/", "/sessions", "/tasks", "/knowledge"]) {
    await page.goto(path);
    await expect(placeButton(page)).toContainText("ApexBuild");
  }
  await placeButton(page).click();
  await expect(mark(page)).toHaveText(["Account home"]);
  await expect(page.getByRole("group", { name: "Acme Inc" }).getByRole("menuitem")).toHaveText([/Acme/]);
  await expect(page.getByRole("group", { name: "Ada Lovelace" }).getByRole("menuitem")).toHaveText([/Research lab/]);
  await expect(item(page, "Workspace settings")).toHaveCount(0);
  await item(page, /^Acme/).click();
  await expect.poll(() => pathOf(page)).toBe("/acme/tasks");

  // Picking the one the user is in leaves them on its page.
  await page.getByRole("link", { name: "Agents", exact: true }).click();
  await expect.poll(() => pathOf(page)).toBe("/acme/agents");
  await placeButton(page).click();
  await expect(mark(page)).toHaveAccessibleName(/^Acme/);
  await expect(item(page, "Workspace settings")).toBeVisible();
  await item(page, /^Acme/).click();
  await expect(page.getByRole("menu")).toHaveCount(0);
  expect(pathOf(page)).toBe("/acme/agents");

  await placeButton(page).click();
  await item(page, "Account home").click();
  await expect.poll(() => pathOf(page)).toBe("/");
  // Again, while on it: nothing is added to go back through.
  const entries = await page.evaluate(() => history.length);
  await placeButton(page).click();
  await item(page, "Account home").click();
  await expect(page.getByRole("menu")).toHaveCount(0);
  expect(pathOf(page)).toBe("/");
  expect(await page.evaluate(() => history.length)).toBe(entries);
});

test("it works with the keyboard", async ({ page }) => {
  await page.goto("/");
  await placeButton(page).focus();
  await page.keyboard.press("Enter");
  await expect(item(page, /^Acme/)).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(item(page, "Research lab")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(placeButton(page)).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(item(page, /^Acme/)).toBeFocused();
  await page.keyboard.press("r");
  await expect(item(page, "Research lab")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect.poll(() => pathOf(page)).toBe("/research-lab/tasks");
});

test("it counts what is unread, of each workspace and on Account home of all", async ({ page }) => {
  await serve(page, all, { ...inbox.counts, [lab.id]: 2 });
  await page.goto("/");
  await expect(placeButton(page)).toHaveAccessibleName("ApexBuild, 7 unread, switch workspace");
  await expect(placeButton(page)).toContainText("7");
  await placeButton(page).click();
  await expect(item(page, /^Acme/)).toHaveAccessibleName("Acme 5 unread");
  await expect(item(page, /^Research lab/)).toHaveAccessibleName("Research lab 2 unread");
  await item(page, /^Research lab/).click();

  await expect(placeButton(page)).toHaveAccessibleName("Research lab, switch workspace");
  await expect(page.getByRole("link", { name: "Inbox 2 unread" })).toBeVisible();
  await placeButton(page).click();
  await expect(item(page, /^Acme/)).toHaveAccessibleName("Acme 5 unread");
  await expect(item(page, /^Research lab/)).toHaveAccessibleName("Research lab 2 unread Current workspace");
});

test("nothing is said of nothing unread", async ({ page }) => {
  await serve(page, all);
  const read = page.waitForResponse("**/api/inbox");
  await page.goto("/");
  await (await read).finished();
  await expect(placeButton(page)).toHaveAccessibleName("ApexBuild, switch workspace");
  await placeButton(page).click();
  await expect(item(page, "Acme")).toHaveAccessibleName("Acme");
  await expect(page.getByRole("complementary").getByText("unread")).toHaveCount(0);
});

test.describe("workspaces that don't load", () => {
  test.use({ allowed: [/500/] });

  test("can be asked for again", async ({ page }) => {
    let answer: "fail" | "hold" | "work" = "fail";
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    await page.route("**/api/workspaces", async (route) => {
      if (answer === "fail") return route.fulfill({ status: 500, json: { error: "The server is resting" } });
      if (answer === "hold") await held;
      return route.fulfill({ json: { workspaces: all } });
    });
    await page.goto("/");
    await placeButton(page).click();
    await expect(page.getByRole("menu")).toContainText("The server is resting");
    await expect(item(page, "Create workspace")).toBeDisabled();
    answer = "work";
    // The menu stays, and has them as soon as they are there.
    await item(page, "Retry loading workspaces").click();
    await expect(item(page, "Research lab")).toBeVisible();
    await expect(item(page, "Retry loading workspaces")).toHaveCount(0);

    // The app's first read fails, and the one after it takes its time.
    answer = "fail";
    await page.route("**/api/workspaces", (route) => {
      answer = "hold";
      return route.fulfill({ status: 500, json: { error: "The server is resting" } });
    }, { times: 1 });
    await page.goto("/knowledge");
    await placeButton(page).click();
    await expect(item(page, "Loading workspaces…")).toBeVisible();
    release();
    await expect(item(page, "Research lab")).toBeVisible();
    await expect(item(page, "Loading workspaces…")).toHaveCount(0);
  });
});

for (const mode of ["server", "local"]) {
  test(`none and one, in ${mode} mode`, async ({ page, context }) => {
    await setCookies(context, { "mock-mode": mode });
    await serve(page, []);
    await page.goto("/");
    await placeButton(page).click();
    await expect(item(page, "No workspace yet")).toBeDisabled();
    await expect(page.getByRole("menu").getByRole("group")).toHaveCount(0);
    await item(page, "Create workspace").click();
    await expect(page.getByLabel("Workspace name")).toBeVisible();

    await serve(page, [lab]);
    await page.goto("/");
    await placeButton(page).click();
    await expect(page.getByRole("group", { name: mode === "local" ? "Workspaces" : "Ada Lovelace" })).toContainText("Research lab");
    await expect(item(page, "No workspace yet")).toHaveCount(0);
  });
}

test.describe("on a phone", () => {
  test.use({ viewport: { width: 390, height: 700 } });

  test("many workspaces scroll, and a choice closes the drawer", async ({ page }) => {
    const many = Array.from({ length: 30 }, (_, i) => ({
      ...all[0],
      id: `many-${i}`,
      slug: i ? `many-${i}` : "acme",
      name: `Workspace ${i} with the very long name of a platform team`,
    }));
    await serve(page, many, { "many-29": 1234 });
    await page.goto("/sessions");
    const drawer = page.getByRole("complementary").filter({ has: placeButton(page) });
    const open = async () => {
      await page.getByRole("button", { name: "Open sidebar" }).filter({ visible: true }).click();
      await expect(drawer).toBeInViewport({ ratio: 1 });
    };
    await open();
    await placeButton(page).click();
    const menu = page.getByRole("menu");
    await expect(menu).toBeInViewport({ ratio: 1 });
    await item(page, /^Workspace 29/).scrollIntoViewIfNeeded();
    await expect(item(page, /^Workspace 29/)).toBeInViewport({ ratio: 1 });
    await expect(item(page, /^Workspace 29/).getByText("1234")).toBeInViewport({ ratio: 1 });
    expect(await menu.evaluate((element) => element.scrollWidth - element.clientWidth)).toBe(0);
    await item(page, "Create workspace").scrollIntoViewIfNeeded();
    await expect(item(page, "Create workspace")).toBeInViewport({ ratio: 1 });
    await item(page, /^Workspace 0/).click();
    await expect.poll(() => pathOf(page)).toBe("/acme/tasks");
    await expect(drawer).not.toBeInViewport();

    // Where the user is already.
    await open();
    await openWorkspace(page, "Workspace 0");
    await expect(drawer).not.toBeInViewport();
    expect(pathOf(page)).toBe("/acme/tasks");
    for (const to of ["/", "/"]) {
      await open();
      await placeButton(page).click();
      await item(page, "Account home").click();
      await expect.poll(() => pathOf(page)).toBe(to);
      await expect(drawer).not.toBeInViewport();
    }
  });
});
