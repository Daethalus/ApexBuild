import type { Page } from "@playwright/test";

import { type Api, expect, pathOf, script, test } from "./app.ts";

const column = (page: Page, status: string) => page.getByRole("region", { name: status, exact: true });
const card = (page: Page, title: string) => page.getByRole("link", { name: new RegExp(`^Open .*: ${title}$`) });

const createTask = async (api: Api, workspace: string, task: Record<string, unknown>) =>
  (await api.post<{ task: { id: string; number: number } }>(`/api/workspaces/${workspace}/tasks`, task)).task;

test("the board: add, drag, filter, label, list, archive", async ({ ada: { page }, team }) => {
  await page.goto(`/${team.slug}/tasks`);
  await expect(page.getByText("No tasks yet")).toBeVisible();

  // The first task, on its own page, with a label made on the way.
  await page.keyboard.press("c");
  await expect(page).toHaveURL(/\/tasks\/new$/);
  await page.getByLabel("Title").fill("Write the changelog");
  await page.getByLabel("Description").fill("For the **next** release.");
  await page.getByRole("button", { name: /^Priority:/ }).click();
  await page.getByRole("menuitemradio", { name: "Urgent" }).click();
  await page.getByRole("button", { name: /^Labels:/ }).click();
  await page.getByPlaceholder("Name a new label…").fill("docs");
  await page.getByRole("option", { name: /docs/ }).click();
  await expect(page.getByRole("button", { name: "Labels: docs" })).toBeVisible();
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Create task" }).click();
  await expect(page).toHaveURL(/\/tasks\/[0-9a-f-]{36}$/);
  await expect(page.locator("strong, [data-streamdown=strong]").getByText("next")).toBeVisible();

  // The breadcrumb leads to the board, the sidebar to the tasks of the account.
  await page.getByRole("main").getByRole("link", { name: "Tasks", exact: true }).click();
  await expect(card(page, "Write the changelog")).toBeVisible();
  await column(page, "Backlog").getByRole("button", { name: "Add a task to Backlog" }).click();
  for (const title of ["Second task", "Third task"]) {
    await page.getByLabel("New task title (Backlog)").fill(title);
    await page.keyboard.press("Enter");
    await expect(card(page, title)).toBeVisible();
  }
  await page.keyboard.press("Escape");

  // Another tab sees where a card was dropped.
  await column(page, "Backlog").locator("[draggable=true]").filter({ hasText: "Second task" }).dragTo(column(page, "In progress"));
  await expect(column(page, "In progress").getByText("Second task")).toBeVisible();
  await page.reload();
  await expect(column(page, "In progress").getByText("Second task")).toBeVisible();
  await expect(column(page, "Backlog").getByText("Second task")).toHaveCount(0);

  // Typed key by key: the first one used to take the page down.
  await page.getByLabel("Search tasks").pressSequentially("third");
  await expect(page.getByText("1 task", { exact: true })).toBeVisible();
  await expect(card(page, "Second task")).toHaveCount(0);
  await page.getByRole("button", { name: "Clear" }).click();
  await page.getByRole("button", { name: "Filter", exact: true }).click();
  await page.getByRole("menuitemcheckbox", { name: "docs" }).click();
  await page.keyboard.press("Escape");
  await expect(card(page, "Write the changelog")).toBeVisible();
  await expect(card(page, "Third task")).toHaveCount(0);
  await page.getByRole("button", { name: "Clear" }).click();

  await page.getByRole("button", { name: "List view" }).click();
  await expect(page.getByRole("region", { name: "In progress" }).getByRole("listitem")).toHaveCount(1);
  await page.getByRole("button", { name: "Board view" }).click();

  // Labels are managed for the whole workspace.
  await page.getByRole("button", { name: "Labels", exact: true }).click();
  await page.getByLabel("New label name").fill("bug");
  await page.keyboard.press("Enter");
  await expect(page.getByLabel("Name of bug")).toBeVisible();
  await page.getByLabel("Name of docs").fill("documentation");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByText("documentation")).toBeVisible();

  await column(page, "In progress").getByRole("button", { name: "In progress actions" }).click();
  await page.getByRole("menuitem", { name: "Archive all (1)" }).click();
  await expect(page.getByText("Archived 1 task.")).toBeVisible();
  await expect(card(page, "Second task")).toHaveCount(0);
  await page.getByRole("button", { name: "Display" }).click();
  await page.getByRole("menuitemcheckbox", { name: "Show archived" }).click();
  await page.keyboard.press("Escape");
  await expect(card(page, "Second task")).toBeVisible();
  await page.getByRole("button", { name: /^Actions for/ }).last().click();
  await page.getByRole("menuitem", { name: "Restore" }).click();
  await expect(page.getByText("Archived", { exact: true })).toHaveCount(0);
});

test("a task's page: edit, properties, comments, delete", async ({ ada, team }) => {
  const { page, api } = ada;
  const task = await createTask(api, team.slug, { title: "Fix the login", status: "todo" });
  await page.goto(`/tasks/${task.id}`);
  await page.getByLabel("Title").fill("Fix the login page");
  await page.keyboard.press("Enter");
  await page.getByRole("button", { name: "Add a description…" }).click();
  await page.getByLabel("Description").fill("It fails with `500`.");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.locator("code").getByText("500")).toBeVisible();

  const properties = page.getByRole("complementary").last();
  await properties.getByRole("button", { name: /^Status:/ }).click();
  await page.getByRole("menuitemradio", { name: "In review" }).click();
  await expect(properties.getByRole("button", { name: "Status: In review" })).toBeVisible();
  await properties.getByRole("button", { name: /^Assignee:/ }).click();
  await page.getByRole("menuitemradio", { name: /Ada Lovelace/ }).click();
  await expect(properties.getByRole("button", { name: "Assignee: Ada Lovelace" })).toBeVisible();

  await page.getByRole("tab", { name: /Activity/ }).click();
  const activity = page.getByRole("tabpanel", { name: "" }).filter({ visible: true });
  await expect(activity).toContainText("moved it from Todo to In review");
  await expect(activity).toContainText("renamed it to “Fix the login page”");
  await page.getByLabel("Comment").fill("Reproduced on **staging**.");
  await page.getByRole("button", { name: "Comment", exact: true }).click();
  await expect(activity.getByText("staging")).toBeVisible();
  await activity.getByText("staging").hover();
  await page.getByRole("button", { name: "Delete comment" }).click();
  await expect(activity.getByText("staging")).toHaveCount(0);

  await page.reload();
  await expect(page.getByLabel("Title")).toHaveValue("Fix the login page");
  await page.getByRole("button", { name: "More actions" }).click();
  await page.getByRole("menuitem", { name: "Delete task" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Delete task" }).click();
  await expect(page).toHaveURL(new RegExp(`/${team.slug}/tasks$`));
  await expect(page.getByText("No tasks yet")).toBeVisible();
});

test("the manager reads what is sent from the task's page while it works", async ({ ada, team }) => {
  const { page, api } = ada;
  await api.agent(team.slug, "Lead");
  const description = script({ reply: "On it." }, { waitForMessage: true }, { waitForMessage: true }, { reply: "Done." });
  const task = await createTask(api, team.slug, { title: "Check the docs", status: "todo", description });
  await page.goto(`/tasks/${task.id}`);
  await page.getByRole("tab", { name: "Agent" }).click();
  await page.getByRole("button", { name: "Assign to me and start Lead" }).click();
  await expect(page.getByText("On it.", { exact: true })).toBeVisible();

  const box = page.getByLabel("Message Lead");
  await box.fill("Later");
  await box.press("Enter");
  await expect(page.getByText("1 message queued")).toBeVisible();
  await box.fill("The new docs too");
  await box.press("Control+Enter");
  await expect(page.getByText("Read: The new docs too", { exact: true })).toBeVisible();
  await expect(page.getByText("1 message queued")).toBeVisible();
  await page.getByRole("button", { name: 'Send "Later" now' }).click();
  await expect(page.getByText("Read: Later", { exact: true })).toBeVisible();
  await expect(page.getByText("Done.", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Hand over again" })).toBeVisible();
});

test("a manager works on a task in a session of its own", async ({ ada, team, person }) => {
  const { page, api } = ada;
  await api.agent(team.slug, "Lead");
  await api.agent(team.slug, "Reader", "worker");
  const task = await createTask(api, team.slug, {
    title: "Check the docs",
    status: "todo",
    description: script(
      { tool: "update_task", input: { task: 1, status: "in_progress" } },
      { tool: "comment_on_task", input: { task: 1, body: "I started." } },
      {
        tool: "spawn_subagents",
        input: { subagents: [{ agent: "Reader", title: "Read them", task: 1, prompt: script({ reply: "Read." }) }] },
      },
      { reply: "On it." }
    ),
  });
  expect(task.number).toBe(1);
  await page.goto(`/tasks/${task.id}`);
  await page.getByRole("tab", { name: "Agent" }).click();
  await expect(page.getByText("No manager works on this task yet")).toBeVisible();
  await page.getByRole("button", { name: "Assign to me and start Lead" }).click();
  await expect(page.getByText("Task #1 handed to the manager by Ada Lovelace")).toBeVisible();
  await expect(page.getByText("On it.", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Status: In progress" }).last()).toBeVisible();
  await expect(page.getByRole("region", { name: "Subagents" })).toContainText("1/1");
  await expect(page.getByRole("button", { name: "Hand over again" })).toBeVisible();

  await page.getByLabel("Message Lead").fill(script({ reply: "Almost done." }));
  await page.keyboard.press("Enter");
  await expect(page.getByText("Almost done.", { exact: true })).toBeVisible();
  await page.getByRole("tab", { name: /Activity/ }).click();
  await expect(page.getByText("I started.", { exact: true })).toBeVisible();

  // Its session isn't one of the chats, but has a page every member can read.
  await page.getByRole("tab", { name: "Agent" }).click();
  await page.getByRole("link", { name: "Open the conversation on its own page" }).click();
  await expect(page.getByText("Task conversation")).toBeVisible();
  await expect(page.getByText("No sessions yet.")).toBeVisible();

  const grace = await person("Grace Hopper");
  await api.addMember(team, grace);
  await grace.page.goto(`/tasks/${task.id}`);
  await expect(grace.page.getByText("Almost done.", { exact: true })).toBeVisible();
  await expect(grace.page.getByText("Ada Lovelace works on this task with their own manager.")).toBeVisible();
  await expect(grace.page.getByLabel("Message Lead")).toHaveCount(0);
  expect(pathOf(grace.page)).toContain(task.id);
});
