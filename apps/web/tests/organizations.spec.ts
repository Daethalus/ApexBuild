import type { Page } from "@playwright/test";

import { expect, ids, pathOf, setCookies, test } from "./app.ts";

/** Answers the next `method` request to `path` with `body`, and says what it was sent. */
async function answer(page: Page, method: string, path: string, status: number, body?: unknown) {
  const sent: unknown[] = [];
  await page.route(`**${path}`, async (route) => {
    if (route.request().method() !== method) return route.fallback();
    sent.push(route.request().postDataJSON());
    await route.fulfill({ status, ...(body !== undefined && { json: body }) });
  });
  return sent;
}

const organizationPath = `/api/organizations/${ids.organization}`;

test("the organizations are listed, and a new one opens", async ({ page, allowed }) => {
  await page.goto("/settings/organizations");
  const own = page.getByRole("link", { name: /Ada Lovelace.*1 workspace · 1 member/ });
  await expect(own).toContainText("Yours");
  await expect(page.getByRole("link", { name: /Acme Inc.*1 workspace · 2 members/ })).not.toContainText("Yours");

  allowed.push(/404/); // The mock doesn't know the new one.
  const sent = await answer(page, "POST", "/api/organizations", 201, { organization: { id: "new-id" } });
  await page.getByRole("button", { name: "New organization" }).click();
  await expect(page.getByRole("button", { name: "Create organization" })).toBeDisabled();
  await page.getByLabel("Name").fill("Initech");
  await page.getByRole("button", { name: "Create organization" }).click();
  await expect.poll(() => pathOf(page)).toBe("/settings/organizations/new-id");
  await expect(page.getByRole("alert")).toContainText("Not found");
  expect(sent).toEqual([{ name: "Initech" }]);
});

test("an organization's people are found, added, changed and removed", async ({ page }) => {
  await page.goto("/settings/organizations");
  await page.getByRole("link", { name: /Acme Inc/ }).click();
  await expect(page.getByRole("heading", { name: "Members (2)" })).toBeVisible();
  // The last admin stays one.
  await expect(page.getByRole("combobox", { name: "Role of Ada Lovelace" })).toBeDisabled();
  await expect(page.getByRole("button", { name: "Remove Ada Lovelace" })).toBeDisabled();

  const linus = { userId: "linus-id", name: "Linus Torvalds", email: "linus@example.com", avatarUrl: null, role: "member" };
  const added = await answer(page, "POST", `${organizationPath}/members`, 201, { member: linus });
  await page.getByRole("searchbox", { name: "Search accounts by name or email" }).fill("linus");
  await page.getByRole("button", { name: "Add Linus Torvalds as member" }).click();
  await expect(page.getByText("Linus Torvalds was added to Acme Inc as member.")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Members (3)" })).toBeVisible();
  expect(added).toMatchObject([{ role: "member" }]);

  const changed = await answer(page, "PATCH", `${organizationPath}/members/linus-id`, 200, {
    member: { ...linus, role: "admin" },
  });
  await page.getByRole("combobox", { name: "Role of Linus Torvalds" }).click();
  await page.getByRole("option", { name: "Admin" }).click();
  await expect(page.getByText("Linus Torvalds is now admin.")).toBeVisible();
  expect(changed).toEqual([{ role: "admin" }]);

  await answer(page, "DELETE", `${organizationPath}/members/linus-id`, 204);
  await page.getByRole("button", { name: "Remove Linus Torvalds" }).click();
  await expect(page.getByRole("dialog")).toContainText("They lose access to every workspace of Acme Inc");
  await page.getByRole("button", { name: "Remove member" }).click();
  await expect(page.getByText("Linus Torvalds was removed from Acme Inc.")).toBeVisible();

  // What still belongs to it keeps it from being deleted.
  await expect(page.getByText("Move its workspaces to another organization first")).toBeVisible();
});

test("a workspace's members are its organization's", async ({ page }) => {
  await page.goto("/acme/settings/members");
  await expect(page.getByText("This workspace belongs to Acme Inc")).toBeVisible();
  await expect(page.getByText("Grace Hopper")).toBeVisible();
  await page.getByRole("link", { name: "Acme Inc" }).click();
  await expect.poll(() => pathOf(page)).toBe(`/settings/organizations/${ids.organization}`);
});

test("a workspace is moved from its general settings, after a question", async ({ page, allowed }) => {
  allowed.push(/409/);
  await page.goto("/acme/settings/general");
  await page.getByRole("button", { name: "Move…" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("Whoever is only in Acme Inc no longer can.");
  await expect(dialog.getByRole("button", { name: "Move", exact: true })).toBeDisabled();
  await dialog.getByRole("combobox", { name: "Move to organization" }).click();
  await page.getByRole("option", { name: "Ada Lovelace" }).click();
  const sent = await answer(page, "PATCH", "/api/workspaces/acme", 409, { error: "Not now" });
  await dialog.getByRole("button", { name: "Move to Ada Lovelace" }).click();
  await expect(dialog.getByRole("alert")).toContainText("Not now");
  expect(sent).toEqual([{ organizationId: "b7d1c0de-2a44-4d0f-8a43-51f4f1f0c921" }]);
});

test("workspaces are listed and created by organization", async ({ page }) => {
  await page.goto("/acme/tasks");
  await page.getByRole("button", { name: "Acme, switch workspace" }).click();
  await expect(page.getByRole("group", { name: "Acme Inc" })).toContainText("Acme");
  await expect(page.getByRole("group", { name: "Ada Lovelace" })).toContainText("Research lab");
  await page.getByRole("menuitem", { name: "Create workspace" }).click();
  // Their own first; others can open one that goes to a shared organization.
  await expect(page.getByRole("combobox", { name: "Organization" })).toContainText("Ada Lovelace");
  await page.getByRole("combobox", { name: "Organization" }).click();
  await page.getByRole("option", { name: "Acme Inc" }).click();
  await expect(page.getByText("All 2 people in Acme Inc can open it.")).toBeVisible();
});

test("a worker is added for an organization, and given to another", async ({ page, allowed }) => {
  allowed.push(/409/);
  await page.goto("/settings/workers");
  const builtIn = page.getByRole("listitem").filter({ hasText: "Built-in worker" });
  await expect(builtIn).toContainText("Public");
  await expect(builtIn.getByRole("button")).toHaveCount(0);

  await page.getByLabel("Name").fill("second");
  await page.getByRole("combobox", { name: "Works for" }).click();
  await page.getByRole("option", { name: "Acme Inc" }).click();
  const added = await answer(page, "POST", "/api/workers", 409, { error: "Taken" });
  await page.getByRole("button", { name: "Add worker" }).click();
  await expect(page.getByRole("alert")).toContainText("Taken");
  expect(added).toEqual([{ name: "second", organizationId: ids.organization }]);

  await page.getByRole("button", { name: "Organization of build-box: Acme Inc. Change" }).click();
  const form = page.getByRole("dialog");
  await expect(form).toContainText("takes only the work of its workspaces: runs and model checks.");
  await expect(form.getByRole("button", { name: "Save" })).toBeDisabled();
  await form.getByRole("combobox", { name: "Organization" }).click();
  await page.getByRole("option", { name: "Public (every organization)" }).click();
  const given = await answer(page, "POST", "/api/workers/build-box/organization", 409, { error: "Not now" });
  await form.getByRole("button", { name: "Save" }).click();
  await expect(form).toContainText("Not now");
  expect(given).toEqual([{ organizationId: null }]);
});

test.describe("the desktop app", () => {
  test.beforeEach(({ context }) => setCookies(context, { "mock-mode": "local" }));

  test("says nothing of organizations and members", async ({ page }) => {
    const nothing = () => expect(page.locator("body")).not.toContainText(/organization|Acme Inc|Members/i);
    await page.goto("/settings/account");
    await expect(page.getByRole("link", { name: "Account" }).first()).toBeVisible();
    await nothing();
    await page.goto("/acme/settings/general");
    await expect(page.getByText("Workspace ID")).toBeVisible();
    await nothing();
    await page.getByRole("button", { name: "Acme, switch workspace" }).click();
    await expect(page.getByRole("group", { name: "Workspaces" })).toContainText("Research lab");
    await nothing();
    await page.getByRole("menuitem", { name: "Create workspace" }).click();
    await expect(page.getByLabel("Workspace name")).toBeVisible();
    await nothing();

    await page.goto("/settings/organizations");
    await expect.poll(() => pathOf(page)).toBe("/settings/account");
    await page.goto(`/settings/organizations/${ids.organization}`);
    await expect.poll(() => pathOf(page)).toBe("/settings/account");
    await page.goto("/acme/settings/members");
    await expect.poll(() => pathOf(page)).toBe("/acme/settings/general");
  });
});
