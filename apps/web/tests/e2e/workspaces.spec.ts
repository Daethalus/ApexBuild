import { expect, pathOf, test } from "./app.ts";

test("create, rename and switch workspaces", async ({ ada: { page } }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Create workspace" }).first().click();
  await page.getByLabel("Workspace name").fill("Product team");
  await page.getByLabel("Description").fill("Where the product is made.");
  await page.getByRole("dialog").getByRole("button", { name: "Create workspace" }).click();
  await expect(page).toHaveURL(/\/product-team[^/]*\/sessions$/);
  const first = pathOf(page).split("/")[1];
  await expect(page.getByRole("button", { name: "Product team, switch workspace" })).toBeVisible();

  await page.getByRole("button", { name: /switch workspace/ }).click();
  await page.getByRole("menuitem", { name: "Create workspace" }).click();
  await page.getByLabel("Workspace name").fill("Research");
  await page.getByRole("dialog").getByRole("button", { name: "Create workspace" }).click();
  await expect(page.getByRole("button", { name: "Research, switch workspace" })).toBeVisible();

  await page.getByRole("button", { name: /switch workspace/ }).click();
  await page.getByRole("menuitem", { name: "Workspace settings" }).click();
  await page.getByLabel("Name").fill("Research & papers");
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect(page.locator("form").getByText("Changes saved").last()).toBeVisible();
  await expect(page.getByText("You have unsaved changes")).toHaveCount(0);
  await page.goto("/");
  await expect(page.getByText("Research & papers").first()).toBeVisible();

  await page.goto(`/${first}/sessions`);
  await page.getByRole("button", { name: /switch workspace/ }).click();
  await page.getByRole("menuitem", { name: "Research & papers" }).click();
  await expect(page.getByRole("button", { name: "Research & papers, switch workspace" })).toBeVisible();
});

test("members: add, roles, what each may see, remove", async ({ ada, team, person, allowed }) => {
  const { page } = ada;
  const grace = await person("Grace Hopper");
  allowed.push(/^GET \/api\/workspaces\/[^/]+\/access 404$/);

  // Someone else's workspace doesn't exist for her.
  await grace.page.goto(`/${team.slug}/sessions`);
  await expect(grace.page.getByText("This page could not be found.")).toBeVisible();

  await page.goto(`/${team.slug}/settings/members`);
  await expect(page.getByText("the workspace needs one admin")).toBeVisible();
  await page.getByLabel("Search accounts by name or email").fill(grace.email);
  await page.getByRole("button", { name: "Add Grace Hopper as member" }).click();
  await expect(page.getByText("Grace Hopper was added to the workspace as member.")).toBeVisible();

  await grace.page.goto("/");
  await grace.page.getByRole("link", { name: new RegExp(team.name) }).first().click();
  await expect(grace.page).toHaveURL(new RegExp(`/${team.slug}/`));
  // Members have no workspace settings of the admins.
  await grace.page.goto(`/${team.slug}/settings/members`);
  await expect(grace.page).toHaveURL(new RegExp(`/${team.slug}/agents$`));
  await grace.page.goto(`/${team.slug}/settings/repositories`);
  await expect(grace.page.getByRole("link", { name: "Repositories" })).toBeVisible();
  await expect(grace.page.getByRole("link", { name: "Members" })).toHaveCount(0);

  await page.getByLabel("Role of Grace Hopper").click();
  await page.getByRole("option", { name: "Admin" }).click();
  await expect(page.getByText("Grace Hopper is now admin.")).toBeVisible();
  await grace.page.goto(`/${team.slug}/settings/members`);
  await expect(grace.page.getByText("Members (2)")).toBeVisible();

  await page.getByRole("button", { name: "Remove Grace Hopper" }).click();
  await page.getByRole("button", { name: "Remove member" }).click();
  await expect(page.getByText("Grace Hopper was removed from the workspace.")).toBeVisible();
  await grace.page.goto(`/${team.slug}/sessions`);
  await expect(grace.page.getByText("This page could not be found.")).toBeVisible();
});
