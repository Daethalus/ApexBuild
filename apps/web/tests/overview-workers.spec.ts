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

test("the overview lists the workers and how busy they are, and a click on one shows its sessions", async ({ page }) => {
  await page.goto("/");
  const first = card(page, "Built-in worker");
  await expect(first).toContainText("Online");
  await expect(first).toContainText("Containers · 4.2 GB of session files");
  await expect(first).toContainText("1 / 4");
  await expect(first.getByRole("meter", { name: "Runs" })).toHaveAttribute("aria-valuenow", "25");
  await expect(first.getByRole("meter", { name: "CPU" })).toHaveAttribute("aria-valuenow", "38");
  await expect(first).toContainText("39%");
  await expect(first.getByTitle("12.4 GB of 32 GB")).toBeVisible();
  await expect(first.getByTitle("All disks of the machine together")).toHaveText("DiskRead 12.4 MB/sWrite 840 KB/s");

  const second = card(page, "build-box");
  await expect(second).toContainText("Offline");
  await expect(second).toContainText("Acme Inc");
  await expect(second).toContainText("never connected");
  await expect(second.getByRole("meter")).toHaveCount(0);

  // Its sessions are only in the dialog. Anywhere on the box opens it.
  await expect(section(page)).not.toContainText("Retry failed webhook deliveries");
  await first.getByText("Memory").click();
  const dialog = page.getByRole("dialog", { name: "Built-in worker" });
  const session = dialog.getByRole("row").filter({ hasText: "Retry failed webhook deliveries" });
  await expect(session.getByRole("cell").nth(1)).toHaveText("Acme");
  await expect(session.getByRole("cell").nth(2)).toHaveText("Running");
  await session.getByRole("link").click();
  await expect(page).toHaveURL(`/sessions/${builtIn.sessions[0].id}`);
  await expect(dialog).toHaveCount(0);

  // Back on the overview it is closed.
  await page.getByRole("link", { name: "Overview", exact: true }).click();
  await expect(first).toBeVisible();
  await expect(dialog).toHaveCount(0);
  await first.click();
  await expect(dialog).toBeVisible();
  await page.goBack();
  await page.goForward();
  await expect(first).toBeVisible();
  await expect(dialog).toHaveCount(0);
});

test("the keyboard opens a worker and closes it", async ({ page }) => {
  await page.goto("/");
  const button = card(page, "build-box").getByRole("button", { name: "build-box" });
  await button.focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "build-box" });
  await expect(dialog).toContainText("No sessions right now.");
  await expect(dialog.getByRole("table")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(button).toBeFocused();
});

test("only a server admin gets the way to the workers' settings", async ({ page, context }) => {
  await page.goto("/");
  await expect(section(page).getByRole("link", { name: "Manage workers" })).toBeVisible();
  await card(page, "build-box").click();
  await page.getByRole("dialog").getByRole("button", { name: "Worker settings" }).click();
  await expect(page).toHaveURL("/settings/workers/build-box");

  await setCookies(context, { mock: "member" });
  await page.goto("/");
  await card(page, "build-box").click();
  await expect(page.getByRole("dialog", { name: "build-box" })).toBeVisible();
  await expect(page.getByRole("dialog").getByText("Worker settings")).toHaveCount(0);
  await expect(section(page).getByText("Manage workers")).toHaveCount(0);
});

test("the desktop app's one worker is this computer", async ({ page, context }) => {
  await setCookies(context, { "mock-mode": "local" });
  await page.goto("/");
  await expect(section(page).getByRole("heading", { level: 3 })).toHaveText(["This computer"]);
  await expect(card(page, "This computer")).toContainText("This machine, limited access");
  await card(page, "This computer").click();
  await page.getByRole("dialog", { name: "This computer" }).getByRole("button", { name: "Worker settings" }).click();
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
  await expect(first.getByRole("meter")).toHaveCount(1);
  await expect(first.getByTitle("Not known")).toHaveText(["CPU–", "Memory–", "Disk–"]);
  await expect(card(page, "build-box")).toBeVisible();
  await first.click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("1 session of other people");
  await expect(dialog.getByRole("table")).toHaveCount(0);

  // The page follows by itself, and so does the open dialog.
  state.workers = [{ ...builtIn, otherRuns: 2 }];
  await page.clock.runFor(11_000);
  await expect(dialog.getByRole("row")).toHaveCount(2);
  await expect(dialog).toContainText("Retry failed webhook deliveries");
  await expect(dialog).toContainText("2 more sessions of other people");
  await page.keyboard.press("Escape");
  await expect(card(page, "build-box")).toHaveCount(0);
});

test("a worker with a GPU says how much of it is in use, of several the average", async ({ page }) => {
  const worker = (id: string, gpu: boolean, gpuPercents?: number[]): OverviewWorker => ({
    ...builtIn,
    id,
    builtIn: false,
    load: { ...builtIn.load, ...(gpuPercents && { gpuPercents }) },
    settings: { ...builtIn.settings, gpu },
  });
  await serve(page, worker("one", true, [62]), worker("several", false, [100, 3, 0]), worker("silent", true), worker("none", false));
  await page.goto("/");
  const gpu = (name: string) => card(page, name).getByRole("meter", { name: "GPU" });
  await expect(gpu("one")).toHaveAttribute("aria-valuenow", "62");
  await expect(card(page, "one")).toContainText("GPU62%");
  await expect(gpu("several")).toHaveAttribute("aria-valuenow", "34");
  await expect(card(page, "several").getByTitle("3 GPUs: 100%, 3%, 0%")).toHaveText("GPU34%");
  // Its runs get a GPU, so that the number is missing is said.
  await expect(card(page, "silent").getByTitle("Not known")).toHaveText("GPU–");
  await expect(card(page, "none")).toContainText("Memory");
  await expect(card(page, "none").getByText("GPU")).toHaveCount(0);
});
