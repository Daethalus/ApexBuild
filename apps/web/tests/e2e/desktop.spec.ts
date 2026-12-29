// The desktop app's server (`local` mode): the same work, with its one account.
import { Api, expect, openBrowser, say, script, test, Watch } from "./app.ts";

test.use({ mode: "local" });

test("the setup, the first workspace, an agent, a chat, a task and a workflow", async ({ browser, emptyServer: server }) => {
  const watch = new Watch(server.url);
  const context = await openBrowser(browser, server, watch);
  const page = await context.newPage();
  await page.goto(`/api/auth/local?token=${server.launchToken}`);
  // The first start sets things up: how agents run here is the desktop app's own step.
  await expect(page.getByRole("heading", { name: "Welcome to ApexBuild" })).toBeInViewport();
  await expect(page.getByRole("radio", { name: /^Directly on this computer/ })).toBeChecked();
  await expect(page.getByText("This computer takes runs with these settings.")).toBeVisible();
  await page.getByRole("button", { name: "Add secret" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("option", { name: /OpenCode Go/ }).click();
  await dialog.getByLabel(/key/i).fill("sk-or-made-up-1234");
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect(page.getByRole("region", { name: "Configure a model secret" }).getByText("Configured")).toBeVisible();
  // Left halfway, it is there again at the next start.
  await page.goto(`/api/auth/local?token=${server.launchToken}`);
  await page.getByRole("button", { name: "Continue to dashboard" }).click();
  await expect(page.getByRole("heading", { name: "Overview", level: 1 })).toBeVisible();
  await page.goto(`/api/auth/local?token=${server.launchToken}`);
  await expect(page.getByRole("heading", { name: "Overview", level: 1 })).toBeVisible();
  const api = new Api(context.request, server.url);
  const team = await api.workspace("Home");

  // Agents can run on this machine as soon as its worker has reported.
  await page.goto(`/${team.slug}/agents/new`);
  await page.getByLabel("Name", { exact: true }).fill("Helper");
  await page.getByLabel("Primary runtime").click();
  await page.getByRole("option", { name: "Scripted (test)" }).click();
  await page.getByRole("button", { name: "Create agent" }).click();
  await expect(page).toHaveURL(new RegExp(`/${team.slug}/agents`));

  await page.goto("/sessions");
  await say(page, script({ title: "First chat" }, { tool: "list_agents" }, { reply: "Hello from here." }));
  await expect(page.getByText("Hello from here.", { exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: /First chat/ })).toBeVisible();

  const { task } = await api.post<{ task: { id: string } }>(`/api/workspaces/${team.slug}/tasks`, {
    title: "Tidy up",
    status: "todo",
    description: script({ reply: "Tidied." }),
  });
  await page.goto(`/tasks/${task.id}`);
  await page.getByRole("tab", { name: "Agent" }).click();
  await page.getByRole("button", { name: "Assign to me and start Helper" }).click();
  await expect(page.getByText("Tidied.", { exact: true })).toBeVisible();

  // Its whole server may be asked for one account's settings, and nothing about sign-ups or passwords.
  for (const slug of ["account", "model-secrets", "git-access", "director", "notifications", "archived-sessions", "api-keys", "github-app", "workers"]) {
    await page.goto(`/settings/${slug}`);
    await expect(page.getByRole("heading", { level: 2 }).first()).toBeVisible();
  }
  expect((await context.request.post(`${server.url}/api/auth/register`, {
    headers: { Origin: server.url },
    data: { name: "Eve", email: "eve@example.com", password: "correct-horse-battery" },
  })).ok()).toBe(false);
  expect(watch.problems).toEqual([]);
});
