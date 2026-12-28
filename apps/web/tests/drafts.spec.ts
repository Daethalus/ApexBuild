// What is written and not sent: kept per session, and given back by a failed send.
import type { Page } from "@playwright/test";

import { expect, ids, pathOf, test } from "./app.ts";
import { newSessions } from "./mock/api.ts";

const visible = { visible: true };
const composer = (page: Page) => page.getByPlaceholder(/^(Message ApexBuild|Ask your director)/).filter(visible);
const attached = (page: Page) => page.getByRole("button", { name: "Remove notes.txt" }).filter(visible);
const heading = (page: Page) => page.getByRole("heading", { level: 1 }).filter(visible);
const sidebar = (page: Page) => page.getByRole("complementary").filter({ hasText: "ApexBuild" }).filter(visible);

const attach = (page: Page) =>
  // The pages left before are in the document too, hidden.
  page.locator("main:visible input[type=file]").setInputFiles({
    name: "notes.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("the notes"),
  });

/** The size of the next file that goes up, as the server got it. */
const uploadedSize = async (page: Page) =>
  ((await (await page.waitForResponse(/\/files\?/)).json()) as { file: { size: number } }).file.size;

/** Opens sessions from the sidebar, each until it shows. */
async function open(page: Page, ...titles: string[]) {
  for (const title of titles) {
    await sidebar(page).getByRole("link", { name: new RegExp(title) }).click();
    await expect(heading(page)).toContainText(title);
  }
}
const OTHERS = ["Audit the invoice", "Plan the SDK", "Summarize the scheduling", "What is Acme"];

test("the text and files in a session stay, however many sessions are opened meanwhile", async ({ page }) => {
  await page.goto(`/sessions/${ids.chat}`);
  await expect(heading(page)).toContainText("Retry failed");
  await composer(page).fill("Half a thought");
  await attach(page);
  await expect(attached(page)).toBeVisible();
  await open(page, OTHERS[0]);
  await expect(composer(page)).toHaveValue("");
  await composer(page).fill("For the audit");
  await open(page, ...OTHERS.slice(1));
  await open(page, "Retry failed");
  await expect(composer(page)).toHaveValue("Half a thought");
  await expect(attached(page)).toBeVisible();

  // The file still has its content.
  const upload = uploadedSize(page);
  await composer(page).press("Enter");
  expect(await upload).toBe("the notes".length);
  await expect(composer(page)).toHaveValue("");
  await expect(attached(page)).toHaveCount(0);

  // Sent is sent.
  await open(page, ...OTHERS.slice(1));
  await open(page, "Retry failed");
  await expect(composer(page)).toHaveValue("");
  await expect(attached(page)).toHaveCount(0);
  await open(page, OTHERS[0]);
  await expect(composer(page)).toHaveValue("For the audit");
});

test.describe("after a failed send", () => {
  test.use({ allowed: [/503/] });

  test("the text comes back to its session, even while others are open", async ({ page }) => {
    let refuse = () => {};
    const refused = new Promise<void>((resolve) => (refuse = resolve));
    await page.route(`**/api/sessions/${ids.chat}/runs`, async (route) => {
      await refused;
      await route.fulfill({ status: 503, json: { error: "Not now" } });
    });
    await page.goto(`/sessions/${ids.chat}`);
    await expect(heading(page)).toContainText("Retry failed");
    await composer(page).fill("Please send this");
    await attach(page);
    const sent = page.waitForRequest(/\/runs$/);
    await composer(page).press("Enter");
    await sent;
    await open(page, ...OTHERS);
    const answered = page.waitForResponse(/\/runs$/);
    refuse();
    await (await answered).finished();
    await open(page, "Retry failed");
    await expect(composer(page)).toHaveValue("Please send this");
    await expect(attached(page)).toBeVisible();
  });

  test("a new session's first message comes back with its files, and is sent from there", async ({ page }) => {
    const id = newSessions.acme;
    let failing = true;
    await page.route(`**/api/sessions/${id}/runs`, (route) =>
      failing ? route.fulfill({ status: 503, json: { error: "Not now" } }) : route.fallback()
    );
    let created = 0;
    page.on("request", (r) => void (r.method() === "POST" && new URL(r.url()).pathname === "/api/sessions" && created++));
    await page.goto("/sessions");
    await expect(page.locator("form").getByRole("button", { name: "Lead" })).toBeVisible();
    await composer(page).fill("Read these notes");
    await attach(page);
    await composer(page).press("Enter");
    await expect.poll(() => pathOf(page)).toBe(`/sessions/${id}`);
    await expect(page.getByText("Not now")).toBeVisible();
    await expect(composer(page)).toHaveValue("Read these notes");
    await expect(attached(page)).toBeVisible();

    failing = false;
    const upload = uploadedSize(page);
    const run = page.waitForRequest(/\/runs$/);
    await composer(page).press("Enter");
    expect(await upload).toBe("the notes".length);
    expect((await run).postDataJSON()).toMatchObject({ message: "Read these notes", attachments: ["file-notes.txt"] });
    await expect(attached(page)).toHaveCount(0);
    // In the session that was there: no second one.
    expect(created).toBe(1);
  });

  test("a new session whose files don't go up is deleted again", async ({ page }) => {
    const id = newSessions.acme;
    await page.route(`**/api/sessions/${id}/files**`, (route) =>
      route.fulfill({ status: 503, json: { error: "The disk is full" } })
    );
    const deleted: string[] = [];
    page.on("request", (r) => void (r.method() === "DELETE" && deleted.push(new URL(r.url()).pathname)));
    await page.goto("/sessions");
    await expect(page.locator("form").getByRole("button", { name: "Lead" })).toBeVisible();
    await composer(page).fill("Read these notes");
    await attach(page);
    await composer(page).press("Enter");
    await expect(page.getByText("The disk is full")).toBeVisible();
    await expect(composer(page)).toHaveValue("Read these notes");
    await expect(attached(page)).toBeVisible();
    await expect.poll(() => deleted).toEqual([`/api/sessions/${id}`]);
    expect(pathOf(page)).toBe("/sessions");
  });
});

test.describe("without its owner", () => {
  test.use({ allowed: [/401/] });

  test("the text goes with its session, and with whoever signs out", async ({ page }) => {
    await page.goto(`/sessions/${ids.chat}`);
    await expect(heading(page)).toContainText("Retry failed");
    await composer(page).fill("Only for me");
    await open(page, OTHERS[0]);
    await composer(page).fill("About to be deleted");
    await sidebar(page).getByRole("link", { name: /Audit the invoice/ }).hover();
    await page.getByRole("button", { name: /Options for session "Audit/ }).click();
    await page.getByRole("menuitem", { name: "Delete permanently" }).click();
    await page.getByRole("button", { name: "Delete permanently" }).click();
    await expect.poll(() => pathOf(page)).toBe("/sessions");
    // The mock has it still, under the same id.
    await page.evaluate((path) => {
      history.pushState(null, "", path);
      dispatchEvent(new PopStateEvent("popstate"));
    }, `/sessions/${ids.subagents}`);
    await expect(heading(page)).toContainText("Audit");
    await expect(composer(page)).toHaveValue("");

    await page.getByRole("button", { name: /account menu$/ }).filter(visible).click();
    await page.getByRole("menuitem", { name: "Sign out" }).click();
    await expect.poll(() => pathOf(page)).toBe("/login");
    await page.getByLabel("Email").fill("grace@example.com");
    await page.getByLabel("Password").fill("correct-horse-battery");
    await page.getByRole("button", { name: /^(Sign|Log) in$/ }).click();
    await expect.poll(() => pathOf(page)).not.toBe("/login");
    await open(page, "Retry failed");
    await expect(composer(page)).toHaveValue("");
  });
});

test("files on the new session's page still have their content after a look elsewhere", async ({ page }) => {
  await page.goto("/sessions");
  await expect(page.locator("form").getByRole("button", { name: "Lead" })).toBeVisible();
  await composer(page).fill("Read these notes");
  await attach(page);
  await open(page, "Retry failed");
  await sidebar(page).getByRole("link", { name: "New session" }).click();
  await expect(composer(page)).toHaveValue("Read these notes");
  const upload = uploadedSize(page);
  await composer(page).press("Enter");
  expect(await upload).toBe("the notes".length);
});
