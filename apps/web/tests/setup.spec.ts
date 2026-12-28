// The welcome setup, and the choice of server the desktop app adds to the app.
import type { Page } from "@playwright/test";

import type { WorkerInfo } from "@apex/protocol/workers";

import { expect, pathOf, setCookies, test } from "./app.ts";
import { workerList } from "./mock/api.ts";

const containers = (page: Page) => page.getByRole("radio", { name: /^Containers/ });
const direct = (page: Page) => page.getByRole("radio", { name: /^Directly on this computer/ });
/** As a person does: the radio itself is hidden, its card is what one clicks. */
const chooseContainers = (page: Page) => page.locator("label").filter({ has: containers(page) }).click();

test.describe("the welcome setup in the desktop app", () => {
  test.beforeEach(({ context }) => setCookies(context, { "mock-mode": "local" }));

  test("asks first where agents run, saves it at once, and is over with the dashboard", async ({ page }) => {
    await page.goto("/onboarding");
    await expect(page.getByRole("heading", { level: 2 })).toHaveText([
      "Where agents run",
      "Configure a model secret",
      "Runtimes and model",
      "Give git access",
    ]);
    await expect(direct(page)).toBeChecked();
    await expect(page.getByText(/agents use the Claude Code or Codex sign-in of this computer, if there is one/)).toBeVisible();

    const saved = page.waitForRequest((request) => request.method() === "PATCH");
    await chooseContainers(page);
    expect((await saved).url()).toContain("/api/workers/local/settings");
    expect((await saved).postDataJSON()).toEqual({ runtime: "container" });
    await expect(page.getByText("This computer is getting the new settings.")).toBeVisible();
    await expect(page.getByText(/Agents in containers need one/)).toBeVisible();

    const done = page.waitForRequest("**/api/account/setup");
    await page.getByRole("button", { name: "Continue to dashboard" }).click();
    expect((await done).method()).toBe("POST");
    await expect.poll(() => pathOf(page)).toBe("/");
  });

  test("says what containers need where there is no engine", async ({ page }) => {
    const all = workerList("local");
    const missing = { available: false, reason: "not found" };
    const worker: WorkerInfo = {
      ...all.workers[0],
      capabilities: { ...all.workers[0].capabilities!, platform: "darwin", docker: missing, podman: missing },
    };
    await page.route("**/api/workers", (route) => route.fulfill({ json: { ...all, workers: [worker] } }));
    await page.goto("/onboarding");
    await expect(page.getByText("Containers need Docker or Podman")).toBeVisible();
    await expect(page.getByText(/Install Docker Desktop or Podman Desktop/)).toBeVisible();
    await expect(containers(page)).toBeDisabled();
    await expect(direct(page)).toBeChecked();
  });

  test("a choice that can't be saved is taken back, with the reason", async ({ page, allowed }) => {
    allowed.push(/400/);
    await page.route("**/api/workers/local/settings", (route) => route.fulfill({ status: 400, json: { error: "Not now." } }));
    await page.goto("/onboarding");
    await chooseContainers(page);
    await expect(page.getByText("Not now.")).toBeVisible();
    await expect(direct(page)).toBeChecked();
  });
});

test("the setup of a server's account doesn't ask where agents run", async ({ page }) => {
  await page.goto("/onboarding");
  await expect(page.getByRole("heading", { level: 2 })).toHaveText([
    "Configure a model secret",
    "Runtimes and model",
    "Give git access",
  ]);
  await expect(page.getByText(/in place of the worker's own credentials/).first()).toBeVisible();
  // Longer than the window, it starts at its top.
  await expect(page.getByRole("heading", { name: "Welcome to ApexBuild" })).toBeInViewport();
});

test("signing in leads to the setup until it is done", async ({ page, context, allowed }) => {
  allowed.push(/401/);
  await setCookies(context, { mock: "out" });
  let setupDone = false;
  await page.route("**/api/auth/login", (route) =>
    route.fulfill({
      json: { user: { setupDone }, hasWorkspace: true },
      headers: { "Set-Cookie": "mock=admin; Path=/" },
    })
  );
  const signIn = async (path: string) => {
    await page.goto(path);
    await page.getByLabel("Email").fill("ada@example.com");
    await page.getByLabel("Password").fill("correct-horse-battery");
    await page.getByRole("button", { name: "Sign in" }).click();
  };
  await signIn("/login");
  await expect.poll(() => pathOf(page)).toBe("/onboarding");
  // Where someone was going comes first.
  await setCookies(context, { mock: "out" });
  await signIn("/login?next=%2Fsettings%2Faccount");
  await expect.poll(() => pathOf(page)).toBe("/settings/account");
  setupDone = true;
  await setCookies(context, { mock: "out" });
  await signIn("/login");
  await expect.poll(() => pathOf(page)).toBe("/");
});

test.describe("the server's GitHub App from the setup", () => {
  test("a server admin creates it there, and GitHub is asked to come back there", async ({ page, allowed }) => {
    allowed.push(/409/);
    await page.route("**/api/github-app", (route) =>
      route.request().method() === "GET"
        ? route.fulfill({ json: { app: null } })
        : route.fulfill({ status: 409, json: { error: "Stopped before GitHub." } })
    );
    await page.goto("/onboarding");
    await page.getByRole("button", { name: "Create it" }).click();
    const dialog = page.getByRole("dialog", { name: "Create the GitHub App" });
    await dialog.getByText("My account").click();
    const sent = page.waitForRequest((request) => request.method() === "POST" && request.url().endsWith("/api/github-app"));
    await dialog.getByRole("button", { name: "Continue to GitHub" }).click();
    expect((await sent).postDataJSON()).toMatchObject({ organization: "", returnTo: "/onboarding" });
    await expect(dialog.getByRole("alert")).toHaveText("Stopped before GitHub.");
    expect(pathOf(page)).toBe("/onboarding");
  });

  test("members are told who can", async ({ page, context }) => {
    await setCookies(context, { mock: "member" });
    await page.route("**/api/github-app", (route) => route.fulfill({ json: { app: null } }));
    await page.goto("/onboarding");
    await expect(page.getByText(/A server admin can create it/)).toBeVisible();
    await expect(page.getByRole("button", { name: "Create it" })).toHaveCount(0);
  });

  test("back from GitHub, the git step is shown with the answer", async ({ page }) => {
    const app = { slug: "apexbuild-ada", name: "ApexBuild Ada", owner: "ada", ownerType: "User", public: true };
    await page.route("**/api/github-app", (route) => route.fulfill({ json: { app } }));
    await page.goto("/onboarding?githubApp=created");
    await expect(page.getByText("Created ApexBuild Ada. Now connect GitHub")).toBeInViewport();
    await expect(page.getByRole("link", { name: "Connect GitHub" })).toHaveAttribute("href", /returnTo=%2Fonboarding/);
    await expect.poll(() => new URL(page.url()).search).toBe("");
  });
});

test.describe("the choice of server", () => {
  /** As the desktop app's preload script does it (\`apps/desktop/src/preload.ts\`). */
  const inDesktopApp = (page: Page, local: boolean) =>
    page.addInitScript((local) => {
      const calls: string[] = [];
      const call = (name: string) => async () => void calls.push(name);
      Object.assign(window, { calls, apexDesktop: { local, useLocal: call("useLocal"), connect: call("connect") } });
    }, local);
  const calls = (page: Page) => page.evaluate(() => (window as unknown as { calls: string[] }).calls);
  const openMenu = (page: Page) => page.getByRole("button", { name: /account menu/ }).click();
  const useLocal = (page: Page) => page.getByRole("menuitemcheckbox", { name: "Use this computer" });
  const connect = (page: Page) => page.getByRole("menuitem", { name: "Connect to a server…" });

  test("is in the user menu of the desktop app, beside signing out", async ({ page }) => {
    await inDesktopApp(page, false);
    await page.goto("/");
    await openMenu(page);
    await expect(page.getByRole("menuitem", { name: "Sign out" })).toBeVisible();
    await expect(useLocal(page)).not.toBeChecked();
    await useLocal(page).click();
    await expect(useLocal(page)).toHaveCount(0);
    await openMenu(page);
    await connect(page).click();
    await expect.poll(() => calls(page)).toEqual(["useLocal", "connect"]);
  });

  test("shows this computer as chosen on its own server", async ({ page, context }) => {
    await setCookies(context, { "mock-mode": "local" });
    await inDesktopApp(page, true);
    await page.goto("/");
    await openMenu(page);
    await expect(useLocal(page)).toBeChecked();
    await expect(connect(page)).toBeVisible();
  });

  test("is on the pages without that menu too", async ({ page, context, allowed }) => {
    allowed.push(/401/);
    await setCookies(context, { mock: "out" });
    await inDesktopApp(page, false);
    await page.goto("/login");
    await page.getByRole("button", { name: "Use this computer" }).click();
    await page.getByRole("button", { name: "Connect to another server" }).click();
    expect(await calls(page)).toEqual(["useLocal", "connect"]);
  });

  test("is nowhere in a browser", async ({ page }) => {
    await page.goto("/");
    await openMenu(page);
    await expect(page.getByRole("menuitem", { name: "Sign out" })).toBeVisible();
    await expect(useLocal(page)).toHaveCount(0);
    await expect(connect(page)).toHaveCount(0);
    await page.goto("/onboarding");
    await expect(page.getByText("Welcome to ApexBuild")).toBeVisible();
    await expect(page.getByRole("button", { name: /Use this computer|Connect to/ })).toHaveCount(0);
  });
});
