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
  const names = await page.getByRole("option").allTextContents();
  expect(names.length).toBeGreaterThan(0);
  expect(new Set(names).size).toBe(names.length);
});
