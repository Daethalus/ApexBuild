import type { Page } from "@playwright/test";

import { expect, ids, pathOf, setCookies, test } from "./app.ts";
import { fixtures } from "./mock/api.ts";

test("moving between pages keeps the layout and what was typed", async ({ page }) => {
  let accessReads = 0;
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/workspaces/acme/access") accessReads++;
  });
  await page.goto("/acme/sessions");
  const composer = page.getByPlaceholder("Message ApexBuild...").filter({ visible: true });
  await composer.fill("A half-written message");
  await page.evaluate(() => {
    (document.querySelector("aside") as HTMLElement & { mark?: boolean }).mark = true;
  });

  await page.getByRole("link", { name: "Tasks", exact: true }).click();
  await expect(page.getByText("Add dark mode to invoices")).toBeVisible();
  await expect(composer).toHaveCount(0);
  await page.getByRole("link", { name: "Knowledge", exact: true }).click();
  await expect(page.getByText("How we release")).toBeVisible();
  await page.goBack();
  await expect(page.getByText("Add dark mode to invoices")).toBeVisible();
  await page.getByRole("link", { name: "Sessions", exact: true }).click();
  await expect(composer).toHaveValue("A half-written message");

  expect(
    await page.evaluate(
      () => (document.querySelector("aside") as HTMLElement & { mark?: boolean }).mark
    )
  ).toBe(true);
  // The layout read its data once.
  expect(accessReads).toBe(1);
});

test("switching sessions resets the conversation", async ({ page }) => {
  await page.goto(`/acme/sessions/${ids.chat}`);
  await expect(page.getByText(/The retry logic is in place/)).toBeVisible();
  await page.getByRole("link", { name: /Audit the invoice exports/ }).click();
  await expect(page.getByText(/asked two people/).filter({ visible: true })).toBeVisible();
  await expect(page.getByText(/The retry logic is in place/)).toBeHidden();
  expect(pathOf(page)).toBe(`/acme/sessions/${ids.subagents}`);
});

test("a link opened in a new tab stays the browser's", async ({ page, context }) => {
  await page.goto("/acme/tasks");
  const opened = context.waitForEvent("page");
  await page.getByRole("link", { name: "Agents", exact: true }).click({ modifiers: ["ControlOrMeta"] });
  await opened;
  expect(pathOf(page)).toBe("/acme/tasks");
});

test("Markdown renders code, math and diagrams from the app's own files", async ({ page }) => {
  await page.goto(`/acme/sessions/${ids.chat}`);
  // Drawn when the browser is idle, which takes seconds with many tests at once.
  await expect(page.locator('[data-streamdown="mermaid"] svg').first()).toBeVisible({
    timeout: 20_000,
  });
  // The formula shows once: KaTeX's copy for screen readers is clipped to a pixel.
  const formula = page.locator(".katex");
  await expect(formula).toHaveCount(1);
  await expect(formula.locator(".katex-html")).toBeVisible();
  await expect(formula.locator(".katex-mathml")).toHaveCSS("width", "1px");
  await expect(formula.locator(".katex-mathml")).toHaveCSS("overflow", "hidden");
  await expect
    .poll(() =>
      page.evaluate(() =>
        [...document.fonts].some((f) => f.family.includes("KaTeX_Main") && f.status === "loaded")
      )
    )
    .toBe(true);
  // Highlighted: more than one colour in the code.
  const code = page.locator('[data-streamdown="code-block"]').filter({ hasText: "backoff" });
  await expect
    .poll(() =>
      code.locator("span").evaluateAll((spans) => new Set(spans.map((s) => getComputedStyle(s).color)).size)
    )
    .toBeGreaterThan(2);
  expect(await page.evaluate(() => document.fonts.check('14px "Geist"'))).toBe(true);
});

test("the session panel ends with the repositories", async ({ page }) => {
  await page.goto(`/acme/sessions/${ids.chat}`);
  const panel = page.getByRole("complementary", { name: "Session details" });
  await expect(panel.getByText("payments", { exact: true })).toBeVisible();
  await expect(panel.getByRole("button", { name: /Manager agent|Repositories/i })).toHaveCount(2);
  await expect(panel).not.toContainText(/deploy|build|public link/i);
});

test("signing out leaves nothing of the account behind", async ({ page, allowed }) => {
  allowed.push(/401/);
  await page.goto("/acme/tasks");
  await expect(page.getByText("Add dark mode to invoices")).toBeVisible();
  await page.getByRole("button", { name: /account menu/ }).click();
  await page.getByRole("menuitem", { name: "Sign out" }).click();
  await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible();
  await expect(page.getByText("Add dark mode to invoices")).toHaveCount(0);
});

test("a session that ended elsewhere goes to sign in", async ({ page, context, allowed }) => {
  allowed.push(/401/);
  await page.goto("/acme/tasks");
  await expect(page.getByText("Add dark mode to invoices")).toBeVisible();
  await setCookies(context, { mock: "out" });
  await page.getByRole("link", { name: "Agents", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible();
});

test.describe("the desktop app", () => {
  test.beforeEach(({ context }) => setCookies(context, { "mock-mode": "local" }));

  test("has no signing out, password or registration", async ({ page }) => {
    await page.goto("/settings/account");
    await expect(page.getByText("ada@example.com")).toBeVisible();
    await expect(page.locator("body")).not.toContainText(/password|sign out|connected accounts/i);
    for (const path of ["/", "/acme/tasks"]) {
      await page.goto(path);
      await page.getByRole("button", { name: /account menu/ }).click();
      await expect(page.getByRole("menuitem", { name: "Account settings" })).toBeVisible();
      await expect(page.getByRole("menuitem", { name: "Sign out" })).toHaveCount(0);
    }
    await page.getByRole("menuitem", { name: "Server settings" }).click();
    await expect.poll(() => pathOf(page)).toBe("/settings/github-app");
    await expect(page.getByRole("link", { name: "Registration" })).toHaveCount(0);
    await page.goto("/settings/registration");
    await expect.poll(() => pathOf(page)).toBe("/settings/github-app");
    await page.goto("/onboarding");
    await expect(page.getByText("Welcome to ApexBuild")).toBeVisible();
    await expect(page.getByText("Sign out")).toHaveCount(0);
  });
});

test.describe("full access to the computer", () => {
  const listPath = "/api/workspaces/acme/agents";
  const agentPath = `${listPath}/${ids.agent}`;
  const { agents } = fixtures[listPath] as { agents: { id: string; name: string }[] };
  const name = agents.find((agent) => agent.id === ids.agent)!.name;
  const label = "Full access to this computer";

  /** Answers as a server whose agent `ids.agent` has it. */
  const withFullAccess = async (page: Page) => {
    await page.route(`**${listPath}`, (route) =>
      route.fulfill({ json: { agents: agents.map((agent) => ({ ...agent, fullAccess: agent.id === ids.agent })) } })
    );
    await page.route(`**${agentPath}`, (route) =>
      route.request().method() === "GET"
        ? route.fulfill({ json: { agent: { ...agents.find((agent) => agent.id === ids.agent), fullAccess: true } } })
        : route.fulfill({ json: {} })
    );
  };
  const savedBody = (page: Page, method: string) =>
    page
      .waitForRequest((request) => request.method() === method && request.url().includes(listPath))
      .then((request) => request.postDataJSON() as { fullAccess?: boolean });

  test("the desktop app's switch says what it means and is saved", async ({ page, context }) => {
    await setCookies(context, { "mock-mode": "local" });
    await page.goto(`/acme/agents/${ids.agent}`);
    await expect(page.getByRole("heading", { name: "Execution" })).toBeVisible();
    const box = page.getByRole("checkbox", { name: label });
    await expect(box).not.toBeChecked();
    await expect(page.getByText(/works only in its own working folder/)).toBeVisible();
    await expect(page.getByText(/the director, and ApexBuild when it fixes merge conflicts/)).toBeVisible();
    await box.check();
    await expect(page.getByText(/can read, change and delete anything you can/)).toBeVisible();
    await expect(page.getByText(/other agents that may delegate to this one, the director, workflows/)).toBeVisible();
    await expect(page.getByText(/ApexBuild when it fixes merge conflicts by itself.*your oldest worker/)).toBeVisible();
    const saved = savedBody(page, "PATCH");
    await page.getByRole("button", { name: "Save changes" }).click();
    expect((await saved).fullAccess).toBe(true);
  });

  test("a new agent starts without it, and one that has it can lose it", async ({ page, context }) => {
    await setCookies(context, { "mock-mode": "local" });
    await withFullAccess(page);
    await page.goto(`/acme/agents/${ids.agent}`);
    const box = page.getByRole("checkbox", { name: label });
    await expect(box).toBeChecked();
    await box.uncheck();
    const saved = savedBody(page, "PATCH");
    await page.getByRole("button", { name: "Save changes" }).click();
    expect((await saved).fullAccess).toBe(false);
    await page.goto("/acme/agents/new");
    await expect(page.getByRole("checkbox", { name: label })).not.toBeChecked();
  });

  test("only the card of an agent that has it shows the badge", async ({ page, context }) => {
    await setCookies(context, { "mock-mode": "local" });
    await withFullAccess(page);
    await page.goto("/acme/agents");
    await expect(page.getByRole("link", { name })).toContainText("Full access");
    await expect(page.getByText("Full access", { exact: true })).toHaveCount(1);
  });

  test("a server shows and sends none of it", async ({ page }) => {
    await withFullAccess(page);
    await page.goto("/acme/agents");
    await expect(page.getByRole("link", { name })).toBeVisible();
    await expect(page.getByText("Full access", { exact: true })).toHaveCount(0);
    await page.goto(`/acme/agents/${ids.agent}`);
    await expect(page.getByRole("heading", { name: "Runtimes" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Execution" })).toHaveCount(0);
    await expect(page.getByText(label)).toHaveCount(0);
    const saved = savedBody(page, "PATCH");
    await page.getByRole("button", { name: "Save changes" }).click();
    expect("fullAccess" in (await saved)).toBe(false);
  });
});
