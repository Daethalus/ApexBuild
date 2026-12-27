import { expect, ids, pathOf, setCookies, test } from "./app.ts";

/** Every page, with something only its loaded state shows. */
const pages: [path: string, text: string | RegExp][] = [
  ["/", "Overview"],
  ["/knowledge", "Manager / worker knowledge"],
  ["/knowledge/apex-merges", "Merging branches (the merge queue and the merge tools)"],
  ["/sessions", "How can I help you today?"],
  ["/sessions/all", "Compare queue libraries"],
  [`/sessions/${ids.chat}`, /The retry logic is in place/],
  [`/sessions/${ids.subagents}`, /Check the CSV export/],
  [`/sessions/${ids.failed}`, /What does moving to the new payment SDK/],
  [`/sessions/${ids.archived}`, "Restore"],
  [`/sessions/${ids.lab}`, /work stealing beats a global queue/],
  [`/sessions/${ids.director}`, /Webhook retries come first/],
  ["/tasks", "Fix the benchmark's timer"],
  ["/tasks/new", /new task/i],
  [`/tasks/${ids.task}`, /only the scheduler is missing/],
  ["/onboarding", "Welcome to ApexBuild"],
  ["/acme/inbox", "Triage finished"],
  ["/acme/tasks", "Add dark mode to invoices"],
  ["/acme/workflows", "Nightly triage"],
  [`/acme/workflows/${ids.workflow}`, "Tidy up"],
  [`/acme/workflows/${ids.workflow}/runs`, "Nightly triage"],
  [`/acme/workflows/${ids.workflow}/runs/${ids.run}`, "Triage"],
  ["/acme/knowledge", "How we release"],
  ["/acme/knowledge/new", /new article/i],
  ["/acme/knowledge/how-we-release", /Bump the version/],
  ["/acme/agents", "Reviewer"],
  ["/acme/agents/new", "Add fallback"],
  [`/acme/agents/${ids.agent}`, "Add fallback"],
  ["/acme/settings/general", "Payments platform team"],
  ["/acme/settings/repositories", /hello-world/i],
  ["/acme/settings/connectors", "Docs search"],
  ["/acme/settings/environment-variables", "ELEVENLABS_API_KEY"],
  ["/acme/settings/members", "Grace Hopper"],
  ["/settings/account", "ada@example.com"],
  ["/settings/organizations", "Acme Inc"],
  [`/settings/organizations/${ids.organization}`, "Grace Hopper"],
  ["/settings/model-secrets", /API key ••••/],
  ["/settings/git-access", "Git access"],
  ["/settings/director", "Add a fallback"],
  ["/settings/notifications", "Notifications"],
  ["/settings/api-keys", "CI script"],
  ["/settings/archived-sessions", "Old spike"],
  ["/settings/registration", "Registered users (3)"],
  ["/settings/github-app", "GitHub App"],
  ["/settings/workers", "build-box"],
];

for (const [path, text] of pages) {
  test(`opens ${path}`, async ({ page }) => {
    await page.goto(path);
    const shown = page.getByText(text).or(page.locator("input, textarea").filter({ hasText: text }));
    await expect(shown.filter({ visible: true }).first()).toBeVisible();
    await page.waitForLoadState("networkidle");
    expect(pathOf(page)).toBe(path);
    await expect(page).toHaveTitle("ApexBuild");
    // Nothing of a removed feature, and never the old name.
    await expect(page.locator("body")).not.toContainText(
      /ApexAgent|Deployments|Artifacts|Executor\b|Sandbox images?|Shared worker/
    );
  });
}

const redirects: [from: string, to: string][] = [
  ["/acme", "/acme/tasks"],
  ["/settings", "/settings/account"],
  ["/acme/settings", "/acme/settings/general"],
  ["/acme/settings/account", "/settings/account"],
  ["/acme/settings/registration", "/settings/registration"],
  ["/acme/settings/github-app", "/settings/github-app"],
  ["/acme/settings/model-secrets", "/settings/model-secrets"],
  ["/login", "/"],
  ["/login?next=/acme/tasks", "/acme/tasks"],
  ["/login?next=//evil.example", "/"],
  ["/register", "/"],
  ["/invite/live", "/"],
];

for (const [from, to] of redirects) {
  test(`redirects ${from} to ${to}`, async ({ page }) => {
    await page.goto(from);
    await expect.poll(() => pathOf(page)).toBe(to);
  });
}

test("a client's sign-in asks before it connects", async ({ page }) => {
  await page.goto("/oauth/authorize?client_id=abc&state=1");
  await expect(page.getByRole("heading", { name: "Connect Claude Code?" })).toBeVisible();
});

test.describe("not found", () => {
  test.use({ allowed: [/404/] });
  for (const path of [
    "/a/b/c/d",
    "/nope/tasks",
    // Sessions and tasks were in a workspace, the director's apart.
    "/director",
    `/director/${ids.director}`,
    "/acme/sessions",
    `/acme/sessions/${ids.chat}`,
    "/acme/tasks/new",
    `/acme/tasks/${ids.task}`,
    "/acme/settings/archived-sessions",
    "/knowledge/nope",
    "/acme/deployments",
    "/acme/artifacts",
    "/acme/settings/executor",
    "/acme/settings/sandbox-image",
    "/settings/sandbox-images",
  ]) {
    test(path, async ({ page }) => {
      await page.goto(path);
      await expect(page.getByText("This page could not be found.")).toBeVisible();
      await expect(page).toHaveTitle("404: This page could not be found.");
    });
  }

  test("a client's broken sign-in request says why", async ({ page, allowed }) => {
    allowed.push(/400/);
    await page.goto("/oauth/authorize");
    await expect(page.getByText("The request names no client_id.")).toBeVisible();
  });
});

test.describe("signed out", () => {
  // Asking who is signed in answers 401, which the browser logs.
  test.use({ allowed: [/401/] });
  test.beforeEach(({ context }) => setCookies(context, { mock: "out" }));

  for (const path of [
    "/",
    "/sessions",
    `/sessions/${ids.chat}`,
    "/tasks",
    "/tasks/new",
    `/tasks/${ids.task}`,
    "/knowledge",
    "/settings/account",
    "/settings/registration",
    "/settings/organizations",
    "/onboarding",
    "/acme",
    "/acme/tasks",
    "/acme/settings/general",
    "/a/b/c/d",
  ]) {
    test(`${path} goes to sign in`, async ({ page }) => {
      await page.goto(path);
      await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible();
      expect(pathOf(page)).toBe("/login");
    });
  }

  test("sign-up, invites and errors", async ({ page, context }) => {
    await page.goto("/register");
    await expect(page.getByRole("heading", { name: "Create your account" })).toBeVisible();
    await page.goto("/invite/live");
    await expect(page.getByRole("heading", { name: "Join ApexBuild" })).toBeVisible();
    await page.goto("/invite/dead");
    await expect(page.getByRole("heading", { name: "Invite link unavailable" })).toBeVisible();
    await setCookies(context, { "mock-closed": "1" });
    await page.goto("/register?next=/acme/tasks");
    await expect(page.getByRole("alert")).toContainText("Registration is closed");
    expect(new URL(page.url()).searchParams.get("next")).toBe("/acme/tasks");
  });

  test("a client's sign-in comes back after signing in", async ({ page }) => {
    await page.goto("/oauth/authorize?client_id=abc&state=1");
    await page.getByLabel("Email").fill("ada@example.com");
    await page.getByLabel("Password").fill("correct-horse");
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page.getByRole("heading", { name: "Connect Claude Code?" })).toBeVisible();
    expect(new URL(page.url()).searchParams.get("state")).toBe("1");
  });

  test("the desktop app has no form", async ({ page, context }) => {
    await setCookies(context, { "mock-mode": "local" });
    for (const path of ["/", "/register"]) {
      await page.goto(path);
      await expect(page.getByRole("heading", { name: "Reopen ApexBuild" })).toBeVisible();
      await expect(page.locator("form")).toHaveCount(0);
    }
  });
});

test.describe("a member who isn't an admin", () => {
  test.beforeEach(({ context }) => setCookies(context, { mock: "member" }));

  for (const [from, to] of [
    ["/acme/settings/general", "/acme/agents"],
    ["/acme/settings/members", "/acme/agents"],
    ["/acme/settings/connectors", "/acme/agents"],
    ["/settings/registration", "/settings/account"],
    ["/settings/github-app", "/settings/account"],
    ["/acme/settings/repositories", "/acme/settings/repositories"],
  ]) {
    test(`${from} opens ${to}`, async ({ page }) => {
      await page.goto(from);
      await expect.poll(() => pathOf(page)).toBe(to);
    });
  }
});
