import { chosenWorkspace, expect, pathOf, type Team, test } from "./app.ts";

test("create, rename and switch workspaces", async ({ ada: { page, api } }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Create workspace" }).first().click();
  await page.getByLabel("Workspace name").fill("Product team");
  await page.getByLabel("Description").fill("Where the product is made.");
  await page.getByRole("dialog").getByRole("button", { name: "Create workspace" }).click();
  // A new session, for the new workspace.
  await expect(page).toHaveURL(/\/sessions$/);
  await expect(chosenWorkspace(page, "Product team")).toBeVisible();

  await page.goto("/");
  await page.getByRole("link", { name: /Product team/ }).first().click();
  await expect(page).toHaveURL(/\/product-team[^/]*\/tasks$/);
  const first = pathOf(page).split("/")[1];
  await expect(page.getByRole("button", { name: "Product team, switch workspace" })).toBeVisible();

  await page.getByRole("button", { name: /switch workspace/ }).click();
  await page.getByRole("menuitem", { name: "Create workspace" }).click();
  await page.getByLabel("Workspace name").fill("Research");
  await page.getByRole("dialog").getByRole("button", { name: "Create workspace" }).click();
  await expect(page).toHaveURL(/\/sessions$/);
  await expect(chosenWorkspace(page, "Research")).toBeVisible();
  const { workspaces } = await api.get<{ workspaces: Team[] }>("/api/workspaces");
  await page.goto(`/${workspaces.find((workspace) => workspace.name === "Research")!.slug}/tasks`);

  await page.getByRole("link", { name: "General", exact: true }).click();
  await page.getByLabel("Name").fill("Research & papers");
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect(page.locator("form").getByText("Changes saved").last()).toBeVisible();
  await expect(page.getByText("You have unsaved changes")).toHaveCount(0);
  await expect(page).toHaveTitle("General · Research & papers · ApexBuild");
  await page.goto("/");
  await expect(page.getByText("Research & papers").first()).toBeVisible();

  await page.goto(`/${first}/tasks`);
  await page.getByRole("button", { name: /switch workspace/ }).click();
  await page.getByRole("menuitem", { name: "Research & papers" }).click();
  await expect(page.getByRole("button", { name: "Research & papers, switch workspace" })).toBeVisible();
});

test("members: add, roles, what each may see, remove", async ({ ada, team, person, allowed }) => {
  const { page } = ada;
  const grace = await person("Grace Hopper");
  allowed.push(/^GET \/api\/workspaces\/[^/]+\/access 404$/);

  // Someone else's workspace doesn't exist for her.
  await grace.page.goto(`/${team.slug}/tasks`);
  await expect(grace.page.getByText("This page could not be found.")).toBeVisible();

  await page.goto(`/${team.slug}/members`);
  await expect(page.getByText("This workspace belongs to Ada Lovelace")).toBeVisible();
  await page.getByLabel("Search accounts by name or email").fill(grace.email);
  await page.getByRole("button", { name: "Add Grace Hopper as member" }).click();
  await expect(page.getByText("Grace Hopper was added to Ada Lovelace as member.")).toBeVisible();

  await grace.page.goto("/");
  await grace.page.getByRole("link", { name: new RegExp(team.name) }).first().click();
  await expect(grace.page).toHaveURL(new RegExp(`/${team.slug}/`));
  // Members don't have the workspace's pages that are the admins'.
  await grace.page.goto(`/${team.slug}/members`);
  await expect(grace.page).toHaveURL(new RegExp(`/${team.slug}/agents$`));
  await grace.page.goto(`/${team.slug}/repositories`);
  await expect(grace.page.getByRole("link", { name: "Repositories" })).toBeVisible();
  await expect(grace.page.getByRole("link", { name: "Members" })).toHaveCount(0);

  await page.getByLabel("Role of Grace Hopper").click();
  await page.getByRole("option", { name: "Admin" }).click();
  await expect(page.getByText("Grace Hopper is now admin.")).toBeVisible();
  await grace.page.goto(`/${team.slug}/members`);
  await expect(grace.page.getByText("Members (2)")).toBeVisible();

  await page.getByRole("button", { name: "Remove Grace Hopper" }).click();
  await page.getByRole("button", { name: "Remove member" }).click();
  await expect(page.getByText("Grace Hopper was removed from Ada Lovelace.")).toBeVisible();
  await grace.page.goto(`/${team.slug}/tasks`);
  await expect(grace.page.getByText("This page could not be found.")).toBeVisible();
});

test("an organization: create, move a workspace into it, and who can still open it", async ({ ada, team, person, allowed }) => {
  const { page } = ada;
  const [grace, linus] = [await person("Grace Hopper"), await person("Linus Torvalds")];
  allowed.push(/^GET \/api\/workspaces\/[^ ]+ 404$/, /^GET \/api\/organizations\/[^ ]+ 404$/);
  await ada.api.addMember(team, grace);
  await grace.page.goto(`/${team.slug}/tasks`);
  await expect(grace.page.getByRole("button", { name: `${team.name}, switch workspace` })).toBeVisible();

  await page.goto("/settings/organizations");
  await page.getByRole("button", { name: "New organization" }).click();
  await page.getByRole("dialog").getByLabel("Name").fill("Acme Inc");
  await page.getByRole("button", { name: "Create organization" }).click();
  await expect(page).toHaveURL(/\/settings\/organizations\/[0-9a-f-]+$/);
  const organization = pathOf(page);
  await page.getByLabel("Search accounts by name or email").fill(linus.email);
  await page.getByRole("button", { name: "Add Linus Torvalds as member" }).click();
  await expect(page.getByText("Linus Torvalds was added to Acme Inc as member.")).toBeVisible();

  await page.goto(`/${team.slug}/general`);
  await page.getByRole("button", { name: "Move…" }).click();
  await page.getByRole("combobox", { name: "Move to organization" }).click();
  await page.getByRole("option", { name: "Acme Inc" }).click();
  await page.getByRole("button", { name: "Move to Acme Inc" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page.goto(`/${team.slug}/members`);
  await expect(page.getByText("This workspace belongs to Acme Inc")).toBeVisible();
  await expect(page.getByText("Members (2)")).toBeVisible();
  await expect(page.getByText("Grace Hopper")).toHaveCount(0);

  await linus.page.goto(`/${team.slug}/tasks`);
  await expect(linus.page.getByRole("button", { name: `${team.name}, switch workspace` })).toBeVisible();
  await grace.page.goto(`/${team.slug}/tasks`);
  await expect(grace.page.getByText("This page could not be found.")).toBeVisible();
  await grace.page.goto(organization);
  await expect(grace.page.getByText("Organization not found")).toBeVisible();

  await page.goto(organization);
  await expect(page.getByText("Move its workspaces to another organization first")).toBeVisible();
});

test("an admin deletes a workspace for everyone in it", async ({ ada, team, person, allowed }) => {
  const { page } = ada;
  const grace = await person("Grace Hopper");
  allowed.push(/^GET \/api\/workspaces\/[^/]+\/access 404$/);
  await page.goto(`/${team.slug}/members`);
  await page.getByLabel("Search accounts by name or email").fill(grace.email);
  await page.getByRole("button", { name: "Add Grace Hopper as member" }).click();
  await expect(page.getByText("Grace Hopper was added to Ada Lovelace as member.")).toBeVisible();

  // A member has no page for it.
  await grace.page.goto(`/${team.slug}/tasks`);
  await expect(grace.page.getByRole("link", { name: "Agents", exact: true })).toBeVisible();
  await expect(grace.page.getByRole("link", { name: "General", exact: true })).toHaveCount(0);

  await page.getByRole("link", { name: "General", exact: true }).click();
  await page.getByRole("button", { name: "Delete workspace" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel(`Type ${team.name} to confirm`).fill(team.name);
  await dialog.getByRole("button", { name: "Delete workspace" }).click();
  await expect(page).toHaveURL(/\/$/);
  await page.getByRole("button", { name: /switch workspace/ }).click();
  await expect(page.getByRole("menuitem", { name: "Account home" })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: team.name })).toHaveCount(0);

  for (const { page } of [ada, grace]) {
    await page.goto(`/${team.slug}/tasks`);
    await expect(page.getByText("This page could not be found.")).toBeVisible();
  }
});
