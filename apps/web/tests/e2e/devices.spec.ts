// A phone on the desktop app (docs/architecture.md §5.9), in its browser and in the
// Android app: the built server, reached at this machine's address in its network,
// over plain http as people do it.
import { networkInterfaces } from "node:os";

import { devices } from "@playwright/test";

import { inMobileApp, sent, tell, webViewAgent } from "../mobile-app.ts";
import { Api, composer, expect, openBrowser, pathOf, say, script, test, Watch } from "./app.ts";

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

test("the Android app is paired, tells about the inbox, and unpairs itself", async ({ browser, emptyServer: server }) => {
  const watch = new Watch(server.url);
  const context = await openBrowser(browser, server, watch);
  const computer = await context.newPage();
  await computer.goto(`/api/auth/local?token=${server.launchToken}`);
  const api = new Api(context.request, server.url);
  const team = await api.workspace("Home");
  await api.agent(team.slug, "Helper");
  const url = `http://${lan}:${new URL(server.url).port}`;
  await api.patch("/api/remote-access", { enabled: true, lan: true });

  // What the app asks before it opens the server (Http.kt).
  const options = await fetch(`${url}/api/auth/options`, { headers: { Accept: "application/json" }, redirect: "manual" });
  expect(options.status).toBe(200);
  expect(await options.json()).toMatchObject({ mode: "local", pairing: true });

  const appContext = await browser.newContext({
    ...devices["Pixel 5"],
    baseURL: url,
    colorScheme: "dark",
    userAgent: webViewAgent("Pixel 8"),
  });
  await inMobileApp(appContext);
  const app = await appContext.newPage();
  const errors: string[] = [];
  app.on("pageerror", (error) => errors.push(error.message));
  await app.goto("/");
  await expect(app.getByRole("heading", { name: "Pair this device" })).toBeVisible();
  // The way out of a server that isn't the wanted one.
  await app.getByRole("button", { name: "Connect to another server" }).click();
  expect(await sent(app, "connect")).toHaveLength(1);
  await expect(app.getByText("Use this computer")).toHaveCount(0);

  const { code } = await api.post<{ code: string }>("/api/remote-access/pairing");
  await app.getByLabel("Code").fill(code);
  await app.getByRole("button", { name: "Pair", exact: true }).click();
  const setup = app.getByRole("button", { name: "Continue to dashboard" });
  await setup.click();
  await expect(app.getByRole("heading", { name: "Overview", level: 1 })).toBeVisible();
  expect((await api.get<{ devices: { name: string }[] }>("/api/remote-access")).devices.map(({ name }) => name)).toEqual(["Pixel 8"]);

  // A browser has no notifications over plain http. The app does.
  expect(await app.evaluate(() => isSecureContext)).toBe(false);
  await app.goto("/settings/notifications");
  await app.getByRole("checkbox", { name: "Show a notification for new inbox items" }).check();
  await expect(app.getByText("On for this phone.")).toBeVisible();
  await expect.poll(async () => (await sent(app, "follow")).at(-1)).toEqual({ type: "follow", enabled: true, muted: [] });

  await app.goto("/sessions");
  await expect(composer(app)).toBeVisible();
  const before = Date.now();
  await composer(app).fill(script({ title: "From the app" }, { error: "It broke." }));
  await composer(app).press("Enter");
  // A new line, not a message.
  await expect(composer(app)).toHaveValue(/\n$/);
  await app.getByRole("button", { name: "Submit" }).filter({ visible: true }).click();
  await expect.poll(async () => (await api.get<{ unread: number }>("/api/inbox")).unread).toBe(1);

  // What the app reads by itself while it is closed (InboxJob.kt): with the page's cookie and nothing else.
  const cookie = (await appContext.cookies(url)).map(({ name, value }) => `${name}=${value}`).join("; ");
  const inbox = (cookie?: string) =>
    fetch(`${url}/api/inbox`, { headers: { Accept: "application/json", ...(cookie && { Cookie: cookie }) }, redirect: "manual" });
  const answer = await inbox(cookie);
  expect(answer.status).toBe(200);
  expect(Date.parse(answer.headers.get("date")!)).toBeGreaterThan(0);
  const { items } = (await answer.json()) as { items: Record<string, unknown>[] };
  expect(items).toEqual([
    expect.objectContaining({ id: expect.stringMatching(/^[A-Za-z0-9-]+$/), kind: "failure", title: expect.any(String), unread: true }),
  ]);
  expect(Date.parse(items[0].when as string)).toBeGreaterThan(before);
  expect((await inbox()).status).toBe(401);

  // The open page tells the phone, which then opens the item.
  await expect.poll(async () => {
    await app.evaluate(() => window.dispatchEvent(new Event("focus")));
    return (await sent(app, "notify")).length;
  }).toBe(1);
  const [notification] = await sent(app, "notify");
  expect(notification).toMatchObject({ tag: `apex-inbox-${items[0].id}`, title: items[0].title });
  await tell(app, { type: "click", tag: notification.tag, path: `/inbox?item=${items[0].id}` });
  await expect.poll(() => pathOf(app)).toBe("/inbox");

  await app.getByRole("button", { name: "Open sidebar" }).filter({ visible: true }).click();
  await app.getByRole("button", { name: /account menu/ }).click();
  await expect(app.getByRole("menuitem", { name: "Connect to a server…" })).toBeVisible();
  await expect(app.getByText("Use this computer")).toHaveCount(0);
  await app.getByRole("menuitem", { name: "Unpair this device" }).click();
  await expect(app.getByRole("heading", { name: "Pair this device" })).toBeVisible();
  // The app's check of the inbox ends with it.
  expect((await inbox(cookie)).status).toBe(401);
  expect((await api.get<{ devices: unknown[] }>("/api/remote-access")).devices).toEqual([]);
  expect(errors).toEqual([]);
  expect(watch.problems).toEqual([]);
});
