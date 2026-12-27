import { composer, expect, say, script, test } from "./app.ts";

test("knowledge: write, edit, search, delete", async ({ ada: { page }, team }) => {
  await page.goto(`/${team.slug}/knowledge`);
  await expect(page.getByRole("heading", { name: "This workspace" })).toBeVisible();
  await page.getByRole("link", { name: "New article" }).first().click();
  await page.getByLabel("Title").fill("How we release");
  await page.getByLabel("Summary").fill("The steps of a release.");
  await page.getByLabel("Body").fill("Run `npm run release`, then tell **the team**.");
  await page.getByRole("tab", { name: "Preview" }).click();
  await expect(page.locator("code").getByText("npm run release")).toBeVisible();
  await page.getByRole("button", { name: "Create article" }).click();
  await expect(page).toHaveURL(new RegExp(`/${team.slug}/knowledge/how-we-release$`));

  await page.getByRole("button", { name: "Edit", exact: true }).click();
  await page.getByLabel("Body").fill("Ask the *zeppelin* captain.");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.locator("em").getByText("zeppelin")).toBeVisible();

  await page.getByRole("link", { name: "Knowledge", exact: true }).filter({ visible: true }).first().click();
  const search = page.getByLabel("Search the knowledge base");
  await search.pressSequentially("zeppelin");
  await expect(page.getByRole("link", { name: /How we release/ })).toBeVisible();
  await search.fill("connectors");
  await page.getByRole("link", { name: /connector/i }).filter({ visible: true }).first().click();
  await expect(page.getByText("Part of ApexBuild: it changes with the app, and can't be edited here.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Edit", exact: true })).toHaveCount(0);

  await page.goto(`/${team.slug}/knowledge/how-we-release`);
  await page.getByRole("button", { name: "Delete the article" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Delete article" }).click();
  await expect(page).toHaveURL(new RegExp(`/${team.slug}/knowledge$`));
  await expect(page.getByRole("link", { name: /How we release/ })).toHaveCount(0);
});

test("two people edit one article: the second chooses whose stays", async ({ ada, team, person, allowed }) => {
  const { page, api } = ada;
  const grace = await person("Grace Hopper");
  const { user } = await grace.api.get<{ user: { id: string } }>("/api/auth/me");
  await api.post(`/api/workspaces/${team.slug}/members`, { userId: user.id, role: "member" });
  await api.post(`/api/workspaces/${team.slug}/knowledge`, { title: "Style", summary: "", body: "Tabs." });
  for (const { page } of [ada, grace]) {
    await page.goto(`/${team.slug}/knowledge/style`);
    await page.getByRole("button", { name: "Edit", exact: true }).click();
  }
  await grace.page.getByLabel("Body").fill("Spaces.");
  await grace.page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(grace.page.getByText("Spaces.")).toBeVisible();
  allowed.push(/^PATCH .*\/knowledge\/style 409$/);
  await page.getByLabel("Body").fill("Tabs, always.");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText(/Grace Hopper changed this article/)).toBeVisible();
  await page.getByRole("button", { name: "Keep mine, save over theirs" }).click();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("Tabs, always.")).toBeVisible();
});

test("a manager's article waits for the user's confirmation", async ({ ada: { page, api }, team }) => {
  await api.agent(team.slug, "Lead");
  await page.goto(`/${team.slug}/sessions`);
  await say(
    page,
    script(
      { tool: "create_knowledge_article", input: { title: "Naming", summary: "Names.", body: "Short names." } },
      { reply: "May I?" }
    )
  );
  await expect(page.getByText("May I?", { exact: true })).toBeVisible();
  await expect(page.getByText(/^confirm [A-Z0-9]{6}$/)).toBeVisible();
  const { workspace } = await api.get<{ workspace: unknown[] }>(`/api/workspaces/${team.slug}/knowledge`);
  expect(workspace).toEqual([]);
  await page.getByRole("button", { name: "Confirm", exact: true }).click();
  await expect(page.getByText("You confirmed it.")).toBeVisible();
  await expect(page.getByText("Scripted agent: no script found in the prompt.")).toBeVisible();
  await expect(composer(page)).toBeEnabled();
});

test("the director: choose its model, chat, change how it asks", async ({ ada: { page, api }, team }) => {
  await api.agent(team.slug, "Lead");
  await page.goto("/settings/director");
  await page.getByLabel("Name").fill("Chief");
  await page.getByRole("combobox", { name: "Primary runtime" }).click();
  await page.getByRole("option", { name: "Scripted (test)" }).click();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("Saved your director.").first()).toBeVisible();

  await page.goto("/director");
  await expect(page.getByText("Talk to Chief")).toBeVisible();
  const composer = page.getByPlaceholder("Ask your director…").filter({ visible: true });
  await composer.fill(
    script(
      { title: "Tour of the teams" },
      { thinking: "Which teams are there?" },
      { tool: "list_workspaces" },
      { tool: "create_workspace_task", input: { workspace: team.slug, title: "From the director" } },
      { reply: "I looked **around**." }
    )
  );
  await composer.press("Enter");
  await expect(page).toHaveURL(/\/director\/[\w-]+$/);
  await expect(page.locator("strong, [data-streamdown=strong]").getByText("around")).toBeVisible();
  await page.reload();
  await expect(page.locator("strong, [data-streamdown=strong]").getByText("around")).toBeVisible();
  const { tasks } = await api.get<{ tasks: { title: string }[] }>(`/api/workspaces/${team.slug}/tasks`);
  expect(tasks.map((task) => task.title)).toEqual(["From the director"]);

  await expect(page.getByText(/^Ask first:/)).toBeVisible();
  await page.getByRole("button", { name: /ask first/i }).click();
  await page.getByRole("menuitemradio", { name: /automatic/i }).click();
  await expect(page.getByText(/^Automatic approval:/)).toBeVisible();

  await composer.fill(script({ sleep: 60_000 }));
  await composer.press("Enter");
  await page.getByRole("button", { name: "Stop" }).click();
  await expect(page.getByRole("button", { name: "Submit" })).toBeVisible();
  await expect(page.getByText("Tour of the teams").first()).toBeVisible();
});
