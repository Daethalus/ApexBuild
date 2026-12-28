// A phone on the desktop app (docs/architecture.md §5.9): the built server, reached
// at this machine's address in its network, over plain http as people do it.
import { networkInterfaces } from "node:os";

import { devices } from "@playwright/test";

import { Api, expect, openBrowser, say, script, test, Watch } from "./app.ts";

const lan = Object.values(networkInterfaces())
  .flat()
  .find((info) => info?.family === "IPv4" && /^(10|192\.168|172\.(1[6-9]|2\d|3[01]))\./.test(info.address))?.address;

test.use({ mode: "local" });
test.skip(!lan, "This machine is in no private network.");

test("a phone is paired, chats with an agent, and is out when it is removed", async ({ browser, emptyServer: server }) => {
  const watch = new Watch(server.url);
  const context = await openBrowser(browser, server, watch);
  const computer = await context.newPage();
  await computer.goto(`/api/auth/local?token=${server.launchToken}`);
  await computer.getByRole("button", { name: "Continue to dashboard" }).click();
  await expect(computer.getByRole("heading", { name: "Overview", level: 1 })).toBeVisible();
  const api = new Api(context.request, server.url);
  const team = await api.workspace("Home");
  await api.post(`/api/workspaces/${team.slug}/agents`, {
    name: "Helper",
    role: "manager",
    instructions: "",
    runtimes: [{ runtime: "scripted", model: "scripted" }],
  });

  const url = `http://${lan}:${new URL(server.url).port}`;
  const phoneContext = await browser.newContext({ ...devices["Pixel 5"], baseURL: url, colorScheme: "dark" });
  const phone = await phoneContext.newPage();
  const errors: string[] = [];
  phone.on("pageerror", (error) => errors.push(error.message));
  // Nothing answers until it is allowed.
  await expect(phone.goto("/")).rejects.toThrow(/ERR_CONNECTION_REFUSED/);

  await computer.goto("/settings/workers");
  await computer.getByRole("checkbox", { name: "Allow other devices to connect" }).click();
  await computer.getByRole("checkbox", { name: "Local network" }).click();
  await expect(computer.getByText(url, { exact: true })).toBeVisible();
  await computer.getByRole("button", { name: "Pair a device" }).click();
  const dialog = computer.getByRole("dialog");
  const shown = dialog.getByText(/^\d{4} \d{4}$/);
  await expect(shown).toBeVisible();
  const code = (await shown.textContent())!;

  await phone.goto("/sessions");
  expect(await phone.evaluate(() => isSecureContext)).toBe(false);
  await phone.getByLabel("Code").fill(code);
  await phone.getByRole("button", { name: "Pair", exact: true }).click();
  await expect(phone.getByRole("heading", { name: "Overview", level: 1 })).toBeVisible();
  await expect(dialog.getByRole("heading", { name: "Chrome on Android is paired" })).toBeVisible();
  await dialog.getByRole("button", { name: "Done" }).click();

  await phone.goto("/sessions");
  await say(phone, script({ title: "From the phone" }, { reply: "Hello, phone." }));
  await expect(phone.getByText("Hello, phone.", { exact: true })).toBeVisible();
  const chat = phone.url();

  await computer.getByRole("button", { name: "Remove Chrome on Android" }).click();
  await computer.getByRole("dialog").getByRole("button", { name: "Remove device" }).click();
  await expect(computer.getByText("No device is paired.")).toBeVisible();
  await phone.goto(chat);
  await expect(phone.getByRole("heading", { name: "Pair this device" })).toBeVisible();
  expect(errors).toEqual([]);
  expect(watch.problems).toEqual([]);
});
