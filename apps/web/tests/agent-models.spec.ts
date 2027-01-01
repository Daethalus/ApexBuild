import type { Page } from "@playwright/test";

import { expect, ids, test } from "./app.ts";

/** Chooses `option` in the picker with this accessible name. */
async function choose(page: Page, picker: string, option: string) {
  await page.getByRole("combobox", { name: picker, exact: true }).click();
  await page.getByRole("option", { name: option, exact: true }).click();
}

const agent = `/acme/agents/${ids.agent}`;

test("models have priorities, and those with the same one take turns", async ({ page }) => {
  await page.goto(agent);
  await choose(page, "Model 1 runtime", "Claude Agent SDK");
  await page.getByRole("button", { name: "Add model" }).click();
  await page.getByRole("button", { name: "Add model" }).click();
  // A new model comes after the others.
  const shown = (picker: string) =>
    page.getByRole("combobox", { name: picker, exact: true }).locator('[data-slot="select-value"]');
  const priority = (model: number) => shown(`Model ${model} priority`);
  await expect(priority(1)).toHaveText("Priority 1");
  await expect(priority(2)).toHaveText("Priority 2");
  await expect(priority(3)).toHaveText("Priority 3");
  await expect(page.getByText(/^Takes turns with/)).toHaveCount(0);

  await choose(page, "Model 3 runtime", "Codex SDK");
  const name = (model: number) => shown(`Model ${model}`);
  const [claude, other, codex] = await Promise.all([1, 2, 3].map((model) => name(model).innerText()));
  await choose(page, "Model 3 priority", "Priority 1");
  // The list is in the order they are tried.
  await expect(name(2)).toHaveText(codex);
  await expect(name(3)).toHaveText(other);
  await expect(page.getByText(`Takes turns with ${codex}.`)).toBeVisible();
  await expect(page.getByText(`Takes turns with ${claude}.`)).toBeVisible();

  const saved = page.waitForRequest((request) => request.method() === "PATCH");
  await page.getByRole("button", { name: "Save changes" }).click();
  const { runtimes } = (await saved).postDataJSON();
  expect(runtimes.map((choice: { runtime: string; priority: number }) => [choice.runtime, choice.priority])).toEqual([
    ["claude-agent-sdk", 1],
    ["codex-sdk", 1],
    ["claude-agent-sdk", 2],
  ]);
});

test("the director's models have priorities too", async ({ page }) => {
  await page.goto("/settings/director");
  await page.getByRole("button", { name: "Add model" }).click();
  await choose(page, "Model 2 priority", "Priority 1");
  await expect(page.getByText(/^Takes turns with/)).toHaveCount(2);
  const saved = page.waitForRequest((request) => request.method() === "PATCH");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  const { runtimes } = (await saved).postDataJSON();
  expect(runtimes.map((choice: { priority: number }) => choice.priority)).toEqual([1, 1]);
});

test("the agents page shows each model's priority", async ({ page }) => {
  const models = [
    { runtime: "claude-agent-sdk", model: "claude-opus-5-5", priority: 1 },
    { runtime: "codex-sdk", model: "gpt-6.3-astra", priority: 1 },
    { runtime: "claude-agent-sdk", model: "claude-haiku-5-5", priority: 2 },
  ];
  await page.route("**/api/workspaces/acme/agents", async (route) => {
    const response = await route.fetch();
    const { agents } = await response.json();
    await route.fulfill({ json: { agents: agents.map((one: { id: string }) => (one.id === ids.agent ? { ...one, runtimes: models } : one)) } });
  });
  await page.goto("/acme/agents");
  const list = page.getByRole("link", { name: /Lead/ }).getByRole("list", { name: "Models, by priority" });
  await expect(list.getByRole("listitem")).toHaveText([/^Priority 1/, /^Priority 1/, /^Priority 2/]);
});
