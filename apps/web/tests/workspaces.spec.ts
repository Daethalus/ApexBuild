import type { Page } from "@playwright/test";

import { expect, ids, pathOf, placeButton, setCookies, test } from "./app.ts";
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
/** The user comes back to the window: the app then reads the inbox, as it does every half a minute. */
async function comeBack(page: Page) {
  const answer = page.waitForResponse("**/api/inbox");
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await (await answer).finished();
}

test("a workspace lost or added elsewhere shows with the next read of the inbox", async ({ page }) => {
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

test.describe("deleting a workspace", () => {
  const open = (page: Page) => page.getByRole("button", { name: "Delete workspace" });
  const dialog = (page: Page) => page.getByRole("dialog");
  const confirm = (page: Page) => dialog(page).getByRole("button", { name: "Delete workspace" });
  const name = (page: Page) => dialog(page).getByLabel("Type Acme to confirm");

  test("asks for its name, then leaves for Account home without it", async ({ page }) => {
    const server = await serve(page, all);
    const deleted: string[] = [];
    await page.route("**/api/workspaces/*", (route) => {
      expect(route.request().method()).toBe("DELETE");
      deleted.push(new URL(route.request().url()).pathname);
      server.workspaces = [lab];
      return route.fulfill({ status: 204 });
    });
    await page.goto("/acme/general");
    await open(page).click();
    await expect(confirm(page)).toBeDisabled();
    await name(page).fill("acme");
    await expect(confirm(page)).toBeDisabled();
    await name(page).press("Enter");
    await dialog(page).getByRole("button", { name: "Cancel" }).click();
    expect(deleted).toEqual([]);

    // What was typed is gone with the dialog.
    await expect(dialog(page)).toHaveCount(0);
    await open(page).click();
    await expect(name(page)).toHaveValue("");
    await name(page).fill("Acme");
    await confirm(page).click();
    await expect.poll(() => pathOf(page)).toBe("/");
    expect(deleted).toEqual(["/api/workspaces/acme"]);
    await expect(dialog(page)).toHaveCount(0);
    await placeButton(page).click();
    await expect(row(page, "Research lab")).toBeVisible();
    await expect(row(page, "Acme")).toHaveCount(0);
  });

  test.describe("that fails", () => {
    test.use({ allowed: [/500/] });

    test("says why and changes nothing", async ({ page }) => {
      await serve(page, all);
      await page.route("**/api/workspaces/acme", (route) =>
        route.fulfill({ status: 500, json: { error: "The disk is full." } })
      );
      await page.goto("/acme/general");
      await open(page).click();
      await name(page).fill("Acme");
      await name(page).press("Enter");
      await expect(dialog(page).getByRole("alert")).toHaveText("The disk is full.");
      await expect(confirm(page)).toBeEnabled();
      expect(pathOf(page)).toBe("/acme/general");
    });
  });

  test("is only for its admins", async ({ page, context }) => {
    await setCookies(context, { mock: "member" });
    await serve(page, all.map((workspace) => ({ ...workspace, role: "member" })));
    await page.goto("/acme/general");
    await expect(placeButton(page)).toBeVisible();
    await expect(open(page)).toHaveCount(0);
  });

  test("elsewhere is said on its settings page", async ({ page }) => {
    const server = await serve(page, all);
    await page.goto("/acme/general");
    await expect(open(page)).toBeVisible();
    server.workspaces = [lab];
    await comeBack(page);
    await expect(page.getByText("This workspace was deleted, or you can no longer open it.")).toBeVisible();
  });
});

test.describe("the workers a workspace runs on", () => {
  const save = (page: Page) => page.getByRole("button", { name: "Save changes" });
  const choice = (page: Page) => page.getByRole("combobox", { name: "Runs on" });
  const box = (page: Page, name: string) => page.getByRole("checkbox", { name, exact: true });

  /** The server with Acme's choice, which a save changes. */
  async function serveChoice(page: Page, workers: string[] | null) {
    const server = await serve(page, [{ ...acme, workers } as Workspace, lab]);
    const sent: unknown[] = [];
    await page.route("**/api/workspaces/acme", (route) => {
      const patch = route.request().postDataJSON();
      sent.push(patch);
      if (patch.workers?.length === 0) return route.fulfill({ status: 400, json: { error: "Choose at least one worker." } });
      const workspace = { ...server.workspaces[0], ...patch };
      server.workspaces = [workspace, lab];
      return route.fulfill({ json: { workspace } });
    });
    return sent;
  }

  test.describe("when none is chosen", () => {
    test.use({ allowed: [/400/] });

    test("are any, until an admin chooses some", async ({ page }) => {
      const sent = await serveChoice(page, null);
      await page.goto("/acme/general");
      await expect(choice(page)).toContainText("Any worker");
      await expect(box(page, "build-box")).toHaveCount(0);
      await choice(page).click();
      await page.getByRole("option", { name: "Only the ones I choose" }).click();
      await save(page).click();
      await expect(page.getByText("Choose at least one worker.").last()).toBeVisible();
      await box(page, "build-box").check();
      await save(page).click();
      await expect(page.getByText("Changes saved").last()).toBeVisible();
      expect(sent.at(-1)).toMatchObject({ workers: ["build-box"] });
      await page.reload();
      await expect(box(page, "build-box")).toBeChecked();
      await expect(box(page, "Built-in worker")).not.toBeChecked();
    });
  });

  test("shows one that is gone until it is taken out, and goes back to any", async ({ page }) => {
    const sent = await serveChoice(page, ["build-box", "old-box"]);
    await page.goto("/acme/general");
    await expect(page.getByText("No longer there for this workspace")).toBeVisible();
    await box(page, "old-box").click();
    await expect(box(page, "old-box")).toHaveCount(0);
    await save(page).click();
    await expect.poll(() => sent.length).toBe(1);
    expect(sent[0]).toMatchObject({ workers: ["build-box"] });
    await choice(page).click();
    await page.getByRole("option", { name: "Any worker" }).click();
    await save(page).click();
    await expect.poll(() => sent.length).toBe(2);
    expect(sent[1]).toMatchObject({ workers: null });
  });

  test("aren't sent when only the name changed, and aren't asked for in the desktop app", async ({ page, context }) => {
    const sent = await serveChoice(page, ["build-box"]);
    await page.goto("/acme/general");
    await expect(box(page, "build-box")).toBeChecked();
    await page.getByLabel("Name").first().fill("Acme 2");
    await save(page).click();
    await expect.poll(() => sent.length).toBe(1);
    expect(Object.keys(sent[0] as object).sort()).toEqual(["description", "name"]);
    await setCookies(context, { "mock-mode": "local" });
    await page.reload();
    await expect(page.getByLabel("Name").first()).toBeVisible();
    await expect(choice(page)).toHaveCount(0);
  });
});
