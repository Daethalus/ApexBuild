// The way in: the first account, invites, roles, and the desktop app's own account.
import { expect, openBrowser, PASSWORD, pathOf, test, Watch } from "./app.ts";

test.describe("an empty server", () => {
  test("the first account becomes admin, closes registration and invites a second person", async ({
    browser,
    emptyServer: server,
  }) => {
    const watch = new Watch(server.url);
    const ada = await (await openBrowser(browser, server, watch)).newPage();
    // Signed out, `GET /api/auth/me` says so.
    watch.allowed.push(/^GET \/api\/(auth\/me|overview) 401$/);

    await ada.goto("/");
    await expect(ada).toHaveURL(/\/login$/);
    await ada.getByRole("link", { name: "Create an account" }).click();
    await expect(ada.getByRole("heading", { name: "Create your account" })).toBeVisible();
    await ada.getByLabel("Name").fill("Ada Lovelace");
    await ada.getByLabel("Email").fill("ada@example.com");
    await ada.getByLabel("Password").fill(PASSWORD);
    await ada.getByRole("button", { name: "Create account" }).click();

    await expect(ada.getByRole("heading", { name: "Welcome to ApexBuild" })).toBeVisible();
    // The director has a runtime from the start; the model secret and git access are missing.
    await expect(ada.getByText("Not set up yet")).toHaveCount(2);
    await ada.getByRole("button", { name: "Continue to dashboard" }).click();
    await expect(ada.getByRole("heading", { name: "Overview", level: 1 })).toBeVisible();
    expect(pathOf(ada)).toBe("/");

    // Registration closed behind the first account.
    const eve = await (await openBrowser(browser, server, watch)).newPage();
    await eve.goto("/login");
    await expect(eve.getByRole("button", { name: "Sign in" })).toBeVisible();
    await expect(eve.getByRole("link", { name: "Create an account" })).toHaveCount(0);
    await eve.goto("/register");
    await expect(eve.getByRole("alert")).toContainText("Registration is closed on this server");

    // The admin invites someone.
    await ada.getByRole("button", { name: /account menu/ }).click();
    await ada.getByRole("menuitem", { name: "Server settings" }).click();
    await expect(ada).toHaveURL(/\/settings\/registration$/);
    await expect(ada.getByText("Closed", { exact: true })).toBeVisible();
    await ada.getByRole("button", { name: "Create invite link" }).click();
    const link = await ada.getByLabel("Invite link", { exact: true }).inputValue();
    expect(link).toMatch(new RegExp(`^${server.url}/invite/`));
    await ada.getByRole("button", { name: "Done" }).click();
    await expect(ada.getByText("Anyone with the link")).toBeVisible();

    await eve.goto(link);
    await expect(eve.getByText("Ada Lovelace invited you to create an account on this server.")).toBeVisible();
    await eve.getByRole("link", { name: "Create an account" }).click();
    await eve.getByLabel("Name").fill("Eve Online");
    await eve.getByLabel("Email").fill("eve@example.com");
    await eve.getByLabel("Password").fill(PASSWORD);
    await eve.getByRole("button", { name: "Create account" }).click();
    await expect(eve.getByRole("heading", { name: "Welcome to ApexBuild" })).toBeVisible();

    // The link worked once.
    const mallory = await (await openBrowser(browser, server, watch)).newPage();
    await mallory.goto(link);
    await expect(mallory.getByRole("heading", { name: "Invite link unavailable" })).toBeVisible();

    // Eve is no server admin.
    await eve.goto("/settings/registration");
    await expect(eve).toHaveURL(/\/settings\/account$/);
    await eve.goto("/");
    await eve.getByRole("button", { name: /account menu/ }).click();
    await expect(eve.getByRole("menuitem", { name: "Sign out" })).toBeVisible();
    await expect(eve.getByRole("menuitem", { name: "Server settings" })).toHaveCount(0);

    // Until Ada makes her one.
    await ada.reload();
    await expect(ada.getByRole("heading", { name: "Registered users (2)" })).toBeVisible();
    await ada.getByRole("button", { name: "Make Eve Online a server admin" }).click();
    await expect(ada.getByText("Eve Online is now a server admin.")).toBeVisible();
    await eve.goto("/settings/registration");
    await expect(eve.getByRole("heading", { name: "Registered users (2)" })).toBeVisible();

    // An admin opens registration again, and closes it.
    await ada.getByRole("button", { name: "Open registration" }).click();
    await expect(ada.getByText("Anyone who can reach this server can create an account.")).toBeVisible();
    await mallory.goto("/login");
    await expect(mallory.getByRole("link", { name: "Create an account" })).toBeVisible();
    await ada.getByRole("button", { name: "Close registration" }).click();
    await expect(ada.getByText("Closed", { exact: true })).toBeVisible();
    await mallory.reload();
    await expect(mallory.getByRole("button", { name: "Sign in" })).toBeVisible();
    await expect(mallory.getByRole("link", { name: "Create an account" })).toHaveCount(0);

    // Deleting an account signs it out everywhere.
    await ada.getByRole("button", { name: "Delete Eve Online" }).click();
    await ada.getByRole("button", { name: "Delete account" }).click();
    await expect(ada.getByText("Eve Online’s account was deleted.")).toBeVisible();
    await eve.goto("/");
    await expect(eve).toHaveURL(/\/login$/);
    expect(watch.problems).toEqual([]);
  });
});

test.describe("the desktop app", () => {
  test.use({ mode: "local" });

  test("signs its one account in, without a password or a way out", async ({ browser, emptyServer: server }) => {
    const watch = new Watch(server.url);
    const page = await (await openBrowser(browser, server, watch)).newPage();
    watch.allowed.push(/^GET \/api\/auth\/me 401$/, /^GET \/api\/auth\/local\?token=wrong 403$/, /^GET \/api\/overview 401$/);

    await page.goto("/");
    await expect(page.getByRole("heading", { name: "Reopen ApexBuild" })).toBeVisible();
    expect((await page.goto("/api/auth/local?token=wrong"))?.status()).toBe(403);

    await page.goto(`/api/auth/local?token=${server.launchToken}`);
    await expect(page).toHaveURL(/\/onboarding$/);
    await expect(page.getByRole("button", { name: "Sign out" })).toHaveCount(0);
    await page.getByRole("button", { name: "Continue to dashboard" }).click();
    await expect(page.getByRole("heading", { name: "Overview", level: 1 })).toBeVisible();
    await page.getByRole("button", { name: /account menu/ }).click();
    await expect(page.getByRole("menuitem", { name: "Server settings" })).toBeVisible();
    await expect(page.getByRole("menuitem", { name: "Sign out" })).toHaveCount(0);
    await page.getByRole("menuitem", { name: "Server settings" }).click();
    await expect(page).toHaveURL(/\/settings\/github-app$/);
    await expect(page.getByRole("link", { name: "Registration" })).toHaveCount(0);
    await page.goto("/settings/registration");
    await expect(page).toHaveURL(/\/settings\/github-app$/);
    await page.goto("/settings/account");
    await expect(page.getByText("Your profile on this computer.")).toBeVisible();
    await expect(page.getByLabel("Current password")).toHaveCount(0);
    expect(watch.problems).toEqual([]);
  });
});

test("signing in, a wrong password, changing it and signing out", async ({ ada, person, allowed }) => {
  const { page } = ada;
  await page.goto("/settings/account");
  const other = await person("Other Browser");
  await other.context.clearCookies();
  allowed.push(/^GET \/api\/(auth\/me|overview) 401$/, /^POST \/api\/auth\/login 401$/);

  await other.page.goto(`/login?next=${encodeURIComponent("/settings/account")}`);
  await other.page.getByLabel("Email").fill(ada.email);
  await other.page.getByLabel("Password").fill("not-the-password");
  await other.page.getByRole("button", { name: "Sign in" }).click();
  await expect(other.page.getByRole("alert")).toBeVisible();
  await other.page.getByLabel("Password").fill(PASSWORD);
  await other.page.getByRole("button", { name: "Sign in" }).click();
  await expect(other.page).toHaveURL(/\/settings\/account$/);

  // A new password signs the other browser out.
  await page.getByLabel("Current password").fill(PASSWORD);
  await page.getByLabel("New password", { exact: true }).fill("another-horse-battery");
  await page.getByLabel("Confirm new password").fill("another-horse-battery");
  await page.getByRole("button", { name: "Change password" }).click();
  await expect(page.getByText("Password changed. Other sessions were signed out.")).toBeVisible();
  await other.page.reload();
  await expect(other.page).toHaveURL(/\/login$/);

  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page).toHaveURL(/\/login$/);
  await page.goto("/settings/account");
  await expect(page).toHaveURL(/\/login$/);
});
