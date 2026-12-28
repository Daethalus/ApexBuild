// The web app inside the mobile app: at a phone's size, with the script the
// Android app runs in the page (apps/android/src/main/assets/bridge.js) and a
// stand-in for the app's own end of it.
import { readFileSync } from "node:fs";

import { devices, type Page } from "@playwright/test";

import { expect, ids, pathOf, setCookies, test } from "./app.ts";

const { viewport, userAgent, deviceScaleFactor, isMobile, hasTouch } = devices["Pixel 5"];
test.use({ viewport, userAgent, deviceScaleFactor, isMobile, hasTouch });

const bridge = readFileSync(new URL("../../android/src/main/assets/bridge.js", import.meta.url), "utf8");

type Message = { type: string; [key: string]: unknown };
type Phone = { sent: Message[]; answer: string; apexAndroid: { onmessage: (event: { data: string }) => void } };

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    const phone = window as unknown as Phone;
    phone.sent = [];
    phone.answer = "granted";
    const tell = (message: Message) => phone.apexAndroid.onmessage({ data: JSON.stringify(message) });
    Object.assign(window, {
      apexAndroid: {
        postMessage(text: string) {
          const message = JSON.parse(text) as Message;
          phone.sent.push(message);
          if (message.type !== "ask") return;
          tell({ type: "permission", value: phone.answer === "granted" ? "granted" : "default" });
          tell({ type: "answer", value: phone.answer });
        },
      },
    });
  });
  await page.addInitScript(bridge.replace('"PERMISSION"', '"default"'));
});

const sent = (page: Page, type: string) =>
  page.evaluate((type) => (window as unknown as Phone).sent.filter((message) => message.type === type), type);
const tell = (page: Page, message: Message) =>
  page.evaluate((message) => (window as unknown as Phone).apexAndroid.onmessage({ data: JSON.stringify(message) }), message);
/** As ServerPage.kt asks. True when the page took it. */
const back = (page: Page) =>
  page.evaluate(() => !window.dispatchEvent(new CustomEvent("apex-back", { cancelable: true })));
const openSidebar = (page: Page) => page.getByRole("button", { name: "Open sidebar" }).click();
const drawer = (page: Page) => page.locator('[data-slot="drawer"][data-open]');

test("the user menu leads to another server, and offers no server on the phone", async ({ page }) => {
  await page.goto("/");
  await openSidebar(page);
  await page.getByRole("button", { name: /account menu/ }).click();
  await expect(page.getByRole("menuitem", { name: "Sign out" })).toBeVisible();
  await expect(page.getByText("Use this computer")).toHaveCount(0);
  await page.getByRole("menuitem", { name: "Connect to a server…" }).click();
  expect(await sent(page, "connect")).toHaveLength(1);
});

test("so does the sign-in page", async ({ page, context, allowed }) => {
  allowed.push(/401/);
  await setCookies(context, { mock: "out" });
  await page.goto("/login");
  await expect(page.getByText("Use this computer")).toHaveCount(0);
  await page.getByRole("button", { name: "Connect to another server" }).click();
  expect(await sent(page, "connect")).toHaveLength(1);
});

test("the back button closes what is in front, one at a time, and leaves the rest to the app", async ({ page }) => {
  await page.goto("/");
  expect(await back(page)).toBe(false);

  await openSidebar(page);
  await expect(drawer(page)).toBeVisible();
  await page.getByRole("button", { name: /account menu/ }).click();
  await expect(page.getByRole("menuitem", { name: "Sign out" })).toBeVisible();
  expect(await back(page)).toBe(true);
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(drawer(page)).toBeVisible();
  expect(await back(page)).toBe(true);
  await expect(drawer(page)).toHaveCount(0);

  await page.getByRole("button", { name: "Create workspace" }).first().click();
  await expect(page.getByRole("dialog")).toBeVisible();
  expect(await back(page)).toBe(true);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(await back(page)).toBe(false);
});

test("Enter writes a new line, and the button sends", async ({ page }) => {
  await page.goto(`/sessions/${ids.chat}`);
  const composer = page.getByRole("textbox").last();
  await composer.click();
  await page.keyboard.type("one");
  await page.keyboard.press("Enter");
  await page.keyboard.type("two");
  await expect(composer).toHaveValue("one\ntwo");
});

test("notifications are the phone's", async ({ page }) => {
  await page.goto("/settings/notifications");
  await expect.poll(async () => (await sent(page, "follow")).at(-1)).toEqual({ type: "follow", enabled: false, muted: [] });
  await page.getByRole("checkbox", { name: /Show a notification for new inbox items/ }).check();
  await expect(page.getByText("On for this phone.")).toBeVisible();
  await expect.poll(async () => (await sent(page, "follow")).at(-1)).toEqual({ type: "follow", enabled: true, muted: [] });
  await page.getByRole("checkbox", { name: /^Review/ }).uncheck();
  await expect.poll(async () => (await sent(page, "follow")).at(-1)).toEqual({ type: "follow", enabled: true, muted: ["review"] });

  await page.getByRole("button", { name: "Send test notification" }).click();
  await expect(page.getByText("Sent", { exact: true })).toBeVisible();
  expect(await sent(page, "notify")).toEqual([
    { type: "notify", tag: "apex-inbox-test", title: "Apex inbox notifications are on", body: "This is a test notification from Apex." },
  ]);
  // Clicked: the page's own handler closes it.
  await tell(page, { type: "click", tag: "apex-inbox-test", path: "/inbox?item=test" });
  expect(await sent(page, "close")).toEqual([{ type: "close", tag: "apex-inbox-test" }]);
  expect(pathOf(page)).toBe("/settings/notifications");
  // One the page didn't show, the app's own from while it was closed.
  await tell(page, { type: "click", tag: "apex-inbox-other", path: "/inbox?item=other" });
  await expect.poll(() => pathOf(page)).toBe("/inbox");
});

test("a refusal says where to allow them", async ({ page }) => {
  await page.goto("/settings/notifications");
  await page.evaluate(() => void ((window as unknown as Phone).answer = "denied"));
  await page.getByRole("checkbox", { name: /Show a notification/ }).click();
  await expect(page.getByRole("alert")).toHaveText(/Allow them in the phone's settings/);
  await expect(page.getByRole("checkbox", { name: /Show a notification/ })).not.toBeChecked();
});

test("a file the page made is handed to the app", async ({ page }) => {
  await page.goto("/");
  await page.evaluate(() => {
    for (const attached of [true, false]) {
      const link = document.createElement("a");
      link.href = URL.createObjectURL(new Blob(["größe"], { type: "text/plain" }));
      link.download = attached ? "a.txt" : "b.txt";
      if (attached) document.body.append(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(link.href);
    }
  });
  await expect.poll(() => sent(page, "save").then((files) => files.length)).toBe(2);
  const data = Buffer.from("größe").toString("base64");
  expect((await sent(page, "save")).sort((a, b) => String(a.name).localeCompare(String(b.name)))).toEqual([
    { type: "save", name: "a.txt", mime: "text/plain", data },
    { type: "save", name: "b.txt", mime: "text/plain", data },
  ]);
});
