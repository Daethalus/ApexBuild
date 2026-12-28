import type { Page } from "@playwright/test";

import type { OverviewWorker } from "@apex/protocol/director";

import { expect, setCookies, test } from "./app.ts";
import { overviewOf } from "./mock/api.ts";

const [builtIn, buildBox] = overviewOf().overview.workers;
const section = (page: Page) => page.getByRole("region", { name: "Workers" });
const card = (page: Page, name: string) => section(page).getByRole("listitem", { name, exact: true });

/** The overview has these workers, which a test can change again. */
async function serve(page: Page, ...workers: OverviewWorker[]) {
  const state = { workers };
  await page.route("**/api/overview", (route) =>
    route.fulfill({ json: { overview: { ...overviewOf().overview, workers: state.workers } } })
  );
  return state;
}

test("the overview lists the workers, how busy they are and what they run", async ({ page }) => {
  await page.goto("/");
  const first = card(page, "Built-in worker");
  await expect(first).toContainText("Online");
  await expect(first).toContainText("Containers · 4.2 GB of session files");
  await expect(first).toContainText("1 / 4");
  await expect(first.getByRole("meter", { name: "Runs" })).toHaveAttribute("aria-valuenow", "25");
  await expect(first.getByRole("meter", { name: "CPU" })).toHaveAttribute("aria-valuenow", "38");
  await expect(first).toContainText("39%");
  await expect(first.getByTitle("12.4 GB of 32 GB")).toBeVisible();

  const second = card(page, "build-box");
  await expect(second).toContainText("Offline");
  await expect(second).toContainText("Acme Inc");
  await expect(second).toContainText("never connected");
  await expect(second.getByRole("meter")).toHaveCount(0);
  await expect(second).not.toContainText("Running sessions");

  const session = first.getByRole("listitem").filter({ hasText: "Compare queue libraries" });
  await expect(session).toContainText("Acme");
  await session.getByRole("link").click();
  await expect(page).toHaveURL(`/sessions/${builtIn.sessions[0].id}`);
});

test("only a server admin gets the way to the workers' settings", async ({ page, context }) => {
  await page.goto("/");
  await expect(section(page).getByRole("link", { name: "Manage workers" })).toBeVisible();
  await card(page, "build-box").getByRole("link", { name: "build-box" }).click();
  await expect(page).toHaveURL("/settings/workers/build-box");

  await setCookies(context, { mock: "member" });
  await page.goto("/");
  await expect(card(page, "build-box")).toBeVisible();
  await expect(section(page).getByRole("link", { name: /Manage workers|build-box|Built-in/ })).toHaveCount(0);
});

test("the desktop app's one worker is this computer", async ({ page, context }) => {
  await setCookies(context, { "mock-mode": "local" });
  await page.goto("/");
  await expect(section(page).getByRole("heading", { level: 3 })).toHaveText(["This computer"]);
  await expect(card(page, "This computer")).toContainText("This machine, limited access");
  await card(page, "This computer").getByRole("link", { name: "This computer" }).click();
  await expect(page).toHaveURL("/settings/workers");
});

test("a worker's problem, sessions of others and unknown numbers are said", async ({ page }) => {
  await page.clock.install();
  const state = await serve(
    page,
    { ...builtIn, status: { revision: 3, state: "problem", message: "Docker doesn't answer." }, load: {}, sessions: [], otherRuns: 1 },
    { ...buildBox, online: true, active: 0, load: null }
  );
  await page.goto("/");
  const first = card(page, "Built-in worker");
  await expect(first).toContainText("Problem");
  await expect(first).toContainText("Docker doesn't answer.");
  await expect(first).toContainText("1 session of other people");
  await expect(first.getByRole("meter")).toHaveCount(1);
  await expect(card(page, "build-box")).toContainText("None right now.");

  // The page follows by itself.
  state.workers = [{ ...builtIn, otherRuns: 2 }];
  await page.clock.runFor(11_000);
  await expect(first).toContainText("Compare queue libraries");
  await expect(first).toContainText("2 more sessions of other people");
  await expect(card(page, "build-box")).toHaveCount(0);
});
