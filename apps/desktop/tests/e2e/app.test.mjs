// The app itself, driven by Playwright under a display (xvfb-run on Linux).
//
//   APEX_E2E_EXECUTABLE   test a packaged app (its binary) instead of the source
//   APEX_E2E_SHOTS        directory to write screenshots to
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import path from "node:path";
import { after, afterEach, describe, it } from "node:test";

import { _electron } from "playwright";

import { killApp, rememberProcess } from "../app-process.mjs";
import { keepFailure } from "../keep-failure.mjs";

const desktop = path.resolve(import.meta.dirname, "../..");
const fake = path.join(desktop, "tests/fake-server.mjs");
const packaged = process.env.APEX_E2E_EXECUTABLE;
const executable = packaged ?? createRequire(import.meta.url)("electron");
// The real path: the temporary directory is a link on macOS and a short (8.3)
// name on Windows, and the app reports paths in full.
const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "apex-desktop-e2e-")));
// Chromium refuses its sandbox to root.
const flags = process.getuid?.() === 0 ? ["--no-sandbox"] : [];
const cleanups = [];

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return process.platform !== "linux" || !/^State:\s+Z/m.test(readFileSync(`/proc/${pid}/status`, "utf8"));
  } catch {
    return false;
  }
};

async function until(check, what, timeout = 20_000) {
  const end = Date.now() + timeout;
  for (;;) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      if (Date.now() > end) throw error;
    }
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** A fake online server (or OAuth provider) of its own. */
function remoteServer(env = {}, port = 0) {
  const child = spawn(process.execPath, [fake], {
    env: { ...process.env, APEX_MODE: "server", APEX_PORT: String(port), APEX_DATA_DIR: mkdtempSync(path.join(root, "remote-")), ...env },
    stdio: ["ignore", "pipe", "inherit"],
  });
  cleanups.push(() => child.kill("SIGKILL"));
  return new Promise((resolve, reject) => {
    child.stdout.on("data", (data) => {
      const match = String(data).match(/APEX_READY (.*)/);
      if (match) resolve({ url: JSON.parse(match[1]).url, stop: () => new Promise((r) => (child.once("exit", r), child.kill("SIGTERM"))) });
    });
    child.once("exit", () => reject(new Error("The fake server did not start")));
  });
}

/** Someone's data directory. `settings` null: the app was never started there. */
function profile(settings = { mode: "local" }) {
  const userData = mkdtempSync(path.join(root, "user-"));
  if (settings) writeFileSync(path.join(userData, "settings.json"), JSON.stringify(settings));
  return { userData, pids: path.join(userData, "pids") };
}

function appEnv({ pids }, env) {
  return {
    ...process.env,
    APEX_DESKTOP_SERVER_ENTRY: fake,
    APEX_DESKTOP_WEB_DIR: path.join(root, "no-web"),
    FAKE_PID_DIR: pids,
    FAKE_IGNORE_WEB: "1",
    ...env,
  };
}

const hook = path.join(desktop, "tests/tray-hook.cjs");
const appArgs = ({ userData }) => [...flags, ...(packaged ? [] : ["-r", hook, desktop]), `--user-data-dir=${userData}`];

let running = null;
async function launch(user, env = {}) {
  const app = await _electron.launch({ executablePath: executable, args: appArgs(user), env: appEnv(user, env) });
  running = app;
  let output = "";
  for (const stream of [app.process().stdout, app.process().stderr]) stream.on("data", (d) => (output += d));
  app.output = () => output;
  await rememberProcess(app);
  // Record instead of opening a browser, a folder or a question.
  await app.evaluate(({ shell, dialog }) => {
    const seen = (globalThis.seen = { external: [], folders: [], questions: [], answer: 0 });
    shell.openExternal = async (url) => void seen.external.push(url);
    shell.openPath = async (folder) => (seen.folders.push(folder), "");
    dialog.showMessageBox = async (...args) => (seen.questions.push(args.at(-1).message), { response: seen.answer });
  });
  return app;
}

const seen = (app) => app.evaluate(() => globalThis.seen);
const windows = (app) => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length);

const visible = (app) => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((w) => w.isVisible()));
/** Closes the main window as its close button does. */
async function closeWindow(app) {
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
  await until(async () => (await visible(app)).join() === "false", "the window to be hidden");
}
const shown = (app) => until(async () => (await visible(app)).join() === "true", "the window to be shown");

/** The window whose page matches. Changing server replaces the window, so look it up each time. */
const pageWhere = (app, match, what) => until(() => app.windows().find((p) => !p.isClosed() && match(p.url())), what);
const serverPage = async (app, origin) => {
  const page = await pageWhere(app, (url) => (origin ? url.startsWith(origin) : /^http:\/\/127\.0\.0\.1:\d+\/$/.test(url)), `the page of ${origin ?? "the local server"}`);
  await page.waitForSelector("#mode");
  return page;
};
const statusPage = async (app, title) => {
  const page = await pageWhere(app, (url) => url.endsWith("status.html"), "the status page");
  await until(async () => (await page.locator("#title").textContent()).includes(title), `the status "${title}"`);
  return page;
};
const click = (app, id) => app.evaluate(({ Menu }, id) => Menu.getApplicationMenu().getMenuItemById(id).click(), id);
const welcomePage = async (app) => {
  const page = await pageWhere(app, (url) => url.endsWith("welcome.html"), "the welcome page");
  await page.waitForSelector("#local");
  return page;
};
/** What a server's page is given: the user menu's "Use this computer" and "Connect to a server…". */
const bridge = (page) => page.evaluate(() => window.apexDesktop && { local: window.apexDesktop.local, calls: Object.keys(window.apexDesktop).sort() });
/** Not waited for: from an online server's page, the window it answers to is replaced. */
const useLocal = (page) => page.evaluate(() => void window.apexDesktop.useLocal());
const openDialog = async (app, page) => {
  await page.evaluate(() => window.apexDesktop.connect());
  const dialog = await pageWhere(app, (url) => url.endsWith("connect.html"), "the dialog");
  await dialog.waitForSelector("#url");
  return dialog;
};

const pids = (user) => readdirSync(user.pids).flatMap((f) => JSON.parse(readFileSync(path.join(user.pids, f), "utf8")));
const info = (page) => page.evaluate(() => fetch("/__test/info").then((r) => r.json()));
const settingsOf = (user) => JSON.parse(readFileSync(path.join(user.userData, "settings.json"), "utf8"));

async function quit(app) {
  const child = app.process();
  const exited = child.exitCode !== null || child.signalCode !== null ? Promise.resolve() : new Promise((r) => child.once("exit", r));
  await app.evaluate(({ app }) => void setImmediate(() => app.quit())).catch(() => {});
  await exited;
  running = null;
}

async function nothingLeft(user) {
  const all = pids(user);
  assert.ok(all.length >= 3);
  await until(() => !all.some(alive), `processes ${all.filter(alive)} to end`, 5000);
}

async function shot(page, name) {
  const directory = process.env.APEX_E2E_SHOTS;
  if (!directory) return;
  mkdirSync(directory, { recursive: true });
  await page.screenshot({ path: path.join(directory, `${name}.png`) });
}

afterEach(async (test) => {
  await keepFailure(test, running);
  if (running) {
    killApp(running);
    running = null;
  }
});
after(() => {
  for (const cleanup of cleanups) cleanup();
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

describe("desktop app", { timeout: 180_000 }, () => {
  it("asks on the first start where to work, and starts nothing before", async () => {
    const user = profile(null);
    let app = await launch(user);
    let page = await welcomePage(app);
    await shot(page, "welcome");
    assert.equal(existsSync(user.pids), false, "no server yet");
    // Moving the window saves the settings: that is no choice.
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1000, 700));
    await quit(app);
    assert.equal(settingsOf(user).mode, null);

    app = await launch(user);
    page = await welcomePage(app);
    // Looking at the dialog isn't one either.
    await page.click("#connect");
    const dialog = await pageWhere(app, (url) => url.endsWith("connect.html"), "the dialog");
    await dialog.waitForSelector("#url");
    await dialog.click("#cancel").catch(() => {});
    await until(async () => (await windows(app)) === 1, "the dialog to close");
    assert.equal(settingsOf(user).mode, null);
    await page.click("#local");
    page = await serverPage(app);
    assert.equal(settingsOf(user).mode, "local");
    await quit(app);

    app = await launch(user);
    await serverPage(app);
    await quit(app);
    await nothingLeft(user);
  });

  it("goes from the first start to a server without starting its own", async () => {
    const remote = await remoteServer();
    const user = profile(null);
    const app = await launch(user);
    await (await welcomePage(app)).click("#connect");
    const dialog = await pageWhere(app, (url) => url.endsWith("connect.html"), "the dialog");
    await dialog.waitForSelector("#url");
    await dialog.fill("#url", remote.url);
    await dialog.click("#submit").catch(() => {});
    await serverPage(app, remote.url);
    assert.equal(await windows(app), 1);
    assert.equal((await seen(app)).questions.length, 0, "there is nothing to stop");
    assert.equal(existsSync(user.pids), false, "no server of its own");
    assert.equal(settingsOf(user).mode, "remote");
    await quit(app);
  });

  it("has no File menu, and keeps what else was in it", async () => {
    const app = await launch(profile());
    await serverPage(app);
    const menu = await app.evaluate(({ Menu }) =>
      Menu.getApplicationMenu().items.map(({ label, submenu }) => ({ label, items: submenu.items.map((item) => item.role ?? item.id).filter(Boolean) })),
    );
    const labels = menu.map(({ label }) => label);
    assert.deepEqual(process.platform === "darwin" ? labels.slice(1) : labels, ["Edit", "View", "Window", "Help"]);
    const items = menu.flatMap(({ items }) => items);
    for (const item of ["close", "quit", "open-logs", "open-data", "home"]) assert.ok(items.includes(item), item);
    for (const item of ["use-local", "connect"]) assert.ok(!items.includes(item), item);
    await quit(app);
  });

  it("starts the server, signs in, and quits leaving no process", async () => {
    const user = profile();
    const app = await launch(user);
    const page = await serverPage(app);
    assert.equal(await page.locator("#mode").textContent(), "local");
    const state = await info(page);
    assert.equal(state.signedIn, true);
    assert.equal(state.env.ELECTRON_RUN_AS_NODE, "1");
    assert.equal(state.env.APEX_MODE, "local");
    assert.equal(state.env.APEX_DATA_DIR, path.join(user.userData, "data"));
    assert.ok(state.electron, "the server runs on Electron's Node");
    assert.equal(state.tokenLength, 43);
    // Only a packaged app says where the agent runtimes' files are (docs/architecture.md §7).
    for (const name of ["APEX_CLAUDE_PATH", "APEX_CODEX_PATH", "PI_PACKAGE_DIR"]) {
      if (packaged) assert.ok(existsSync(state.env[name]) && state.env[name].startsWith(path.dirname(packaged)), `${name}: ${state.env[name]}`);
      else assert.equal(state.env[name], process.env[name]);
    }
    assert.deepEqual(await bridge(page), { local: true, calls: ["connect", "local", "useLocal"] });
    assert.equal(await page.evaluate(() => typeof window.require + typeof window.process), "undefinedundefined");
    // The launch URL is not in the history.
    assert.equal(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.navigationHistory.length()), 1);
    const window = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getBackgroundColor());
    assert.equal(window.toLowerCase(), "#0a0a0a");
    await shot(page, "local");
    assert.equal(settingsOf(user).port, Number(new URL(page.url()).port));

    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setBounds({ x: 40, y: 50, width: 900, height: 640 }));
    await new Promise((r) => setTimeout(r, 300));
    await click(app, "open-logs");
    await click(app, "open-data");
    // macOS keeps logs in ~/Library/Logs, the others under userData.
    const logsDir = await app.evaluate(({ app }) => app.getPath("logs"));
    if (process.platform !== "darwin") assert.equal(logsDir, path.join(user.userData, "logs"));
    assert.deepEqual((await seen(app)).folders, [logsDir, path.join(user.userData, "data")]);

    await quit(app);
    await nothingLeft(user);
    assert.equal(settingsOf(user).window.width, 900);
    const logs = ["server.log", "desktop.log"]
      .map((f) => {
        try {
          return readFileSync(path.join(logsDir, f), "utf8");
        } catch {
          return "";
        }
      })
      .join("");
    assert.match(logs, /APEX_READY/);
    assert.match(logs, /token=\[redacted\]/);
    assert.match(logs, /stopped cleanly/);
    assert.doesNotMatch(logs + app.output(), /token=[A-Za-z0-9_-]{20}/);
  });

  it("uses the same port and size again", async () => {
    const user = profile();
    let app = await launch(user);
    const first = (await serverPage(app)).url();
    // Low enough for GitHub's Mac: macOS makes a new window fit the screen.
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1000, 600));
    await quit(app);
    app = await launch(user);
    assert.equal((await serverPage(app)).url(), first);
    assert.deepEqual(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getSize()), [1000, 600]);
    await quit(app);
  });

  it("waits for its usual port when the last server is still leaving it", async () => {
    const user = profile();
    let app = await launch(user);
    const first = (await serverPage(app)).url();
    await quit(app);

    const last = createServer((socket) => socket.on("error", () => {}));
    await new Promise((resolve, reject) => last.once("error", reject).listen(Number(new URL(first).port), "127.0.0.1", resolve));
    try {
      const servers = readdirSync(user.pids).length;
      app = await launch(user);
      await statusPage(app, "Starting");
      await new Promise((r) => setTimeout(r, 1000));
      assert.equal(readdirSync(user.pids).length, servers, "no server on another port");
    } finally {
      last.close();
    }
    assert.equal((await serverPage(app)).url(), first);
    await quit(app);

    // Quitting doesn't wait for the port.
    const taken = createServer((socket) => socket.on("error", () => {}));
    await new Promise((resolve, reject) => taken.once("error", reject).listen(Number(new URL(first).port), "127.0.0.1", resolve));
    try {
      app = await launch(user);
      await statusPage(app, "Starting");
      const start = Date.now();
      await quit(app);
      assert.ok(Date.now() - start < 5000, `it took ${Date.now() - start} ms`);
    } finally {
      taken.close();
    }
  });

  /** `end` makes the app leave; then nothing of it may remain. */
  async function endsCompletely(end) {
    const user = profile();
    const app = await launch(user);
    await serverPage(app);
    const child = app.process();
    const exited = new Promise((r) => child.once("exit", r));
    await end(app);
    await exited;
    running = null;
    await nothingLeft(user);
  }

  it("keeps the page and the server when the window is closed", async () => {
    const user = profile();
    const app = await launch(user);
    const page = await serverPage(app);
    const { pid } = await info(page);
    await page.evaluate(() => (window.kept = true));
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1000, 700));
    await closeWindow(app);
    assert.equal(settingsOf(user).window.width, 1000);
    assert.equal((await info(page)).pid, pid);

    // What a click on a notification does.
    await page.evaluate(() => window.focus());
    await shown(app);
    assert.equal(await page.evaluate(() => window.kept), true, "the same page, not loaded again");

    await closeWindow(app);
    const second = spawn(executable, appArgs(user), { env: appEnv(user, {}), stdio: "ignore" });
    await new Promise((r) => second.once("exit", r));
    await shown(app);

    // A server that dies meanwhile doesn't bring the window up; its error waits there.
    await closeWindow(app);
    await page.evaluate(() => fetch("/__test/crash"));
    await statusPage(app, "The local server stopped");
    assert.deepEqual(await visible(app), [false]);
    for (const pid of pids(user)) if (alive(pid)) process.kill(pid, "SIGKILL");
    await quit(app);
    assert.equal(settingsOf(user).window.width, 1000);
  });

  it("opens and quits from the tray", { skip: packaged && "a packaged app can't be given the hook" }, () =>
    endsCompletely(async (app) => {
      const choose = (id) => app.evaluate((_electron, id) => void setImmediate(() => globalThis.tray.menu.getMenuItemById(id).click()), id);
      assert.deepEqual(
        await app.evaluate(() => globalThis.tray.menu.items.filter((item) => item.type !== "separator").map((item) => item.label)),
        ["Open ApexBuild", "Quit"],
      );
      await closeWindow(app);
      await choose("open");
      await shown(app);
      if (process.platform !== "darwin") {
        await closeWindow(app);
        await app.evaluate(() => void globalThis.tray.icon.emit("click"));
        await shown(app);
      }
      await closeWindow(app);
      await choose("quit");
    }),
  );

  it("stops the server on SIGTERM", () => endsCompletely((app) => killApp(app, "SIGTERM")));

  it("focuses the window on a second start", async () => {
    const user = profile();
    const app = await launch(user);
    await serverPage(app);
    await app.evaluate(({ app, BrowserWindow }) => {
      app.on("second-instance", () => (globalThis.seen.second = true));
      BrowserWindow.getAllWindows()[0].minimize();
    });
    const second = spawn(executable, appArgs(user), { env: appEnv(user, {}), stdio: "ignore" });
    const code = await new Promise((r) => second.once("exit", r));
    assert.equal(code, 0);
    await until(async () => (await seen(app)).second, "the second instance");
    assert.equal(await windows(app), 1);
    assert.equal(readdirSync(user.pids).length, 1, "no second server");
    await quit(app);
  });

  it("shows an error page when the server dies, and restarts it", async () => {
    const user = profile();
    const app = await launch(user);
    let page = await serverPage(app);
    const url = page.url();
    const before = (await info(page)).pid;
    await page.evaluate(() => fetch("/__test/crash"));
    page = await statusPage(app, "The local server stopped");
    assert.match(await page.locator("#message").textContent(), /code 7/);
    assert.match(await page.locator("#log").textContent(), /crashed on purpose/);
    assert.doesNotMatch(await page.locator("#log").textContent(), /token=[A-Za-z0-9_-]{20}/);
    await shot(page, "server-stopped");
    // The one that left the process group outlives a crash (the server's job to prevent).
    for (const pid of pids(user)) if (alive(pid)) process.kill(pid, "SIGKILL");
    await page.getByRole("button", { name: "Restart" }).click();
    page = await serverPage(app);
    assert.equal(page.url(), url, "same port");
    const state = await info(page);
    assert.notEqual(state.pid, before);
    assert.equal(state.signedIn, true);
    await quit(app);
    await nothingLeft(user);
  });

  it("shows why the server could not start", async () => {
    const user = profile();
    const reason = "This database was made by another development version of ApexBuild, so this one can't open it.";
    const app = await launch(user, { FAKE_FAIL_START: reason });
    const page = await statusPage(app, "could not start");
    assert.equal(await page.locator("#message").textContent(), reason);
    assert.match(await page.locator("#log").textContent(), /exited with code 1/);
    await shot(page, "start-failed");
    await quit(app);
  });

  it("keeps a page on its server, and lets a sign-in leave and return", async () => {
    const provider = await remoteServer();
    const user = profile();
    const app = await launch(user, { FAKE_PROVIDER: provider.url });
    let page = await serverPage(app);
    const home = page.url();

    // Clicked from the page: Playwright's click waits for the navigation the app refuses.
    const press = (selector) => page.evaluate((s) => document.querySelector(s).click(), selector);
    await press("#external");
    await press("#blank");
    await until(async () => (await seen(app)).external.length === 2, "two external links");
    assert.deepEqual((await seen(app)).external, ["https://example.com/docs", "https://example.com/blank"]);
    await press("#file");
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(page.url(), home);
    assert.equal(await windows(app), 1);

    // Permissions: notifications and clipboard writes only.
    const permissions = await page.evaluate(async () => ({
      notifications: Notification.permission,
      write: await navigator.clipboard.writeText("x").then(() => "ok", () => "no"),
      camera: await navigator.mediaDevices.getUserMedia({ video: true }).then(() => "ok", () => "no"),
      location: (await navigator.permissions.query({ name: "geolocation" })).state,
    }));
    assert.deepEqual(permissions, { notifications: "granted", write: "ok", camera: "no", location: "denied" });

    // Server redirect → provider → another provider page → callback, all in the window.
    for (const link of ["#oauth", "#assign"]) {
      await press(link);
      await page.waitForURL((url) => url.href.startsWith(`${provider.url}/authorize`));
      assert.equal(await page.evaluate(() => typeof window.apexDesktop), "undefined");
      await press("#continue");
      await page.waitForURL((url) => url.href.startsWith(`${provider.url}/two-factor`));
      await press("#continue");
      await page.waitForSelector("#result");
      if (link === "#oauth") assert.equal(await page.locator("#result").textContent(), "connected", "cookies came along");
      assert.ok(page.url().startsWith(home));
      // The flow is over: the provider is an outside site again.
      await page.goto(home);
    }
    assert.equal((await seen(app)).external.length, 2);
    await page.evaluate((url) => location.assign(url), `${provider.url}/two-factor`);
    await until(async () => (await seen(app)).external.length === 3, "the link to open outside");
    assert.equal(page.url(), home);
    await quit(app);
  });

  it("connects to an online server from the dialog, and back", async () => {
    const remote = await remoteServer();
    const user = profile();
    const app = await launch(user);
    let page = await serverPage(app);
    const local = page.url();
    const localPid = (await info(page)).pid;
    await page.evaluate(() => localStorage.setItem("where", "local"));

    // Already here: nothing happens.
    await useLocal(page);
    const dialog = await openDialog(app, page);
    assert.equal(await dialog.evaluate(() => typeof window.apexDesktop), "object");
    // A bundled page can't call another page's channel.
    await assert.rejects(dialog.evaluate(() => window.apexDesktop.status()), /Refused/);

    await dialog.fill("#url", "http://example.com");
    await dialog.click("#submit");
    await until(async () => (await dialog.locator("#error").textContent()).includes("Use https"), "the https error");
    await dialog.fill("#url", "http://127.0.0.1:1");
    await dialog.click("#submit");
    await until(async () => (await dialog.locator("#error").textContent()).includes("Could not reach"), "the unreachable error");
    await shot(dialog, "connect");

    // Cancelling the confirmation keeps the local server.
    await app.evaluate(() => (globalThis.seen.answer = 1));
    await dialog.fill("#url", remote.url);
    await dialog.click("#submit");
    await until(async () => (await seen(app)).questions.length === 1, "the question");
    await new Promise((r) => setTimeout(r, 300));
    assert.ok(alive(localPid));

    await app.evaluate(() => (globalThis.seen.answer = 0));
    await dialog.click("#submit");
    page = await serverPage(app, remote.url);
    assert.equal(await page.locator("#mode").textContent(), "server");
    assert.deepEqual(await bridge(page), { local: false, calls: ["connect", "local", "useLocal"] });
    await until(() => !alive(localPid), "the local server to stop");
    assert.equal(await windows(app), 1);
    assert.equal((await info(page)).signedIn, false);
    assert.equal(await app.evaluate(({ BrowserWindow, session }, origin) => {
      const contents = BrowserWindow.getAllWindows()[0].webContents;
      return contents.session === session.fromPartition(`persist:server-${encodeURIComponent(origin)}`);
    }, remote.url), true, "its own partition");
    assert.equal(settingsOf(user).mode, "remote");
    assert.deepEqual(settingsOf(user).recentServers, [remote.url]);
    await quit(app);

    // Remembered, and no local server meanwhile.
    const servers = readdirSync(user.pids).length;
    const again = await launch(user);
    page = await serverPage(again, remote.url);
    assert.equal(readdirSync(user.pids).length, servers);
    await useLocal(page);
    page = await serverPage(again, local);
    assert.equal(await page.evaluate(() => localStorage.getItem("where")), "local");
    assert.equal(settingsOf(user).mode, "local");
    assert.equal((await seen(again)).questions.length, 0);
    await quit(again);
    await nothingLeft(user);
  });

  const lan = Object.values(networkInterfaces()).flat().find(({ family, address }) => family === "IPv4" && /^(10|192\.168|172\.(1[6-9]|2\d|3[01]))\./.test(address))?.address;
  it("connects to another computer's desktop app, after a word about plain http", { skip: !lan && "no private network here" }, async () => {
    const remote = await remoteServer({ APEX_MODE: "local", FAKE_PAIRING: "1" });
    const url = `http://${lan}:${new URL(remote.url).port}`;
    const user = profile();
    const app = await launch(user);
    const dialog = await openDialog(app, await serverPage(app));

    await app.evaluate(() => (globalThis.seen.answer = 1));
    await dialog.fill("#url", url.slice("http://".length));
    await dialog.click("#submit");
    await until(async () => (await seen(app)).questions.length === 1, "the question");
    assert.match(JSON.stringify((await seen(app)).questions[0]), /isn't encrypted/);
    await until(async () => (await dialog.locator("#submit").textContent()) === "Connect", "the dialog to be ready again");
    assert.equal(await dialog.locator("#error").textContent(), "");

    // The other question is whether to stop working on this computer.
    await app.evaluate(() => (globalThis.seen.answer = 0));
    await dialog.click("#submit");
    const page = await serverPage(app, url);
    assert.equal((await seen(app)).questions.length, 3);
    // It is somebody else's "this computer".
    assert.equal((await bridge(page)).local, false);
    assert.deepEqual(settingsOf(user).recentServers, [url]);
    await quit(app);
    await nothingLeft(user);
  });

  it("offers a way out when the remembered server can't be reached", async () => {
    let remote = await remoteServer();
    const port = Number(new URL(remote.url).port);
    await remote.stop();
    const user = profile({ mode: "remote", remoteUrl: remote.url, recentServers: [remote.url] });
    const app = await launch(user);
    let page = await statusPage(app, "Can't reach the server");
    assert.deepEqual(await page.locator("button").allTextContents(), ["Retry", "Use this computer", "Connect to another server"]);
    await shot(page, "unreachable");

    await page.getByRole("button", { name: "Connect to another server" }).click();
    const dialog = await pageWhere(app, (url) => url.endsWith("connect.html"), "the dialog");
    await dialog.waitForSelector("#url");
    await dialog.click("#cancel").catch(() => {});
    await until(async () => (await windows(app)) === 1, "the dialog to close");

    remote = await remoteServer({}, port);
    await page.getByRole("button", { name: "Retry" }).click();
    await serverPage(app, remote.url);

    // Gone while its page is shown: "Back to ApexBuild" leads to the way out too.
    await remote.stop();
    await click(app, "home");
    await statusPage(app, "Can't reach the server");
    await quit(app);

    const again = await launch(user);
    page = await statusPage(again, "Can't reach the server");
    await page.getByRole("button", { name: "Use this computer" }).click();
    await serverPage(again);
    await quit(again);
    await nothingLeft(user);
  });
});
