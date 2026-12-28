import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { expect, type Page, test } from "@playwright/test";

const entry = path.resolve(import.meta.dirname, "../../server/dist/index.js");
/**
 * How long a worker's state may take to show: it reports every 5 seconds, and
 * the page asks every 3.
 */
const REPORTED = { timeout: 20_000 };
let root: string;
let children: ChildProcess[];

test.beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "apexbuild-web-"));
  children = [];
});
test.afterEach(async () => {
  for (const child of children) {
    if (child.exitCode !== null) continue;
    child.kill("SIGTERM");
    await new Promise((resolve) => child.once("exit", resolve));
  }
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

function start(args: string[], env: Record<string, string>) {
  const child = spawn(process.execPath, [entry, ...args], {
    cwd: root,
    env: { PATH: process.env.PATH, HOME: root, TMPDIR: root, APEX_ENABLE_SCRIPTED_RUNTIME: "1", ...env },
    stdio: ["ignore", "pipe", "inherit"],
  });
  children.push(child);
  return child;
}

function startServer(env: Record<string, string> = {}): Promise<string> {
  const child = start([], { APEX_PORT: "0", APEX_HOST: "127.0.0.1", ...env });
  return new Promise((resolve, reject) => {
    let output = "";
    child.stdout!.on("data", (chunk) => {
      output += chunk;
      const ready = /^APEX_READY (.*)$/m.exec(output);
      if (ready) resolve(JSON.parse(ready[1]).url);
    });
    child.once("exit", (code) => reject(new Error(`The server exited with ${code}`)));
  });
}

/** Runs without containers, so the test needs no Docker. */
async function runLocally(page: Page, url: string, worker: string, slots: number) {
  const data = { runtime: "local", slots };
  const response = await page.request.patch(`${url}/api/workers/${worker}/settings`, { data });
  expect(response.ok(), await response.text()).toBe(true);
}

async function post(page: Page, url: string, data: unknown) {
  const response = await page.request.post(url, { data });
  expect(response.ok(), await response.text()).toBe(true);
  return response.json();
}

test("a server admin adds a worker, starts it with the shown command and removes it", async ({ page }) => {
  const url = await startServer();
  await post(page, `${url}/api/auth/register`, { email: "ada@example.com", password: "test-password-123", name: "Ada" });
  await runLocally(page, url, "local", 1);
  const { workspace } = await post(page, `${url}/api/workspaces`, { name: "Acme" });
  const base = `${url}/api/workspaces/${workspace.slug}`;
  await post(page, `${base}/agents`, {
    name: "Scripted",
    role: "manager",
    instructions: "x",
    runtimes: [{ runtime: "scripted", model: "scripted" }],
  });

  await page.goto(`${url}/settings/registration`);
  await page.getByRole("link", { name: "Workers" }).click();
  await expect(page).toHaveURL(`${url}/settings/workers`);
  const builtIn = page.getByRole("listitem").filter({ hasText: "Built-in worker" });
  await expect(builtIn).toContainText("Online", REPORTED);
  await expect(builtIn).toContainText("0 / 1 runs");
  await expect(builtIn.getByRole("button")).toHaveCount(0);

  await page.getByLabel("Name").fill("not a name");
  await page.getByRole("button", { name: "Add worker" }).click();
  await expect(page.getByRole("alert")).toContainText("A worker's name has 1 to 64 letters");
  await page.getByLabel("Name").fill("build-box");
  await page.getByRole("button", { name: "Add worker" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("The token in it is shown only this once");
  const command = (await dialog.locator("pre").textContent())!;
  expect(command).toContain(`-e APEX_SERVER_URL=${url} `);
  expect(command).toMatch(/apexbuild worker$/);
  expect(command).toContain("--restart unless-stopped --stop-timeout 60");
  expect(command).toContain("-v /var/run/docker.sock:/var/run/docker.sock ");
  expect(command).not.toMatch(/SANDBOXED|SLOTS/);
  await dialog.getByRole("button", { name: "Copy the command" }).click();
  await expect(dialog).toContainText("Copied to the clipboard.");
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(command);
  if (process.env.SCREENSHOTS) await page.screenshot({ path: path.join(process.env.SCREENSHOTS, "workers-add.png") });
  await dialog.getByRole("button", { name: "Done" }).click();
  const token = /APEX_WORKER_TOKEN=(\S+)/.exec(command)![1];
  await page.reload();
  const row = page.getByRole("listitem").filter({ hasText: "build-box" });
  await expect(row).toContainText("never connected");
  expect(await page.content()).not.toContain(token);

  await runLocally(page, url, "build-box", 2);
  const worker = start(["worker"], { APEX_SERVER_URL: url, APEX_WORKER_TOKEN: token });
  await expect(row).toContainText("Online", REPORTED);
  await expect(row).toContainText("0 / 2 runs", REPORTED);

  const sessions: string[] = [];
  for (let i = 0; i < 3; i++) {
    const { session } = await post(page, `${url}/api/sessions`, { workspace: workspace.slug, title: `Run ${i}` });
    await post(page, `${url}/api/sessions/${session.id}/runs`, { message: JSON.stringify([{ reply: "Hi." }, { sleep: 60_000 }]) });
    sessions.push(session.id);
  }
  await expect(row).toContainText("2 / 2 runs", REPORTED);
  await expect(builtIn).toContainText("1 / 1 runs", REPORTED);
  // A run that hasn't started goes back in the queue instead of failing.
  for (const id of sessions) {
    const started = async () => (await page.request.get(`${url}/api/sessions/${id}`)).text();
    await expect.poll(started, REPORTED).toContain(`"versions":["Hi."]`);
  }
  if (process.env.SCREENSHOTS) await page.screenshot({ path: path.join(process.env.SCREENSHOTS, "workers.png") });

  await row.getByRole("button", { name: "Remove build-box" }).click();
  await expect(dialog).toContainText("It is working on 2 runs. Runs it has started fail");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(row).toBeVisible();
  await row.getByRole("button", { name: "Remove build-box" }).click();
  const exited = new Promise((resolve) => worker.once("exit", resolve));
  await dialog.getByRole("button", { name: "Remove worker" }).click();
  await expect(page.getByText("build-box was removed. 2 runs it was working on failed.")).toBeVisible();
  await expect(row).toHaveCount(0);
  expect(await exited).toBe(1);
});

test("someone who is no server admin gets no workers page", async ({ page }) => {
  const url = await startServer();
  await post(page, `${url}/api/auth/register`, { email: "ada@example.com", password: "test-password-123", name: "Ada" });
  await page.request.patch(`${url}/api/registration`, { data: { registrationOpen: true } });
  await page.context().clearCookies();
  await post(page, `${url}/api/auth/register`, { email: "bob@example.com", password: "test-password-123", name: "Bob" });
  expect((await page.request.get(`${url}/api/workers`)).status()).toBe(403);
  await page.goto(`${url}/settings/workers`);
  await expect(page).toHaveURL(`${url}/settings/account`);
});

test("local mode has a page for this computer alone", async ({ page }) => {
  const url = await startServer({ APEX_MODE: "local", APEX_LAUNCH_TOKEN: "launch" });
  await page.goto(`${url}/api/auth/local?token=launch`);
  await page.goto(`${url}/settings/workers`);
  await expect(page.getByRole("heading", { name: "This computer" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Add worker" })).toHaveCount(0);
  await expect(page.getByRole("radio", { name: /Directly on this computer/ })).toBeChecked();
  await page.getByLabel("Runs at once").fill("3");
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect(page.getByText("Changes saved").last()).toBeVisible();
  await page.reload();
  await expect(page.getByLabel("Runs at once")).toHaveValue("3");
});
