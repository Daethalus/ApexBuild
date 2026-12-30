import { expect, ids, pathOf, setCookies, test } from "./app.ts";

/** Every page, with something only its loaded state shows and what the browser's tab says. */
const pages: [path: string, text: string | RegExp, tab: string][] = [
  ["/", "Overview", "Overview"],
  ["/inbox", "Triage finished", "Inbox"],
  ["/knowledge", "Manager / worker knowledge", "Knowledge"],
  ["/knowledge/apex-merges", "Merging branches (the merge queue and the merge tools)", "Merging branches (the merge queue and the merge tools)"],
  ["/sessions", "How can I help you today?", "New session"],
  ["/sessions/all", "Compare queue libraries", "All sessions"],
  [`/sessions/${ids.chat}`, /The retry logic is in place/, "Retry failed webhook deliveries"],
  [`/sessions/${ids.subagents}`, /Check the CSV export/, "Audit the invoice exports"],
  [`/sessions/${ids.failed}`, /What does moving to the new payment SDK/, "Plan the SDK upgrade"],
  [`/sessions/${ids.archived}`, "Restore", "Old spike"],
  [`/sessions/${ids.lab}`, /work stealing beats a global queue/, "Summarize the scheduling papers"],
  [`/sessions/${ids.director}`, /Webhook retries come first/, "What is Acme working on?"],
  ["/tasks", "Fix the benchmark's timer", "Tasks"],
  ["/tasks/new", /new task/i, "New task"],
  [`/tasks/${ids.task}`, /only the scheduler is missing/, "#1 Retry failed webhook deliveries"],
  ["/onboarding", "Welcome to ApexBuild", "Welcome"],
  ["/acme/tasks", "Add dark mode to invoices", "Tasks · Acme"],
  ["/acme/workflows", "Nightly triage", "Workflows · Acme"],
  [`/acme/workflows/${ids.workflow}`, "Tidy up", "Nightly triage · Acme"],
  [`/acme/workflows/${ids.workflow}/runs`, "Nightly triage", "Runs of Nightly triage · Acme"],
  [`/acme/workflows/${ids.workflow}/runs/${ids.run}`, "Triage", "Workflow run · Acme"],
  ["/acme/knowledge", "How we release", "Knowledge · Acme"],
  ["/acme/knowledge/new", /new article/i, "New article · Acme"],
  ["/acme/knowledge/how-we-release", /Bump the version/, "How we release · Acme"],
  ["/acme/agents", "Reviewer", "Agents · Acme"],
  ["/acme/agents/new", "Add fallback", "New agent · Acme"],
  [`/acme/agents/${ids.agent}`, "Add fallback", "Lead · Acme"],
  ["/acme/general", "Payments platform team", "General · Acme"],
  ["/acme/repositories", /hello-world/i, "Repositories · Acme"],
  ["/acme/connectors", "Docs search", "Connectors · Acme"],
  ["/acme/environment-variables", "ELEVENLABS_API_KEY", "Environment variables · Acme"],
  ["/acme/image", "From a registry", "Image · Acme"],
  ["/acme/members", "Grace Hopper", "Members · Acme"],
  ["/settings/account", "ada@example.com", "Settings"],
  ["/settings/organizations", "Acme Inc", "Settings"],
  [`/settings/organizations/${ids.organization}`, "Grace Hopper", "Settings"],
  ["/settings/model-secrets", /API key ••••/, "Settings"],
  ["/settings/git-access", "Git access", "Settings"],
  ["/settings/director", "Add a fallback", "Settings"],
  ["/settings/notifications", "Notifications", "Settings"],
  ["/settings/api-keys", "CI script", "Settings"],
  ["/settings/archived-sessions", "Old spike", "Settings"],
  ["/settings/registration", "Registered users (3)", "Server settings"],
  ["/settings/github-app", "GitHub App", "Server settings"],
  ["/settings/workers", "build-box", "Server settings"],
  ["/settings/workers/local", "12 sessions, 4.2 GB", "Server settings"],
  ["/settings/workers/build-box", /hasn.t connected yet/, "Server settings"],
  ["/settings/updates", "Same version as the server", "Server settings"],
];

for (const [path, text, tab] of pages) {
  test(`opens ${path}`, async ({ page }) => {
    await page.goto(path);
    const shown = page.getByText(text).or(page.locator("input, textarea").filter({ hasText: text }));
    await expect(shown.filter({ visible: true }).first()).toBeVisible();
    await page.waitForLoadState("networkidle");
    expect(pathOf(page)).toBe(path);
    await expect(page).toHaveTitle(`${tab} · ApexBuild`);
    // Nothing of a removed feature, and never the old name.
    await expect(page.locator("body")).not.toContainText(
      /ApexAgent|Deployments|Artifacts|Executor\b|Sandbox images?|Shared worker/
    );
  });
}

/** Pages in the app's frame with hidden labels or inputs far down. The window is short, so that they are below it. */
for (const path of ["/sessions/all", "/acme/general", "/acme/image", `/acme/agents/${ids.agent}`]) {
  test(`only the content of ${path} scrolls, not the document`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 420 });
    await page.goto(path);
    await page.waitForLoadState("networkidle");
    const heights = await page.evaluate(() => ({
      document: document.documentElement.scrollHeight - document.documentElement.clientHeight,
      content: [...document.querySelectorAll("main .overflow-y-auto")].some((e) => e.scrollHeight > e.clientHeight),
    }));
    expect(heights).toEqual({ document: 0, content: true });
  });
}

const redirects: [from: string, to: string][] = [
  ["/acme", "/acme/tasks"],
  ["/settings", "/settings/account"],
  ["/acme/settings", "/acme/general"],
  ["/acme/settings/general", "/acme/general"],
  ["/acme/settings/repositories", "/acme/repositories"],
  ["/acme/settings/connectors", "/acme/connectors"],
  ["/acme/settings/environment-variables", "/acme/environment-variables"],
  ["/acme/settings/image", "/acme/image"],
  ["/acme/settings/members", "/acme/members"],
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
    // Sessions, tasks and the inbox were in a workspace, the director's apart.
    "/director",
    `/director/${ids.director}`,
    "/acme/inbox",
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
      await expect(page).toHaveTitle("Page not found · ApexBuild");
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
    "/acme/general",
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
    ["/acme/general", "/acme/agents"],
    ["/acme/members", "/acme/agents"],
    ["/acme/connectors", "/acme/agents"],
    ["/settings/registration", "/settings/account"],
    ["/settings/github-app", "/settings/account"],
    ["/settings/workers", "/settings/account"],
    ["/settings/workers/local", "/settings/account"],
    ["/acme/image", "/acme/image"],
    ["/acme/repositories", "/acme/repositories"],
  ]) {
    test(`${from} opens ${to}`, async ({ page }) => {
      await page.goto(from);
      await expect.poll(() => pathOf(page)).toBe(to);
    });
  }
});
