import type { Page } from "@playwright/test";

import { expect, gate, say, script, test } from "./app.ts";

/** On the shown canvas: the editor's stays in the document, hidden, when a run's page opens. */
const canvasNode = (page: Page, name: string) =>
  page.locator(".react-flow__node").filter({ has: page.getByText(name, { exact: true }), visible: true });
const reply = (page: Page, text: string) =>
  page.locator(".is-assistant").getByText(text, { exact: true }).filter({ visible: true });
const properties = (page: Page) => page.getByRole("complementary", { name: "Node properties" });

async function pick(page: Page, label: string, option: string | RegExp) {
  await properties(page).getByLabel(label).click();
  await page.getByRole("option", { name: option }).click();
}

test("build a graph, run it, read the run and the notification", async ({ ada, team, server }) => {
  const collected = gate(server);
  const { page, api } = ada;
  await api.agent(team.slug, "Lead");
  await api.agent(team.slug, "Writer", "worker");

  await page.goto(`/${team.slug}/workflows`);
  await page.getByRole("button", { name: "New workflow" }).first().click();
  await page.getByRole("dialog").getByLabel("Name").fill("Weekly digest");
  await page.getByRole("dialog").getByRole("button", { name: "Create workflow" }).click();
  await expect(page.getByLabel("Workflow name")).toHaveValue("Weekly digest");

  await page.getByRole("button", { name: "Add agent" }).click();
  await properties(page).getByLabel("Name").fill("Collect");
  await pick(page, "Agent", /^Writer/);
  await properties(page).getByLabel("Prompt").fill(script(collected.step, { reply: "Three things happened." }));
  await page.getByRole("button", { name: "Add output" }).click();
  await properties(page).getByLabel("Name").fill("Tell everyone");
  await properties(page).getByLabel("Title").fill("The digest is ready");
  await properties(page).getByLabel("Body").fill("It says: {{Collect.output}}");
  await expect(page.locator(".react-flow__edge")).toHaveCount(2);
  await expect(page.getByText("Unsaved changes")).toBeVisible();
  await page.getByRole("button", { name: "Tidy up" }).click();
  await page.keyboard.press("ControlOrMeta+s");
  await expect(page.getByText("Unsaved changes")).toHaveCount(0);

  // What was saved is what comes back.
  await page.reload();
  await expect(canvasNode(page, "Collect")).toContainText("Writer");
  await canvasNode(page, "Tell everyone").click();
  await expect(properties(page).getByLabel("Body")).toHaveValue("It says: {{Collect.output}}");

  await page.getByRole("button", { name: "Run", exact: true }).click();
  await expect(page).toHaveURL(/\/runs\/wfr-[0-9a-f-]+$/);
  await expect(canvasNode(page, "Collect")).toContainText("Running");
  await collected.open();
  await expect(canvasNode(page, "Tell everyone")).toContainText("Completed");
  await canvasNode(page, "Collect").click();
  await expect(page.getByLabel("Node details").getByText("Three things happened.", { exact: true })).toBeVisible();

  await page.getByRole("link", { name: "Account home" }).click();
  await page.getByRole("link", { name: /^Inbox/ }).click();
  await expect(page.getByLabel("Unread", { exact: true })).toHaveCount(1);
  await page.getByRole("button", { name: /The digest is ready/ }).click();
  await expect(page.getByRole("article").getByText("It says: Three things happened.")).toBeVisible();
  await expect(page.getByLabel("Unread", { exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "Archive", exact: true }).click();
  await expect(page.getByText("Nothing here — you're all caught up.")).toBeVisible();
  await page.getByRole("button", { name: "Archived", exact: true }).click();
  await page.getByRole("button", { name: /The digest is ready/ }).click();
  await page.getByRole("button", { name: "Restore" }).click();
  await page.getByRole("button", { name: "Inbox", exact: true }).click();
  await expect(page.getByRole("button", { name: /The digest is ready/ })).toBeVisible();
  await page.getByRole("button", { name: "Archive all" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Archive all" }).click();
  await expect(page.getByText("Nothing here — you're all caught up.")).toBeVisible();
});

test("an agent node delegates like a chat, and its executor goes on with it", async ({ ada, team, server }) => {
  const read = gate(server);
  const { page, api } = ada;
  await api.agent(team.slug, "Lead");
  await api.agent(team.slug, "Reader", "worker");

  await page.goto(`/${team.slug}/workflows`);
  await page.getByRole("button", { name: "New workflow" }).first().click();
  await page.getByRole("dialog").getByLabel("Name").fill("Research");
  await page.getByRole("dialog").getByRole("button", { name: "Create workflow" }).click();
  await page.getByRole("button", { name: "Add agent" }).click();
  await properties(page).getByLabel("Name").fill("Work");
  await pick(page, "Agent", /^Lead/);
  const subagent = { agent: "Reader", title: "Read the docs", prompt: script(read.step, { reply: "The docs are fine." }) };
  await properties(page)
    .getByLabel("Prompt")
    .fill(script({ tool: "spawn_subagents", input: { subagents: [subagent] } }, { reply: "Reader is on it." }));
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("Unsaved changes")).toHaveCount(0);
  await page.getByRole("button", { name: "Run", exact: true }).click();
  await expect(page).toHaveURL(/\/runs\/wfr-[0-9a-f-]+$/);
  const run = page.url();

  // Its first turn is over; the node waits for the subagent.
  await canvasNode(page, "Work").click();
  await page.getByRole("link", { name: "Open the conversation" }).click();
  await expect(reply(page, "Reader is on it.")).toBeVisible();
  const panel = page.getByRole("complementary", { name: "Session details" });
  await expect(panel).toContainText("Waiting for subagents");
  await page.goto(run);
  await expect(canvasNode(page, "Work")).toContainText("Running");

  await read.open();
  await expect(canvasNode(page, "Work")).toContainText("Completed");
  await canvasNode(page, "Work").click();
  const last = "Scripted agent: no script found in the prompt.";
  await expect(page.getByLabel("Node details").getByText(last)).toBeVisible();
  await page.getByRole("link", { name: "Open the conversation" }).click();
  await expect(reply(page, last)).toBeVisible();
  await say(page, script({ reply: "More about it." }));
  await expect(reply(page, "More about it.")).toBeVisible();
});

test("a webhook starts runs, one is cancelled, another fails", async ({ ada, team, request }) => {
  const { page, api } = ada;
  await api.agent(team.slug, "Lead");

  await page.goto(`/${team.slug}/workflows`);
  await page.getByRole("button", { name: "New workflow" }).first().click();
  await page.getByRole("dialog").getByLabel("Name").fill("On call");
  await page.getByRole("dialog").getByRole("button", { name: "Create workflow" }).click();
  await page.locator(".react-flow__node").first().click();
  await pick(page, "Trigger", /webhook/i);
  await properties(page).getByLabel("Name").fill("Hook");
  await page.getByRole("button", { name: "Add agent" }).click();
  await properties(page).getByLabel("Name").fill("Work");
  await pick(page, "Agent", /^Lead/);
  await properties(page).getByLabel("Prompt").fill("{{Hook.output.webhook.body.steps}}");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("Unsaved changes")).toHaveCount(0);

  await page.locator(".react-flow__node").first().click();
  await page.getByRole("button", { name: "Create webhook link" }).click();
  const dialog = page.getByRole("dialog");
  const link = await dialog.getByLabel("Link").inputValue();
  await dialog.getByRole("button", { name: "Done" }).click();
  await expect(properties(page).getByText("Webhook link active")).toBeVisible();

  const call = (steps: string, url = link) => request.post(url, { data: { steps } });
  expect((await call("x", `${link}x`)).status()).toBe(401);
  expect((await call(script({ sleep: 60_000 }))).ok()).toBe(true);
  await page.getByRole("link", { name: "Runs", exact: true }).click();
  await page.getByRole("listitem").filter({ hasText: /Running/ }).getByRole("link").click();
  await expect(canvasNode(page, "Work")).toContainText("Running");
  await page.getByRole("button", { name: /Cancel/ }).click();
  await expect(canvasNode(page, "Work")).toContainText("Cancelled");

  expect((await call(script({ error: "The disk is full." }))).ok()).toBe(true);
  await page.getByRole("link", { name: "Edit workflow" }).click();
  await page.getByRole("link", { name: "Runs", exact: true }).filter({ visible: true }).click();
  await page.getByRole("listitem").filter({ hasText: /Failed/ }).getByRole("link").click();
  await canvasNode(page, "Work").click();
  await expect(page.getByLabel("Node details").getByText("The disk is full.").first()).toBeVisible();

  // The list pauses and deletes it; a paused workflow's link starts nothing.
  await page.goto(`/${team.slug}/workflows`);
  await page.getByRole("button", { name: /^Pause/ }).click();
  await expect(page.getByText("Paused")).toBeVisible();
  expect((await call(script({ reply: "no" }))).ok()).toBe(false);
  await page.getByRole("button", { name: /^Delete/ }).click();
  await page.getByRole("dialog").getByRole("button", { name: /^Delete/ }).click();
  await expect(page.getByText("On call")).toHaveCount(0);
});
