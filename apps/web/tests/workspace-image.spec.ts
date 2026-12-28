import type { Page } from "@playwright/test";

import type { ImageState, WorkerImage, WorkspaceImage } from "@apex/protocol/workspace-image";

import { expect, pathOf, setCookies, test } from "./app.ts";
import { fixtures } from "./mock/api.ts";

const path = "/api/workspaces/acme/image";
const stored = fixtures[path] as WorkspaceImage;

/** Answers with an image that a test can change, and what a worker wrote. */
async function serve(page: Page, image: WorkspaceImage = stored) {
  const state = { image, log: "#1 FROM debian:trixie\n", refuse: null as string | null, sent: [] as unknown[] };
  await page.route(`**${path}`, (route) => {
    if (route.request().method() === "PUT") {
      state.sent.push(route.request().postDataJSON());
      if (state.refuse) return route.fulfill({ status: 400, json: { error: state.refuse } });
      state.image = { ...made("queued"), source: route.request().postDataJSON() };
    }
    return route.fulfill({ json: state.image });
  });
  await page.route(`**${path}/rebuild`, (route) => {
    state.sent.push("rebuild");
    state.image = { ...made("queued"), source: state.image.source };
    return route.fulfill({ json: state.image });
  });
  await page.route(`**${path}/log?*`, (route) => route.fulfill({ json: { log: state.log } }));
  return state;
}

const made = (state: ImageState, change: Partial<WorkerImage> = {}): WorkspaceImage => ({
  ...stored,
  id: "new-id",
  workers: [{ ...stored.workers[0], state, ...(state !== "ready" && { commit: null, sizeBytes: null }), ...change }],
});

const save = (page: Page) => page.getByRole("button", { name: "Save changes" });
const workers = (page: Page) => page.getByRole("list", { name: "The image on each worker" });

test("an image is chosen from a registry, or a repository's Dockerfile", async ({ page, allowed }) => {
  allowed.push(/400/);
  const state = await serve(page, { source: { kind: "default" }, id: null, updatedAt: null, workers: [] });
  await page.goto("/acme/settings/image");
  await expect(page.getByRole("radio", { name: /^Default/ })).toBeChecked();
  await expect(page.getByRole("button", { name: "Rebuild" })).toHaveCount(0);

  await page.getByRole("radio", { name: /From a registry/ }).check({ force: true });
  await expect(page.getByText(/Alpine doesn't work/)).toBeVisible();
  await page.getByLabel("Image", { exact: true }).fill("no spaces");
  await save(page).click();
  await expect(page.locator("form")).toContainText("Enter an image's name, like node:24");
  expect(state.sent).toEqual([]);
  await page.getByLabel("Image", { exact: true }).fill(" node:24 ");
  await save(page).click();
  await expect(workers(page)).toContainText("Queued");
  expect(state.sent).toEqual([{ kind: "registry", image: "node:24" }]);

  await page.getByRole("radio", { name: /^Dockerfile/ }).check({ force: true });
  await expect(page.getByRole("combobox", { name: "Repository" })).toContainText("hello-world");
  await expect(page.getByLabel("Dockerfile", { exact: true }).last()).toHaveValue("Dockerfile");
  await expect(page.getByLabel("Folder")).toHaveValue(".");
  await expect(page.getByLabel("Branch")).toHaveAttribute("placeholder", "master");
  await page.getByLabel("Folder").fill("tools");
  state.refuse = "You have no access to hello-world.";
  await save(page).click();
  await expect(page.locator("form")).toContainText("You have no access to hello-world.");
  await expect(page.getByLabel("Folder")).toHaveValue("tools");
  expect(state.sent.at(-1)).toEqual({
    kind: "dockerfile",
    repository: "hello-world",
    dockerfile: "Dockerfile",
    context: "tools",
    branch: null,
  });
});

test("a rebuild is followed until it is ready, with its log", async ({ page }) => {
  const state = await serve(page);
  await page.goto("/acme/settings/image");
  const row = workers(page).getByRole("listitem");
  await expect(row).toContainText("Built-in worker");
  await expect(row).toContainText("Ready");
  await expect(row).toContainText("commit 9f2c1e7");
  await expect(row).toContainText("1.4 GB");
  await expect(page.getByText(/Until the new image is ready, runs use the previous one/)).toBeVisible();
  await expect(page.getByText(/A new commit on the branch is picked up by itself/)).toBeVisible();

  await page.getByRole("button", { name: "Rebuild" }).click();
  await expect(row).toContainText("Queued");
  expect(state.sent).toEqual(["rebuild"]);
  state.image = made("preparing");
  await expect(row).toContainText("Building");
  await page.getByRole("button", { name: "Show the log of Built-in worker" }).click();
  const dialog = page.getByRole("dialog");
  const log = dialog.getByRole("log");
  await expect(log).toContainText("FROM debian:trixie");

  // It follows the end, until one scrolls back.
  const atEnd = () => log.evaluate((box) => box.scrollHeight - box.scrollTop - box.clientHeight < 24);
  state.log += Array.from({ length: 200 }, (_, i) => `#2 line ${i}\n`).join("");
  await expect(log).toContainText("#2 line 199");
  expect(await atEnd()).toBe(true);
  await log.evaluate((box) => (box.scrollTop = 0));
  await expect(dialog).toContainText("Scrolled back");
  state.log += "#3 one more\n";
  await expect(log).toContainText("#3 one more");
  expect(await atEnd()).toBe(false);

  // The last lines come with the end of the build.
  state.log += "#4 DONE\n";
  state.image = made("ready");
  await expect(dialog).toContainText("Ready");
  await expect(log).toContainText("#4 DONE");
  await dialog.getByRole("button", { name: "Close" }).first().click();
  await expect(row).toContainText("commit 9f2c1e7");
});

test("a build that fails says why", async ({ page }) => {
  const state = await serve(page, made("preparing"));
  await page.goto("/acme/settings/image");
  const row = workers(page).getByRole("listitem");
  await expect(row).toContainText("Building");
  state.log += "E: Unable to locate package nope\n";
  state.image = made("failed", { error: "The build ended with code 100.", commit: "abcdef1234567890" });
  await expect(row).toContainText("Failed");
  await expect(row).toContainText("The build ended with code 100.");
  await expect(row).toContainText("commit abcdef1");
  await row.getByRole("button", { name: /log/ }).click();
  await expect(page.getByRole("dialog")).toContainText("Unable to locate package nope");
  await expect(page.getByRole("dialog")).toContainText("The build ended with code 100.");
});

test("a log is text: no colors, no overwritten progress, nothing hidden", async ({ page }) => {
  const state = await serve(page, made("ready", { error: "The build ended with code 100." }));
  const long = "x".repeat(200_000);
  state.log =
    "\x1b[31;1mred\x1b[0m\r\n10 %\r50 %\r100 %\n\x1b]0;a title\x07bell\x07 \u202eback\u202c <img src=x onerror=alert(1)>\n" + `${long}\n`;
  await page.goto("/acme/settings/image");
  // Runs still use the image before the one that failed.
  await expect(workers(page)).toContainText("The newest version couldn't be made, so runs go on with this one. The build ended with code 100.");
  await page.getByRole("button", { name: /Show the log/ }).click();
  const log = page.getByRole("log");
  await expect(log).toContainText("red");
  expect(await log.evaluate((box) => box.textContent)).toBe(
    `red\n100 %\nbell back <img src=x onerror=alert(1)>\n${long}\n`
  );
  expect(await log.evaluate((box) => box.scrollWidth - box.clientWidth)).toBe(0);
});

test("the log of a finished image is read once", async ({ page }) => {
  await serve(page);
  let reads = 0;
  await page.route(`**${path}/log?*`, (route) => (reads++, route.fulfill({ json: { log: "done\n" } })));
  await page.goto("/acme/settings/image");
  await page.getByRole("button", { name: /Show the log/ }).click();
  await expect(page.getByRole("log")).toContainText("done");
  await page.waitForTimeout(3_000);
  expect(reads).toBe(1);
});

test("no worker makes it: says that one has to run containers, not only be online", async ({ page }) => {
  await serve(page, { ...made("queued"), workers: [] });
  await page.goto("/acme/settings/image");
  await expect(page.getByText("No worker for this workspace is online and runs agents in containers.")).toBeVisible();
});

test("typing goes on while the page refreshes", async ({ page }) => {
  const state = await serve(page, made("preparing"));
  await page.goto("/acme/settings/image");
  await page.getByLabel("Branch").fill("rel");
  state.image = { ...made("failed"), source: { ...stored.source, context: "elsewhere" } as WorkspaceImage["source"] };
  await expect(page.getByLabel("Folder")).toHaveValue("elsewhere");
  await expect(page.getByLabel("Branch")).toHaveValue("rel");
  await expect(page.getByLabel("Branch")).toBeFocused();
});

test("a workspace without repositories is told to add one", async ({ page }) => {
  await page.goto("/research-lab/settings/image");
  await page.getByRole("radio", { name: /^Dockerfile/ }).check({ force: true });
  await expect(page.getByRole("combobox", { name: "Repository" })).toHaveCount(0);
  await page.getByRole("link", { name: "Add the one with your Dockerfile" }).click();
  await expect.poll(() => pathOf(page)).toBe("/research-lab/settings/repositories");
});

test("a member sees it all and changes nothing", async ({ page, context }) => {
  await setCookies(context, { mock: "member" });
  // The mock's list of workspaces is the admin's.
  const list = fixtures["/api/workspaces"] as { workspaces: object[] };
  await page.route("**/api/workspaces", (route) =>
    route.fulfill({ json: { workspaces: list.workspaces.map((workspace) => ({ ...workspace, role: "member" })) } })
  );
  await page.goto("/acme/settings/repositories");
  await page.getByRole("link", { name: "Image" }).first().click();
  await expect(page.getByText("Only workspace admins can change it.")).toBeVisible();
  await expect(page.getByText("hello-world", { exact: true }).filter({ visible: true })).toHaveCount(1);
  await expect(page.getByText("The default branch", { exact: true })).toBeVisible();
  await expect(workers(page)).toContainText("Ready");
  await expect(page.getByRole("radio")).toHaveCount(0);
  await expect(page.getByRole("main").getByRole("textbox")).toHaveCount(1); // The settings search.
  await expect(page.getByRole("button", { name: "Rebuild" })).toHaveCount(0);
  await page.getByRole("button", { name: "Show the log of Built-in worker" }).click();
  await expect(page.getByRole("log")).toContainText("load build definition");
});

test("the desktop app says when no image is used", async ({ page, context }) => {
  await setCookies(context, { "mock-mode": "local" });
  await page.goto("/acme/settings/image");
  await expect(workers(page)).toContainText("This computer");
  await expect(page.getByText(/Agents run directly on this computer now, without an image/)).toBeVisible();
});
