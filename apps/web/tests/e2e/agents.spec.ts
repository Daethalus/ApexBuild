import { expect, script, say, test } from "./app.ts";

test("create a manager and a worker, edit and delete one", async ({ ada: { page }, team }) => {
  await page.goto(`/${team.slug}/agents`);
  await expect(page.getByText("No worker agents yet.")).toBeVisible();

  await page.getByRole("link", { name: "New agent" }).click();
  // Nothing is saved without a name.
  await page.getByRole("button", { name: "Create agent" }).click();
  await expect(page.getByText("Fix the highlighted fields first.")).toBeVisible();
  await page.getByLabel("Name").fill("Research lead");
  await page.getByLabel("Description").fill("Plans the research.");
  await page.getByLabel("Instructions").fill("You are a meticulous research lead.");
  // The catalog has every runtime; the scripted one only in tests.
  await page.getByLabel("Model 1 runtime").click();
  for (const name of ["Claude Agent SDK", "Codex SDK", "Pi", "Scripted (test)"]) {
    await expect(page.getByRole("option", { name, exact: true })).toBeVisible();
  }
  // The one with the same models before and after the workers' model check,
  // which ends at any moment: without credentials Codex and Pi then have none.
  await page.getByRole("option", { name: "Claude Agent SDK", exact: true }).click();
  await page.getByRole("combobox", { name: "Model 1", exact: true }).click();
  await expect(page.getByRole("option", { name: "Claude Opus 5.6" })).toBeVisible();
  expect(await page.getByRole("option").count()).toBeGreaterThan(2);
  await page.getByRole("option").nth(1).click();
  await page.getByLabel("Model 1 runtime").click();
  await page.getByRole("option", { name: "Scripted (test)" }).click();
  await expect(page.getByRole("combobox", { name: "Model 1", exact: true })).toContainText("Scripted");
  // A second entry must differ from the first.
  await page.getByRole("button", { name: "Add model" }).click();
  await expect(page.getByLabel("Model 2 runtime")).toBeVisible();
  await page.getByRole("button", { name: "Remove model 2" }).click();
  await page.getByRole("button", { name: "Create agent" }).click();
  await expect(page).toHaveURL(new RegExp(`/${team.slug}/agents$`));
  await expect(page.getByRole("link", { name: /Research lead/ })).toContainText("Plans the research.");

  await page.getByRole("link", { name: "New agent" }).click();
  await expect(page.getByLabel("Name")).toHaveValue("");
  await page.getByLabel("Name").fill("Reader");
  await page.getByRole("group", { name: "Role" }).getByText("Worker", { exact: true }).click();
  await page.getByLabel("Model 1 runtime").click();
  await page.getByRole("option", { name: "Scripted (test)" }).click();
  await page.getByRole("button", { name: "Create agent" }).click();
  await expect(page.getByRole("region", { name: /Workers/ })).toContainText("Reader");

  await page.getByRole("link", { name: /Research lead/ }).click();
  await expect(page.getByLabel("Instructions")).toHaveValue("You are a meticulous research lead.");
  await page.getByLabel("Name").fill("Head of research");
  // A member's first manager is their default.
  await expect(page.getByRole("checkbox", { name: /Default manager/ })).toBeDisabled();
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect(page.getByRole("link", { name: /Head of research/ })).toContainText("Default");

  await page.getByRole("link", { name: /Reader/ }).click();
  await page.getByRole("button", { name: "Delete" }).click();
  await page.getByRole("button", { name: "Delete agent" }).click();
  await expect(page.getByText("No worker agents yet.")).toBeVisible();

  // The new default answers a new session.
  await page.goto("/sessions");
  await expect(page.getByText("Ask anything — Head of research replies.")).toBeVisible();
  await say(page, script({ reply: "At your service." }));
  await expect(page.getByText("At your service.", { exact: true })).toBeVisible();
});

test("agents belong to their member", async ({ ada, team, person }) => {
  await ada.api.agent(team.slug, "Ada's manager");
  const grace = await person("Grace Hopper");
  await ada.api.addMember(team, grace);
  await grace.page.goto(`/${team.slug}/agents`);
  await expect(grace.page.getByRole("heading", { name: /Managers/ })).toBeVisible();
  await expect(grace.page.getByText("Ada's manager")).toHaveCount(0);
});
