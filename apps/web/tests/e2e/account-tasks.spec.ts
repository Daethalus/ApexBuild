import type { Page } from "@playwright/test";

import { type Api, expect, gate, pathOf, type Person, script, type Team, test } from "./app.ts";

const shown = (page: Page) => page.getByRole("main").filter({ visible: true });
const column = (page: Page, status: string) => shown(page).getByRole("region", { name: status, exact: true });
const cardBox = (page: Page, title: string) => shown(page).locator("[draggable=true]").filter({ hasText: title });
const card = (page: Page, title: string) => cardBox(page, title).getByRole("link");
const row = (page: Page, title: string) => shown(page).getByRole("listitem").filter({ hasText: title });
const title = (page: Page) => shown(page).getByLabel("Title");
const tasksOf = (page: Page) => page.getByRole("navigation", { name: "Account" }).getByRole("link", { name: "Tasks" }).click();

/** A workspace in an organization of its own, so people can lose one and keep the other. */
async function workspaceApart(api: Api, name: string): Promise<Team> {
  const { organization } = await api.post<{ organization: { id: string } }>("/api/organizations", { name: `${name} Inc` });
  const { workspace } = await api.post<{ workspace: Team }>("/api/workspaces", { name, organizationId: organization.id });
  return workspace;
}

/** Create a task with the form that is open, in the workspace named. */
async function create(page: Page, name: string, workspace: string) {
  const form = page.locator("#new-task").filter({ visible: true });
  await title(page).fill(name);
  // The first button is the select; its name is the workspace's.
  const select = form.getByRole("button").first();
  if ((await select.innerText()).trim() !== workspace) {
    await select.click();
    await page.getByRole("option", { name: workspace }).click();
  }
  await expect(select).toContainText(workspace);
  await expect(form.getByRole("button", { name: "Assignee: Ada Lovelace" })).toBeVisible();
  await page.getByRole("button", { name: "Create task" }).filter({ visible: true }).click();
  await expect(page).toHaveURL(/\/tasks\/[0-9a-f-]{36}$/);
  await expect(title(page)).toHaveValue(name);
}

test("the tasks of two workspaces on one page: create, move, comment, run, hand over, archive, delete", async ({
  ada,
  person,
  server,
}) => {
  const { page, api } = ada;
  await page.goto("/tasks");
  await expect(page.getByRole("heading", { name: "No workspace yet" })).toBeVisible();
  const north = await workspaceApart(api, "North");
  const south = await workspaceApart(api, "South");
  const grace: Person = await person("Grace Hopper");
  await api.addMember(south, grace);
  await api.agent(north.slug, "Lead");
  await page.reload();
  await expect(page.getByRole("heading", { name: "Nothing assigned to you" })).toBeVisible();

  await test.step("create one in each", async () => {
    await page.keyboard.press("c");
    await create(page, "Draw the map", "North");
    // Back is where the form was opened.
    await page.goBack();
    await expect(card(page, "Draw the map")).toBeVisible();
    await column(page, "Todo").getByRole("button", { name: "Add a task to Todo" }).click();
    await create(page, "Pack the bags", "South");
    await shown(page).getByRole("link", { name: "Tasks", exact: true }).click();
    await expect(cardBox(page, "Draw the map").getByTitle("North")).toBeVisible();
    await expect(cardBox(page, "Pack the bags").getByTitle("South")).toBeVisible();
    // Someone else's, or nobody's, isn't here.
    await api.post(`/api/workspaces/${north.slug}/tasks`, { title: "Nobody's" });
    await page.reload();
    await expect(card(page, "Pack the bags")).toBeVisible();
    await expect(card(page, "Nobody's")).toHaveCount(0);
  });

  await test.step("move", async () => {
    await cardBox(page, "Draw the map").dragTo(column(page, "Todo"));
    await expect(column(page, "Todo").getByText("Draw the map")).toBeVisible();
    await page.reload();
    await expect(column(page, "Todo").locator("[draggable=true]")).toHaveCount(2);
  });

  await test.step("comment, and the board knows of what changed on a task's page", async () => {
    await card(page, "Pack the bags").click();
    await shown(page).getByLabel("Comment").fill("Not the blue one.");
    await shown(page).getByRole("button", { name: "Comment", exact: true }).click();
    await expect(shown(page).getByText("Not the blue one.")).toBeVisible();
    await shown(page).getByRole("button", { name: /^Priority:/ }).last().click();
    await page.getByRole("menuitemradio", { name: "Urgent" }).click();
    await expect(shown(page).getByRole("button", { name: "Priority: Urgent" }).last()).toBeVisible();
    await tasksOf(page);
    await expect(cardBox(page, "Pack the bags").getByTitle("Priority: Urgent")).toBeVisible();
  });

  await test.step("an agent works on it, and its card follows", async () => {
    const work = gate(server);
    await card(page, "Draw the map").click();
    await shown(page).getByRole("button", { name: "Add a description…" }).click();
    await shown(page).getByLabel("Description").fill(script(work.step, { reply: "Drawn." }));
    await shown(page).getByRole("button", { name: "Save", exact: true }).click();
    await shown(page).getByRole("tab", { name: "Agent" }).click();
    await shown(page).getByRole("button", { name: /Start Lead/i }).click();
    await expect(shown(page).getByText(/handed to the manager by Ada Lovelace/)).toBeVisible();
    await page.keyboard.press("Escape");
    await expect.poll(() => pathOf(page)).toBe("/tasks");
    // Starting moved it.
    await expect(column(page, "In progress").getByText("Draw the map")).toBeVisible();
    await expect(cardBox(page, "Draw the map").getByLabel("Manager: Working")).toBeVisible();
    await work.open();
    await expect(cardBox(page, "Draw the map").getByLabel("Manager: Finished its turn")).toBeVisible();
  });

  await test.step("hand it over", async () => {
    await page.getByRole("button", { name: "List view" }).click();
    await row(page, "Draw the map").getByRole("button", { name: /^Assignee:/ }).click();
    // Grace isn't in North.
    await expect(page.getByText("Loading members…")).toHaveCount(0);
    await expect(page.getByRole("menuitemradio", { name: "Grace Hopper" })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toHaveCount(0);
    await row(page, "Pack the bags").getByRole("button", { name: /^Assignee:/ }).click();
    await page.getByRole("menuitemradio", { name: "Grace Hopper" }).click();
    await expect(page.getByRole("status")).toContainText("“Pack the bags” is now assigned to Grace Hopper.");
    await expect(row(page, "Pack the bags")).toHaveCount(0);
    await grace.page.goto("/tasks");
    await expect(card(grace.page, "Pack the bags")).toBeVisible();
    await expect(shown(grace.page).locator("[draggable=true]")).toHaveCount(1);
    await page.getByRole("link", { name: "Open task" }).click();
    await expect(title(page)).toHaveValue("Pack the bags");
    await shown(page).getByRole("button", { name: /^Assignee:/ }).last().click();
    await page.getByRole("menuitemradio", { name: /Ada Lovelace/ }).click();
    await expect(shown(page).getByRole("button", { name: "Assignee: Ada Lovelace" }).last()).toBeVisible();
    await tasksOf(page);
    await expect(row(page, "Pack the bags")).toBeVisible();
    await page.getByRole("button", { name: "Board view" }).click();
  });

  await test.step("archive a column of both, and restore it", async () => {
    await cardBox(page, "Draw the map").dragTo(column(page, "Todo"));
    await expect(column(page, "Todo").locator("[draggable=true]")).toHaveCount(2);
    await column(page, "Todo").getByRole("button", { name: "Todo actions" }).click();
    await page.getByRole("menuitem", { name: "Archive all (2)" }).click();
    await expect(page.getByRole("heading", { name: "Nothing assigned to you" })).toBeVisible();
    await expect(page.getByRole("status")).toContainText("Archived 2 tasks.");
    await page.getByRole("button", { name: /Show archived tasks/ }).click();
    await column(page, "Todo").getByRole("button", { name: "Todo actions" }).click();
    await page.getByRole("menuitem", { name: "Restore all (2)" }).click();
    await expect(page.getByRole("status")).toContainText("Restored 2 tasks.");
    await expect(shown(page).getByText("Archived", { exact: true })).toHaveCount(0);
  });

  await test.step("delete", async () => {
    await card(page, "Pack the bags").click();
    await shown(page).getByRole("button", { name: "More actions" }).click();
    await page.getByRole("menuitem", { name: "Delete task" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Delete task" }).click();
    await expect.poll(() => pathOf(page)).toBe("/tasks");
    await expect(card(page, "Draw the map")).toBeVisible();
    await expect(card(page, "Pack the bags")).toHaveCount(0);
  });
});

test("a workspace lost or added while the app is open", async ({ ada, person }) => {
  const { api } = ada;
  const grace = await person("Grace Hopper");
  const { user } = await grace.api.get<{ user: { id: string } }>("/api/auth/me");
  const north = await workspaceApart(api, "North");
  const south = await workspaceApart(api, "South");
  await api.addMember(north, grace);
  const { page } = grace;
  await page.goto("/tasks");
  const boards = (name: string) => shown(page).getByRole("link", { name, exact: true });
  await expect(boards("North")).toBeVisible();

  await api.send("DELETE", `/api/organizations/${north.organizationId}/members/${user.id}`);
  await api.addMember(south, grace);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(boards("South")).toBeVisible();
  await expect(page.getByRole("link", { name: "North", exact: true })).toHaveCount(0);
});

test("losing a workspace while its task is open", async ({ ada, person, allowed }) => {
  const { api } = ada;
  const grace = await person("Grace Hopper");
  const { user } = await grace.api.get<{ user: { id: string } }>("/api/auth/me");
  const north = await workspaceApart(api, "North");
  const south = await workspaceApart(api, "South");
  for (const team of [north, south]) {
    await api.addMember(team, grace);
    await api.post(`/api/workspaces/${team.slug}/tasks`, { title: `Work in ${team.name}`, assigneeId: user.id });
  }
  const { page } = grace;
  await page.goto("/tasks");
  await expect(card(page, "Work in North")).toBeVisible();
  await card(page, "Work in South").click();
  await expect(title(page)).toHaveValue("Work in South");

  allowed.push(/ 404$/);
  await api.send("DELETE", `/api/organizations/${south.organizationId}/members/${user.id}`);
  await shown(page).getByRole("button", { name: /^Status:/ }).last().click();
  await page.getByRole("menuitemradio", { name: "Done" }).click();
  await expect(page.getByText("Task not found")).toBeVisible();
  await page.getByRole("link", { name: "Back to tasks" }).click();
  await expect.poll(() => pathOf(page)).toBe("/tasks");
  await expect(card(page, "Work in South")).toHaveCount(0);
  await expect(card(page, "Work in North")).toBeVisible();
  await page.getByRole("button", { name: /switch workspace$/ }).filter({ visible: true }).click();
  await expect(page.getByRole("menuitem", { name: "North" })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "South" })).toHaveCount(0);
  await page.keyboard.press("Escape");

  // A board that shows what is gone says so when it is changed.
  await api.send("DELETE", `/api/organizations/${north.organizationId}/members/${user.id}`);
  await cardBox(page, "Work in North").dragTo(column(page, "Todo"));
  await expect(page.getByRole("alert")).toContainText("Task not found");
  await expect(column(page, "Backlog").getByText("Work in North")).toBeVisible();
  await page.getByRole("button", { name: "Reload" }).click();
  await expect(card(page, "Work in North")).toHaveCount(0);
});
