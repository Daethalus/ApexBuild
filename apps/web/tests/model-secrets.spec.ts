import type { Page } from "@playwright/test";

import { expect, test } from "./app.ts";
import { fixtures } from "./mock/api.ts";

const window = (id: string, label: string, percent: number) => ({
  id,
  label,
  percent,
  resetsAt: "2199-01-01T00:00:00Z",
  limited: percent >= 100,
});
const usage = (provider: string, name: string, rest: object) => ({
  provider,
  name,
  state: "ok",
  source: "secret",
  plan: "Claude subscription",
  windows: [],
  message: null,
  checkedAt: new Date().toISOString(),
  ...rest,
});
const secret = (label: string) => ({ id: label, name: "CLAUDE_CODE_OAUTH_TOKEN", label });
const others = [
  usage("opencode-go", "OpenCode Go", { plan: "Go subscription", windows: [window("rolling", "5-hour", 12)] }),
  usage("openai", "Codex", { state: "not-configured", plan: null, message: "Add a ChatGPT sign-in." }),
];

const answer = (page: Page, claude: object[]) =>
  page.route("**/api/account/model-usage*", (route) => route.fulfill({ json: { providers: [...claude, ...others] } }));

test("a provider's icon shows the average of its secrets, and its details each of them", async ({ page }) => {
  await answer(page, [
    usage("anthropic", "Claude", {
      secret: secret("Work"),
      windows: [window("five_hour", "5-hour", 100), window("seven_day", "Weekly", 40)],
    }),
    usage("anthropic", "Claude", { secret: secret("Personal"), windows: [window("five_hour", "5-hour", 20)] }),
    usage("anthropic", "Claude", { secret: secret("Old"), state: "error", message: "Anthropic rejected it." }),
    usage("anthropic", "Claude", {
      secret: secret("Spare key"),
      state: "no-limits",
      plan: "API key",
      message: "Runs bill your Anthropic API account per token.",
    }),
  ]);
  await page.goto("/sessions");
  const icons = page.getByRole("group", { name: "Model usage" });
  await expect(icons.getByRole("button")).toHaveCount(3);
  await icons.getByRole("button", { name: "Claude: 60% used on average across 2 plans. Show details" }).click();

  const details = page.getByRole("dialog");
  await expect(details.getByText("60% used on average")).toBeVisible();
  const each = details.getByRole("list", { name: "Claude model secrets" }).locator("> li");
  await expect(each).toHaveCount(4);
  await expect(each.nth(0)).toContainText("Work");
  await expect(each.nth(0).getByRole("meter", { name: "5-hour limit" })).toHaveAttribute("aria-valuenow", "100");
  await expect(each.nth(0)).toContainText("Limit reached");
  await expect(each.nth(1).getByRole("meter")).toHaveAttribute("aria-valuenow", "20");
  await expect(each.nth(2)).toContainText("Anthropic rejected it.");
  await expect(each.nth(3)).toContainText("API key");
});

test("a Vercel Token Pass has an icon once there is a secret for it", async ({ page }) => {
  let pass = usage("vercel-token-pass", "Vercel Token Pass", { state: "not-configured", plan: null });
  await page.route("**/api/account/model-usage*", (route) =>
    route.fulfill({ json: { providers: [usage("anthropic", "Claude", { windows: [window("seven_day", "Weekly", 100)] }), ...others, pass] } })
  );
  await page.goto("/sessions");
  const icons = page.getByRole("group", { name: "Model usage" }).getByRole("button");
  await expect(icons.first()).toContainText("100%");
  await expect(icons).toHaveCount(3);

  pass = usage("vercel-token-pass", "Vercel Token Pass", {
    plan: "Token Pass",
    windows: [window("window", "5-hour", 0), window("monthly", "Monthly", 25)],
  });
  await page.reload();
  await expect(icons).toHaveCount(4);
  await icons.last().click();
  await expect(page.getByRole("dialog")).toContainText("Token Pass");
  await expect(page.getByRole("dialog").getByRole("meter", { name: "Monthly limit" })).toHaveAttribute("aria-valuenow", "25");
});

test("with one secret the icon shows its tightest limit, as ever", async ({ page }) => {
  await answer(page, [
    usage("anthropic", "Claude", {
      secret: secret("Work"),
      windows: [window("five_hour", "5-hour", 30), window("seven_day", "Weekly", 45)],
    }),
  ]);
  await page.goto("/sessions");
  await page.getByRole("button", { name: "Claude: 45% of the weekly limit used. Show details" }).click();
  await expect(page.getByRole("dialog").getByRole("meter")).toHaveCount(2);
  await expect(page.getByRole("dialog").getByText("on average")).toHaveCount(0);
});

test("a second secret of a provider is added next to the first", async ({ page }) => {
  const list = structuredClone(fixtures["/api/account/model-secrets"]) as { secrets: object[]; strategy: string };
  const sent: { method: string; body: Record<string, unknown> }[] = [];
  await page.route("**/api/account/model-secrets", async (route) => {
    const method = route.request().method();
    if (method === "GET") return route.fulfill({ json: list });
    const body = route.request().postDataJSON();
    sent.push({ method, body });
    if (method === "PATCH") return route.fulfill({ json: body });
    const added = { id: "second", name: body.name, label: body.label, hint: "2222", readable: true, updatedAt: new Date().toISOString() };
    list.secrets.push(added);
    return route.fulfill({ status: 201, json: { secret: added } });
  });
  await page.goto("/settings/model-secrets");
  const secrets = page.getByRole("list", { name: "Anthropic secrets" }).getByRole("listitem");
  await expect(secrets).toHaveCount(1);

  await page.getByRole("button", { name: "Add secret" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("option", { name: /Anthropic.*1 added/ }).click();
  await expect(dialog.getByRole("heading")).toHaveText("Add a secret for Anthropic");
  await dialog.getByText("API key", { exact: true }).first().click();
  await dialog.getByLabel("API key", { exact: true }).last().fill("sk-ant-api03-2222");
  await dialog.getByLabel(/^Name/).fill("Personal");
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect(secrets).toHaveCount(2);
  await expect(secrets.nth(1)).toContainText("Personal");
  expect(sent).toEqual([
    { method: "POST", body: { name: "ANTHROPIC_API_KEY", value: "sk-ant-api03-2222", label: "Personal" } },
  ]);

  await expect(page.getByRole("radio", { name: /Round robin/ })).toBeChecked();
  await page.getByText("One after the other").click();
  await expect(page.getByRole("radio", { name: /One after the other/ })).toBeChecked();
  expect(sent.at(-1)).toEqual({ method: "PATCH", body: { strategy: "in-order" } });
});

test("an agent's provider list has each provider once", async ({ page }) => {
  await page.goto("/acme/agents/new");
  await page.getByRole("combobox", { name: /provider/i }).first().click();
  await expect(page.getByRole("option").first()).toBeVisible();
  const names = await page.getByRole("option").allTextContents();
  expect(new Set(names).size).toBe(names.length);
});

test("an OpenAI-compatible API is added with its own URL, and its models are waited for", async ({ page }) => {
  const list = structuredClone(fixtures["/api/account/model-secrets"]) as { secrets: Record<string, unknown>[] };
  const sent: { method: string; body: Record<string, unknown> }[] = [];
  let loads = 0;
  await page.route("**/api/account/model-secrets", async (route) => {
    if (route.request().method() === "GET") {
      const own = list.secrets.find(({ id }) => id === "own");
      // The model check takes a moment.
      if (own && ++loads > 1) Object.assign(own.endpoint as object, { models: 12 });
      return route.fulfill({ json: list });
    }
    const body = route.request().postDataJSON();
    sent.push({ method: "POST", body });
    const secret = {
      id: "own",
      name: body.name,
      label: "openrouter.ai",
      hint: "7777",
      readable: true,
      updatedAt: new Date().toISOString(),
      endpoint: { ...body.endpoint, models: null, error: null },
    };
    list.secrets.push(secret);
    return route.fulfill({ status: 201, json: { secret } });
  });
  await page.route("**/api/account/model-secrets/own", async (route) => {
    const body = route.request().postDataJSON();
    sent.push({ method: "PATCH", body });
    const own = list.secrets.find(({ id }) => id === "own")!;
    own.endpoint = { ...body.endpoint, models: null, error: "The service refused the key (401)." };
    return route.fulfill({ json: { secret: own } });
  });
  await page.goto("/settings/model-secrets");
  await page.getByRole("button", { name: "Add secret" }).click();
  const dialog = page.getByRole("dialog");
  // Found by the name of a service, too.
  await dialog.getByPlaceholder("Search providers").fill("openrouter");
  await dialog.getByRole("option", { name: /OpenAI-compatible API/ }).click();
  const save = dialog.getByRole("button", { name: "Save" });
  await expect(save).toBeDisabled();

  await dialog.getByLabel("Base URL").fill("https://openrouter.ai/api/v1/chat/completions");
  await save.click();
  await expect(dialog.getByRole("alert")).toContainText('Leave "/chat/completions" out');
  await dialog.getByLabel("Base URL").fill("https://openrouter.ai/api/v1/");
  await expect(dialog.getByRole("radio", { name: /^Responses/ })).toBeChecked();
  await dialog.getByLabel(/^API key/).fill("sk-or-7777");
  await save.click();

  const own = page.getByRole("list", { name: "OpenAI-compatible API secrets" }).getByRole("listitem");
  await expect(own).toContainText("openrouter.ai/api/v1 · Responses · API key ••••7777");
  await expect(own).toContainText("Reading its models…");
  await expect(own).toContainText("12 models to choose in Agents");
  const endpoint = { baseUrl: "https://openrouter.ai/api/v1", api: "responses" };
  expect(sent).toEqual([{ method: "POST", body: { name: "OPENAI_COMPATIBLE_API_KEY", value: "sk-or-7777", endpoint } }]);

  // The key goes to another address only when it is entered again; another API is the same address.
  await page.getByRole("button", { name: "Edit OpenAI-compatible API openrouter.ai" }).click();
  await expect(save).toBeDisabled();
  await dialog.getByLabel("Base URL").fill("https://other.example.com/v1");
  await expect(save).toBeDisabled();
  await expect(dialog.getByPlaceholder("Enter the key for the new base URL")).toBeVisible();
  await dialog.getByLabel("Base URL").fill("https://openrouter.ai/api/v1");
  await dialog.getByText("Chat Completions", { exact: true }).click();
  await save.click();
  await expect(own).toContainText("The service refused the key (401).");
  expect(sent.at(-1)).toEqual({ method: "PATCH", body: { endpoint: { ...endpoint, api: "chat-completions" } } });
});

test("a known service is added with its key alone, and shown by its name", async ({ page }) => {
  const list = structuredClone(fixtures["/api/account/model-secrets"]) as { secrets: Record<string, unknown>[] };
  const sent: Record<string, unknown>[] = [];
  await page.route("**/api/account/model-secrets", async (route) => {
    if (route.request().method() === "GET") return route.fulfill({ json: list });
    const body = route.request().postDataJSON();
    sent.push(body);
    const endpoint = { baseUrl: "https://service.example.com/v1", api: "responses", models: 9, error: null };
    const secret = { id: body.name, name: body.name, label: "API key", hint: "7777", readable: true, updatedAt: new Date().toISOString(), endpoint };
    list.secrets.push(secret);
    return route.fulfill({ status: 201, json: { secret } });
  });
  await page.goto("/settings/model-secrets");
  const dialog = page.getByRole("dialog");
  for (const [provider, search, key, name] of [
    ["Command Code", "command", "API key", "COMMAND_CODE_API_KEY"],
    ["Vercel Token Pass", "vercel", "AI Gateway API key", "VERCEL_TOKEN_PASS_API_KEY"],
  ]) {
    await page.getByRole("button", { name: "Add secret" }).click();
    await dialog.getByPlaceholder("Search providers").fill(search);
    await dialog.getByRole("option", { name: new RegExp(`^${provider}`) }).click();
    await expect(dialog.getByRole("heading")).toHaveText(`Add a secret for ${provider}`);
    await expect(dialog.getByLabel("Base URL")).toHaveCount(0);
    await expect(dialog.getByRole("radio")).toHaveCount(0);
    await dialog.getByLabel(key, { exact: true }).fill("key-7777");
    await dialog.getByRole("button", { name: "Save" }).click();
    expect(sent.at(-1)).toEqual({ name, value: "key-7777" });

    const own = page.getByRole("list", { name: `${provider} secrets` }).getByRole("listitem");
    await expect(own).toContainText(`${key} ••••7777`);
    await expect(own).toContainText("9 models to choose in Agents");
    await expect(own).not.toContainText("service.example.com");
    await page.getByRole("button", { name: `Remove ${provider} API key` }).click();
    await expect(dialog).toContainText(`Agents that use a model at ${provider} need another one`);
    await dialog.getByRole("button", { name: "Cancel" }).click();
  }
});

test("a known service's models are listed under its name", async ({ page }) => {
  const catalog = structuredClone(fixtures["/api/runtimes"]) as { runtimes: { id: string; models: object[] }[] };
  catalog.runtimes
    .find(({ id }) => id === "pi-coding-agent")!
    .models.push({
      id: "vercel-token-pass#zai/glm-5.4",
      name: "GLM 5.4",
      provider: "vercel-token-pass",
      thinking: { kind: "thinking", levels: ["low", "high", "max"] },
    });
  await page.route("**/api/runtimes", (route) => route.fulfill({ json: catalog }));
  await page.goto("/acme/agents/new");
  await page.getByRole("combobox", { name: "Model 1 runtime" }).click();
  await page.getByRole("option", { name: "Pi", exact: true }).click();
  await page.getByRole("combobox", { name: "Model 1 provider" }).click();
  await page.getByRole("option", { name: "Vercel Token Pass" }).click();
  await expect(page.getByRole("combobox", { name: "Model 1", exact: true })).toContainText("GLM 5.4");
  const level = page.getByRole("combobox").filter({ hasText: "Default thinking" });
  await level.click();
  await expect(page.getByRole("option")).toHaveText(["Default thinking", "Low thinking", "High thinking", "Max thinking"]);
});

test("an endpoint's models are listed under its address, apart from OpenAI's", async ({ page }) => {
  const catalog = structuredClone(fixtures["/api/runtimes"]) as { runtimes: { id: string; models: object[] }[] };
  const baseUrl = "https://api.groq.com/openai/v1";
  for (const runtime of catalog.runtimes) {
    if (runtime.id === "claude-agent-sdk") continue;
    runtime.models.push({ id: `${baseUrl}#meta-llama/llama-4`, name: "Llama 4", provider: baseUrl });
  }
  await page.route("**/api/runtimes", (route) => route.fulfill({ json: catalog }));
  await page.goto("/acme/agents/new");
  await page.getByRole("combobox", { name: "Model 1 runtime" }).click();
  await page.getByRole("option", { name: "Pi", exact: true }).click();
  await page.getByRole("combobox", { name: "Model 1 provider" }).click();
  await page.getByRole("option", { name: "api.groq.com/openai/v1" }).click();
  await expect(page.getByRole("combobox", { name: "Model 1", exact: true })).toContainText("Llama 4");
});
