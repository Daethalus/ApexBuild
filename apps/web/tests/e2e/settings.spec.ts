import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, writeFile } from "node:fs/promises";
import path from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

// The server's own test doubles.
import { startFakeMcpServer } from "../../../server/tests/helpers/fake-mcp-server.mjs";
import { startFakeOAuthServer } from "../../../server/tests/helpers/fake-oauth-server.mjs";
import { expect, gate, say, script, test } from "./app.ts";
import { GIT_TOKEN, startGitServer } from "./git-server.ts";

const mcpClient = async (url: string, token: string) => {
  const client = new Client({ name: "e2e", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } })
  );
  return client;
};

test("model secrets: add two for a provider, replace one, remove them", async ({ ada: { page } }) => {
  await page.goto("/settings/model-secrets");
  const dialog = page.getByRole("dialog");
  const add = async (key: string, name?: string) => {
    await page.getByRole("button", { name: "Add secret" }).first().click();
    await dialog.getByPlaceholder("Search providers").fill("opencode");
    await dialog.getByRole("option", { name: /OpenCode Go/ }).click();
    await dialog.getByLabel(/key/i).fill(key);
    if (name) await dialog.getByLabel(/^Name/).fill(name);
    await dialog.getByRole("button", { name: "Save" }).click();
  };
  await add("sk-or-first-1234");
  await expect(page.getByText(/••••1234/)).toBeVisible();
  await add("sk-or-other-9999", "Personal");
  await expect(page.getByText(/••••9999/)).toBeVisible();
  await expect(page.getByText(/••••1234/)).toBeVisible();

  await page.getByRole("button", { name: "Edit OpenCode Go API key" }).click();
  await dialog.getByLabel(/key/i).fill("sk-or-second-5678");
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect(page.getByText(/••••5678/)).toBeVisible();
  await expect(page.getByText(/••••1234/)).toHaveCount(0);

  await page.getByText("One after the other").click();
  await page.reload();
  await expect(page.getByRole("radio", { name: /One after the other/ })).toBeChecked();

  for (const name of ["API key", "Personal"]) {
    await page.getByRole("button", { name: `Remove OpenCode Go ${name}` }).click();
    await dialog.getByRole("button", { name: "Remove" }).click();
    await expect(page.getByRole("button", { name: `Remove OpenCode Go ${name}` })).toHaveCount(0);
  }
  await expect(page.getByText("No model secrets yet.")).toBeVisible();
});

test("environment variables: add, refuse a bad name, edit, remove", async ({ ada: { page }, team, allowed }) => {
  await page.goto(`/${team.slug}/settings/environment-variables`);
  await page.getByRole("button", { name: /^Add variable/ }).first().click();
  const dialog = page.getByRole("dialog");
  allowed.push(/environment-variables.* 400$/);
  await dialog.getByLabel("Name").fill("PATH");
  await dialog.getByLabel("Value").fill("/tmp");
  await dialog.getByRole("button", { name: "Add" }).click();
  await expect(dialog.getByRole("alert")).toBeVisible();
  await dialog.getByLabel("Name").fill("SPEECH_API_KEY");
  await dialog.getByLabel("Value").fill("speech-key-value");
  await dialog.getByRole("button", { name: "Add" }).click();
  await expect(page.getByText("SPEECH_API_KEY", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Edit SPEECH_API_KEY" }).click();
  await dialog.getByLabel(/value/i).fill("another-value");
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect(dialog).toHaveCount(0);
  await page.reload();
  await page.getByRole("button", { name: "Remove SPEECH_API_KEY" }).click();
  await dialog.getByRole("button", { name: "Remove" }).click();
  await expect(page.getByText("SPEECH_API_KEY", { exact: true })).toHaveCount(0);
});

test("connectors: an API key, then a run uses its tool", async ({ ada: { page, api }, team }) => {
  const mcp = await startFakeMcpServer({ authorize: (req) => req.headers.authorization === "Bearer mcp-secret" });
  try {
    await api.agent(team.slug, "Lead");
    await page.goto(`/${team.slug}/settings/connectors`);
    await page.getByRole("button", { name: "Add connector" }).first().click();
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel("Name", { exact: true }).fill("Tracker");
    await dialog.getByLabel("Server URL").fill(mcp.url);
    await dialog.getByRole("combobox", { name: "Authentication" }).click();
    await page.getByRole("option", { name: /bearer/i }).click();
    await dialog.getByLabel(/token/i).fill("wrong");
    await dialog.getByRole("button", { name: /^(Add|Save)/ }).last().click();
    const card = page.getByRole("listitem").filter({ hasText: "Tracker" });
    await expect(card).toContainText(/401|refused|credential/i);

    await card.getByRole("button", { name: "Edit Tracker" }).click();
    await dialog.getByLabel(/token/i).fill("mcp-secret");
    await dialog.getByRole("button", { name: /^(Add|Save)/ }).last().click();
    await expect(card).toContainText("fake-mcp 1.2.3");
    await card.getByRole("button", { name: /tools on/ }).click();
    await card.getByLabel("Let agents use delete_everything").click();
    await expect(card.getByRole("button", { name: /8 of 9 tools on/ })).toBeVisible();

    await page.goto("/sessions");
    await say(page, script({ tool: "tracker__echo", input: { text: "hello there" } }, { reply: "Asked it." }));
    await expect(page.getByText("Asked it.", { exact: true })).toBeVisible();
    expect(mcp.state.calls).toEqual([expect.objectContaining({ tool: "echo", args: { text: "hello there" } })]);

    await page.goto(`/${team.slug}/settings/connectors`);
    await page.getByRole("button", { name: "Remove Tracker" }).click();
    await dialog.getByRole("button", { name: "Remove" }).click();
    await expect(page.getByText("No connectors yet")).toBeVisible();
  } finally {
    await mcp.close();
  }
});

test("connectors: sign in with OAuth", async ({ ada: { page }, team, allowed }) => {
  const mcp = await startFakeOAuthServer();
  // The browser goes through the other server's sign-in page.
  allowed.push(new RegExp(`^other host: ${mcp.base}/`));
  try {
    await page.goto(`/${team.slug}/settings/connectors`);
    await page.getByRole("button", { name: "Add connector" }).first().click();
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel("Name", { exact: true }).fill("Notes");
    await dialog.getByLabel("Server URL").fill(mcp.url);
    await dialog.getByRole("combobox", { name: "Authentication" }).click();
    await page.getByRole("option", { name: /^OAuth/ }).first().click();
    await dialog.getByRole("button", { name: /^(Add|Save)/ }).last().click();
    const card = page.getByRole("listitem").filter({ hasText: "Notes" });
    await expect(card).toContainText("signed in by Ada Lovelace", { timeout: 20_000 });
    await expect(page).toHaveURL(new RegExp(`/${team.slug}/settings/connectors`));
  } finally {
    await mcp.close();
  }
});

test("repositories: add with a token, a run clones, commits and pushes", async ({ ada: { page, api }, team, server, allowed }) => {
  const host = await startGitServer();
  const written = gate(server);
  try {
    await api.agent(team.slug, "Lead");
    await page.goto(`/${team.slug}/settings/repositories`);
    await expect(page.getByText("You have no git access yet.")).toBeVisible();
    await page.getByRole("link", { name: "Connect GitHub or add a token" }).click();
    await page.getByRole("button", { name: /token/i }).first().click();
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel("Name", { exact: true }).fill("Local host");
    await dialog.getByLabel("Host").fill(host.host);
    await dialog.getByLabel("User name").fill("ada");
    await dialog.getByLabel("Token").fill(GIT_TOKEN);
    await dialog.getByRole("button", { name: "Save" }).click();
    await expect(page.getByText("Added the access token Local host.")).toBeVisible();

    await page.goto(`/${team.slug}/settings/repositories`);
    await page.getByRole("button", { name: "Add repository" }).click();
    await dialog.getByLabel("HTTPS URL").fill(host.url);
    await dialog.getByLabel("Description").fill("The web app.");
    await dialog.getByRole("button", { name: "Save" }).click();
    await expect(page.getByText("Your access: Local host")).toBeVisible();
    await expect(page.getByText(/default branch main/)).toBeVisible();

    await page.goto("/sessions");
    await say(
      page,
      script(
        { tool: "clone_repository", input: { repository: "web" } },
        written.step,
        { tool: "push_repository", input: { repository: "web", message: "Say hello" } },
        { reply: "Pushed it." }
      )
    );
    // The scripted agent writes no files: do it in its clone while it waits.
    let clone = "";
    await expect
      .poll(async () => {
        const files = await readdir(server.dataDir, { recursive: true });
        clone = files.find((file) => /sandboxes\/.*\/web\/README\.md$/.test(file)) ?? "";
        return clone;
      })
      .not.toBe("");
    await writeFile(path.join(server.dataDir, path.dirname(clone), "HELLO.md"), "Hello\n");
    await written.open();
    await expect(page.getByText("Pushed it.", { exact: true })).toBeVisible();

    const branch = host.git("for-each-ref", "--format=%(refname:short)", "refs/heads/apex/");
    expect(branch).toMatch(/^apex\/[0-9a-f]{8}$/);
    expect(host.git("log", "-1", "--format=%s", branch)).toBe("Say hello");
    expect(host.git("show", `${branch}:HELLO.md`)).toBe("Hello");
    expect(host.git("log", "--format=%s", "main")).toBe("First commit");
    // The session's panel shows the branch; its commit has reached the host.
    const repository = page.getByRole("complementary", { name: "Session details" });
    await expect(repository).toContainText("web");
    await expect(repository).toContainText(branch);
    // Only GitHub has pull requests here; the panel says so for another host.
    allowed.push(/^POST .*pull-request.* 4\d\d$/);
    await repository.getByRole("button", { name: "Create pull request" }).click();
    await expect(repository.getByText(/github\.com|GitHub/)).toBeVisible();
    expect(existsSync(path.join(server.dataDir, clone))).toBe(false);
  } finally {
    await host.close();
  }
});

test("API keys: a script and an MCP client act as the person", async ({ ada: { page }, team, server, playwright }) => {
  await page.goto("/settings/api-keys");
  await page.getByLabel("Name", { exact: true }).fill("Laptop");
  await page.getByRole("button", { name: "Create key" }).click();
  const key = await page.getByRole("dialog").getByLabel("API key", { exact: true }).inputValue();
  expect(key).toMatch(/^apex_/);
  await page.getByRole("dialog").getByRole("button", { name: "Done" }).click();

  const url = await page.getByLabel("MCP server URL", { exact: true }).inputValue();
  expect(url).toBe(`${server.url}/mcp`);
  const client = await mcpClient(url, key);
  const { tools } = await client.listTools();
  expect(tools.length).toBeGreaterThan(20);
  const answer = await client.callTool({ name: "list_workspaces", arguments: {} });
  expect(JSON.stringify(answer.content)).toContain(team.slug);
  await client.callTool({ name: "create_task", arguments: { workspace: team.slug, title: "From my laptop" } });
  await client.close();
  const script = await playwright.request.newContext({ extraHTTPHeaders: { Authorization: `Bearer ${key}` } });
  const { tasks } = await (await script.get(`${server.url}/api/workspaces/${team.slug}/tasks`)).json();
  expect(tasks).toEqual([expect.objectContaining({ title: "From my laptop" })]);

  await page.getByRole("button", { name: "Revoke" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Revoke key" }).click();
  await expect(page.getByText(/revoked/i).first()).toBeVisible();
  expect((await script.get(`${server.url}/api/workspaces`)).status()).toBe(401);
  await script.dispose();
});

test("connected apps: an MCP client signs in through the browser", async ({ ada, person, server, request, allowed }) => {
  const redirect = "http://localhost:45454/callback";
  const json = async (url: string, data: Record<string, unknown>) =>
    (await request.post(`${server.url}${url}`, { data })).json();
  const client = await json("/api/oauth/register", {
    client_name: "Editor",
    redirect_uris: [redirect],
    token_endpoint_auth_method: "none",
  });
  const verifier = randomBytes(32).toString("base64url");
  const query = new URLSearchParams({
    response_type: "code",
    client_id: client.client_id,
    redirect_uri: redirect,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    resource: `${server.url}/mcp`,
    state: "s1",
  });
  allowed.push(/^other host: http:\/\/localhost:45454\//);
  const { page } = ada;
  await page.route(`${redirect}**`, (route) => route.fulfill({ body: "Back in the editor." }));
  await page.goto(`/oauth/authorize?${query}`);
  await expect(page.getByText("Editor").first()).toBeVisible();
  await page.getByRole("button", { name: /^Allow/ }).click();
  await expect(page.getByText("Back in the editor.")).toBeVisible();
  const code = new URL(page.url()).searchParams.get("code")!;
  const form = { grant_type: "authorization_code", client_id: client.client_id, code, code_verifier: verifier, redirect_uri: redirect, resource: `${server.url}/mcp` };
  const token = await (await request.post(`${server.url}/api/oauth/token`, { form })).json();
  const mcp = await mcpClient(`${server.url}/mcp`, token.access_token);
  expect((await mcp.listTools()).tools.length).toBeGreaterThan(20);
  await mcp.close();

  await page.goto("/settings/api-keys");
  await expect(page.getByText("Connected apps (1)")).toBeVisible();
  await page.getByRole("button", { name: "Disconnect" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Disconnect" }).click();
  await expect(page.getByText("No app is signed in to your account.")).toBeVisible();
  await expect(mcpClient(`${server.url}/mcp`, token.access_token)).rejects.toThrow();

  // Signed out, the same link asks for a sign-in first; a bad one says so.
  allowed.push(/^GET \/api\/auth\/me 401$/);
  const visitor = await person("Visitor");
  await visitor.context.clearCookies();
  await visitor.page.goto(`/oauth/authorize?${query}`);
  await expect(visitor.page).toHaveURL(/\/login\?/);
  allowed.push(/\/api\/oauth\/authorize\?.* 400$/);
  query.set("client_id", "7b7a2a35-7b06-4b3a-a4f5-000000000000");
  await page.goto(`/oauth/authorize?${query}`);
  await expect(page.getByRole("button", { name: /^Allow/ })).toHaveCount(0);
  await expect(page.getByRole("heading").first()).toBeVisible();
});

test("every settings page opens", async ({ ada: { page }, team, server, browser, watch }) => {
  const sections = [
    ["general", "General"],
    ["repositories", "Repositories"],
    ["connectors", "Connectors"],
    ["environment-variables", "Environment variables"],
    ["image", "Image"],
    ["members", "Members"],
  ];
  const personal = [
    ["account", "Account"],
    ["organizations", "Organizations"],
    ["model-secrets", "Model secrets"],
    ["git-access", "Git access"],
    ["director", "Director"],
    ["notifications", "Notifications"],
    ["archived-sessions", "Archived sessions"],
    ["api-keys", "API keys"],
  ];
  for (const [slug, title] of sections) {
    await page.goto(`/${team.slug}/settings/${slug}`);
    await expect(page.getByRole("heading", { name: title, exact: true, level: 2 })).toBeVisible();
  }
  for (const [slug, title] of personal) {
    await page.goto(`/settings/${slug}`);
    await expect(page.getByRole("heading", { name: title, exact: true, level: 2 })).toBeVisible();
  }
  const admin = await browser.newContext({ baseURL: server.url });
  watch.add(admin);
  await admin.request.post(`${server.url}/api/auth/login`, {
    headers: { Origin: server.url },
    data: { email: "admin@example.com", password: "correct-horse-battery" },
  });
  const adminPage = await admin.newPage();
  for (const [slug, title] of [["registration", "Registration"], ["github-app", "GitHub App"], ["workers", "Workers"]]) {
    await adminPage.goto(`/settings/${slug}`);
    await expect(adminPage.getByRole("heading", { name: title, exact: true, level: 2 })).toBeVisible();
  }
  await admin.close();
});
