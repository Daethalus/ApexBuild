import type { Page } from "@playwright/test";

import { expect, ids, placeButton, test } from "./app.ts";
import { fixtures } from "./mock/api.ts";

type Workspace = { id: string; name: string; slug: string };
const all = (fixtures["/api/workspaces"] as { workspaces: Workspace[] }).workspaces;
const [acme, lab] = ["acme", "research-lab"].map((slug) => all.find((workspace) => workspace.slug === slug)!);

/** The server's workspaces, as the test changes them. Nobody has a task. */
async function serve(page: Page, workspaces: Workspace[]) {
  const server = { workspaces, reads: 0 };
  await page.route("**/api/workspaces", (route) => {
    server.reads++;
    return route.fulfill({ json: { workspaces: server.workspaces } });
  });
  await page.route("**/api/inbox", (route) =>
    route.fulfill({
      json: { items: [], unread: 0, counts: Object.fromEntries(server.workspaces.map(({ id }) => [id, 0])) },
    })
  );
  await page.route("**/api/tasks", (route) => route.fulfill({ json: { tasks: [], labels: [], sessions: {} } }));
  return server;
}

/** Its row in the menu at the top of the sidebar, which must be open. */
const row = (page: Page, name: string) => page.getByRole("menuitem", { name });
const named = (page: Page, name: string) => page.getByRole("link", { name, exact: true }).filter({ visible: true });
/** The user comes back to the window: the app then reads the inboxes, as it does every half a minute. */
async function comeBack(page: Page) {
  const answer = page.waitForResponse("**/api/inbox");
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await (await answer).finished();
}

test("a workspace lost or added elsewhere shows with the next read of the inboxes", async ({ page }) => {
  const server = await serve(page, all);
  await page.goto("/tasks");
  await expect(page.getByRole("heading", { name: "Nothing assigned to you" })).toBeVisible();
  await expect(named(page, "Acme")).toHaveCount(1);
  await page.waitForLoadState("networkidle");
  const { reads } = server;
  await placeButton(page).click();
  await expect(row(page, "Acme")).toBeVisible();
  await comeBack(page);
  await page.waitForTimeout(200);
  expect(server.reads).toBe(reads);

  server.workspaces = [lab];
  await comeBack(page);
  await expect(named(page, "Acme")).toHaveCount(0);
  await expect(row(page, "Acme")).toHaveCount(0);
  await expect(named(page, "Research lab")).toHaveCount(1);
  server.workspaces = [acme, lab];
  await comeBack(page);
  await expect(named(page, "Acme")).toHaveCount(1);
  expect(server.reads).toBe(reads + 2);
});

test.describe("a request that says 404", () => {
  test.use({ allowed: [/404/] });

  test("takes the lost workspace out of the menu and the select", async ({ page }) => {
    const server = await serve(page, all);
    await page.goto("/sessions");
    await placeButton(page).click();
    await expect(row(page, "Acme")).toBeVisible();
    await page.keyboard.press("Escape");
    await page.waitForLoadState("networkidle");
    server.workspaces = [lab];
    // Reading its agents, when the form for it is shown again.
    await page.route("**/api/workspaces/acme/**", (route) =>
      route.fulfill({ status: 404, json: { error: "Workspace not found" } })
    );
    await page.getByRole("link", { name: "Knowledge", exact: true }).click();
    await page.getByRole("link", { name: "New session", exact: true }).click();
    await expect(page.getByRole("button", { name: "Select a workspace" })).toBeVisible();
    await placeButton(page).click();
    await expect(row(page, "Research lab")).toBeVisible();
    await expect(row(page, "Acme")).toHaveCount(0);
  });

  test("for a session or a task does it too", async ({ page }) => {
    const server = await serve(page, all);
    for (const [path, text] of [
      [`/sessions/${ids.chat}`, "Session not found"],
      [`/tasks/${ids.task}`, "Task not found"],
    ]) {
      server.workspaces = all;
      // The list the app starts with still has it.
      let release = () => {};
      const lost = new Promise<void>((resolve) => (release = resolve));
      await page.route(`**/api${path}`, async (route) => {
        await lost;
        await route.fulfill({ status: 404, json: { error: text } });
      });
      await page.goto(path);
      await placeButton(page).click();
      await expect(row(page, "Acme")).toBeVisible();
      server.workspaces = [lab];
      release();
      await expect(page.getByText(text)).toBeVisible();
      await expect(row(page, "Acme")).toHaveCount(0);
    }
  });
});
