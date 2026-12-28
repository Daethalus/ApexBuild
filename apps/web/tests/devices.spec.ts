// Other devices on the desktop app (docs/architecture.md §5.9): what the
// computer sets and shows, and what a device gets to see.
import type { Page } from "@playwright/test";

import type { PairedDevice, RemoteAccess } from "@apex/protocol/remote-access";

import { expect, pathOf, setCookies, test } from "./app.ts";
import { remoteAccess } from "./mock/api.ts";

const phone: PairedDevice = {
  id: "0e2f6c1a-7a35-4a0c-8f0e-52a4f2b7a001",
  name: "Pixel 8",
  pairedAt: "2026-12-20T10:00:00.000Z",
  lastUsedAt: "2026-12-28T10:00:00.000Z",
  expiresAt: "2027-12-20T10:00:00.000Z",
};

/** A server that remembers, which the test can change. */
async function serve(page: Page, change: Partial<RemoteAccess> = {}) {
  const state = {
    ...remoteAccess(),
    ...change,
    calls: [] as string[],
    codes: ["12345678", "87654321"],
    refuse: null as string | null,
  };
  const answer = ({ settings, addresses, pairing, devices }: RemoteAccess): RemoteAccess => ({
    settings,
    addresses: addresses.map((address) => ({
      ...address,
      open: settings.enabled && settings[address.network] && !address.error,
    })),
    pairing,
    devices,
  });
  await page.route("**/api/remote-access**", (route) => route.fulfill({ json: answer(state) }));
  await page.route("**/api/remote-access", (route) => {
    if (route.request().method() === "PATCH") {
      if (state.refuse) return route.fulfill({ status: 500, json: { error: state.refuse } });
      state.calls.push(`change ${route.request().postData()}`);
      state.settings = { ...state.settings, ...route.request().postDataJSON() };
    }
    return route.fulfill({ json: answer(state) });
  });
  await page.route("**/api/remote-access/pairing", (route) => {
    if (route.request().method() === "DELETE") {
      state.calls.push("cancel");
      state.pairing = null;
      return route.fulfill({ status: 204 });
    }
    const expiresAt = new Date(Date.now() + 5 * 60_000).toISOString();
    state.pairing = { expiresAt };
    return route.fulfill({ status: 201, json: { code: state.codes.shift(), expiresAt } });
  });
  await page.route("**/api/remote-access/devices/*", (route) => {
    const id = route.request().url().split("/").at(-1);
    state.calls.push(`remove ${id}`);
    state.devices = state.devices.filter((device) => device.id !== id);
    return route.fulfill({ status: 204 });
  });
  return state;
}

const group = (page: Page) => page.locator("section").filter({ has: page.getByRole("heading", { name: "Other devices" }) });
const allow = (page: Page) => page.getByRole("checkbox", { name: "Allow other devices to connect" });
const on = { settings: { enabled: true, tailscale: true, lan: false } };

test.beforeEach(({ context }) => setCookies(context, { "mock-mode": "local" }));

test("it is off, and turning it on shows where devices can connect", async ({ page }) => {
  const state = await serve(page);
  await page.goto("/settings/workers");
  await expect(allow(page)).not.toBeChecked();
  await expect(group(page).getByRole("button")).toHaveCount(0);

  await allow(page).focus();
  await page.keyboard.press("Space");
  await expect(allow(page)).toBeChecked();
  await expect(allow(page)).toBeFocused();
  await expect(page.getByRole("checkbox", { name: "Tailscale" })).toBeChecked();
  await expect(page.getByRole("checkbox", { name: "Local network" })).toHaveAccessibleDescription(/isn't encrypted/);
  await expect(group(page).getByText("http://100.101.102.103:47800")).toBeVisible();
  await expect(group(page).getByText("http://192.168.1.20:47800")).toHaveCount(0);
  await page.getByRole("checkbox", { name: "Local network" }).click();
  await expect(group(page).getByText("http://192.168.1.20:47800")).toBeVisible();
  expect(state.calls).toEqual(['change {"enabled":true}', 'change {"lan":true}']);
  // It is no part of the form above, whose bar would ask to save it.
  await expect(page.getByText("You have unsaved changes")).toHaveCount(0);
});

test("it says when a network isn't there, an address doesn't work or a change fails", async ({ page, allowed }) => {
  allowed.push(/500/);
  const state = await serve(page, {
    settings: { enabled: true, tailscale: true, lan: true },
    addresses: [{ network: "lan", url: "http://192.168.1.20:47800", open: false, error: "Another program uses port 47800 there." }],
  });
  await page.goto("/settings/workers");
  await expect(page.getByRole("checkbox", { name: "Tailscale" })).toHaveAccessibleDescription(/Tailscale isn't running on this computer/);
  await expect(group(page).getByText("Doesn't work now: Another program uses port 47800 there.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Pair a device" })).toBeDisabled();
  state.refuse = "The disk is full.";
  await page.getByRole("checkbox", { name: "Tailscale" }).click();
  await expect(group(page).getByRole("alert")).toHaveText("The disk is full.");
  await expect(page.getByRole("checkbox", { name: "Tailscale" })).toBeChecked();
});

test("a device is paired with a code, and removed", async ({ page }) => {
  const state = await serve(page, on);
  await page.goto("/settings/workers");
  await expect(group(page).getByText("No device is paired.")).toBeVisible();
  await page.getByRole("button", { name: "Pair a device" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText("1234 5678")).toBeVisible();
  await expect(dialog.getByText("http://100.101.102.103:47800")).toBeVisible();
  await expect(dialog.getByText(/^Valid for [45]:\d\d/)).toBeVisible();

  // Someone guessed: another code.
  state.pairing = null;
  await expect(dialog.getByText(/entered wrong too often/)).toBeVisible();
  await dialog.getByRole("button", { name: "New code" }).click();
  await expect(dialog.getByText("8765 4321")).toBeVisible();

  state.pairing = null;
  state.devices = [phone];
  await expect(dialog.getByRole("heading", { name: "Pixel 8 is paired" })).toBeVisible();
  await dialog.getByRole("button", { name: "Done" }).click();
  await expect(group(page).getByText("Pixel 8")).toBeVisible();
  // The used code needs no cancelling.
  expect(state.calls).toEqual([]);

  await page.getByRole("button", { name: "Remove Pixel 8" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Remove device" }).click();
  await expect(group(page).getByText("No device is paired.")).toBeVisible();
  expect(state.calls).toEqual([`remove ${phone.id}`]);
});

test("closing the dialog ends the code", async ({ page }) => {
  const state = await serve(page, on);
  await page.goto("/settings/workers");
  await page.getByRole("button", { name: "Pair a device" }).click();
  await expect(page.getByRole("dialog").getByText("1234 5678")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect.poll(() => state.calls).toEqual(["cancel"]);
});

test("turned off, paired devices can still be removed", async ({ page }) => {
  await serve(page, { devices: [phone] });
  await page.goto("/settings/workers");
  await expect(group(page).getByRole("button", { name: "Remove Pixel 8" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Pair a device" })).toHaveCount(0);
});

test("a server for a team has no such setting", async ({ page, context }) => {
  await setCookies(context, { "mock-mode": "server" });
  await page.goto("/settings/workers/local");
  await expect(page.getByRole("heading", { name: "Where agents run" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Other devices" })).toHaveCount(0);
});

test.describe("on a phone", () => {
  test.use({ viewport: { width: 390, height: 800 } });
  test.beforeEach(({ context }) => setCookies(context, { "mock-device": "1" }));

  test("the sign-in is a code", async ({ page, context, allowed }) => {
    allowed.push(/401/, /403/);
    await setCookies(context, { mock: "out" });
    const sent: unknown[] = [];
    await page.route("**/api/auth/pair", async (route) => {
      sent.push(route.request().postDataJSON());
      if (sent.length === 1) return route.fulfill({ status: 403, json: { error: "This code is wrong or no longer valid." } });
      await setCookies(context, { mock: "admin" });
      return route.fulfill({ json: { user: { setupDone: true } } });
    });
    await page.goto("/tasks");
    await expect(page.getByRole("heading", { name: "Pair this device" })).toBeVisible();
    await expect(page.locator("body")).not.toContainText(/password|email/i);
    const code = page.getByLabel("Code");
    const pair = page.getByRole("button", { name: "Pair", exact: true });
    await code.pressSequentially("1234");
    await expect(pair).toBeDisabled();
    await code.pressSequentially("5670");
    await expect(code).toHaveValue("1234 5670");
    await pair.click();
    await expect(page.getByRole("alert")).toHaveText("This code is wrong or no longer valid.");
    // Pasted as the computer shows it.
    await code.fill("1234 5678");
    await expect(page.getByRole("alert")).toHaveCount(0);
    await code.press("Enter");
    await expect(page.getByRole("heading", { name: "Overview", level: 1 })).toBeVisible();
    expect(sent).toEqual([{ code: "12345670" }, { code: "12345678" }]);
  });

  test("the computer's settings leave out what only the computer sets", async ({ page }) => {
    await page.goto("/settings/workers");
    await expect(page.getByText(/settings of the computer ApexBuild runs on/)).toBeVisible();
    await expect(page.getByRole("heading", { name: "Other devices" })).toHaveCount(0);
    const access = page.getByRole("checkbox", { name: "Full access to this computer" });
    await expect(access).toBeDisabled();
    await expect(access).toHaveAccessibleDescription(/only be turned on at the computer itself/);
    await expect(page.getByRole("checkbox", { name: "Run agents on this computer" })).toBeEnabled();

    await page.goto("/settings/api-keys");
    await expect(page.getByText(/Keys are created, and MCP clients connected, on the computer/)).toBeVisible();
    await expect(page.getByText("Create one above")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Create key" })).toHaveCount(0);
    await expect(page.getByLabel("MCP server URL")).toHaveCount(0);
  });

  test("it can unpair itself", async ({ page, allowed }) => {
    allowed.push(/401/);
    await page.goto("/");
    await page.getByRole("button", { name: "Open sidebar" }).click();
    await page.getByRole("button", { name: /account menu/ }).click();
    await expect(page.getByRole("menuitem", { name: "Sign out" })).toHaveCount(0);
    await page.getByRole("menuitem", { name: "Unpair this device" }).click();
    await expect.poll(() => pathOf(page)).toBe("/login");
    await expect(page.getByRole("heading", { name: "Pair this device" })).toBeVisible();
  });
});

test("ids and copying work without a secure context", async ({ page }) => {
  // What a browser leaves out over plain http from another computer.
  await page.addInitScript(() => {
    Object.defineProperty(Crypto.prototype, "randomUUID", { value: undefined, configurable: true, writable: true });
    Object.defineProperty(Navigator.prototype, "clipboard", { value: undefined, configurable: true });
  });
  await serve(page, on);
  await page.goto("/settings/workers");
  const ids = await page.evaluate(() => [crypto.randomUUID(), crypto.randomUUID()]);
  for (const id of ids) expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  expect(ids[0]).not.toBe(ids[1]);

  const copy = page.getByRole("button", { name: "Copy http://100.101.102.103:47800" });
  await copy.click();
  await expect(page.getByRole("button", { name: "Copied" })).toBeFocused();
  await allow(page).focus();
  await page.evaluate(() => document.body.append(Object.assign(document.createElement("textarea"), { id: "paste" })));
  await page.locator("#paste").focus();
  await page.keyboard.press("ControlOrMeta+V");
  await expect(page.locator("#paste")).toHaveValue("http://100.101.102.103:47800");
});
