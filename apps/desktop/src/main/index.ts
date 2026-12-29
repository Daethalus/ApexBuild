// The Electron main process: a window on an ApexBuild server, either the local
// one it runs itself or an online one (docs/architecture.md §7).
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import {
  app,
  BrowserWindow,
  dialog,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
  ipcMain,
  Menu,
  nativeTheme,
  screen,
  type Session,
  session,
  shell,
  type Tray,
  type WebContents,
} from "electron";

import { serverEnv, testEnv, userEnv } from "./env.ts";
import { redact, RotatingLog } from "./log.ts";
import { buildMenu } from "./menu.ts";
import { decideNavigation } from "./navigation.ts";
import { agentEnv, bundledPaths } from "./paths.ts";
import { choosePort, isPortFree } from "./port.ts";
import { ServerProcess } from "./server.ts";
import { addRecent, loadSettings, saveSettings, type Settings } from "./settings.ts";
import { createTray } from "./tray.ts";
import { isReadable, isWebUrl, normalizeServerUrl, parseUrl, probeServer } from "./urls.ts";

const BACKGROUND = "#0a0a0a";
const ALLOWED_PERMISSIONS = new Set(["clipboard-sanitized-write", "notifications"]);

type Action = "restart" | "retry" | "local" | "connect" | "logs";
type Status = { title: string; message: string; log: string; actions: Action[] };

const APP_PATH = app.getAppPath();
const PRELOAD = path.join(__dirname, "preload.cjs");
const ICON = path.join(APP_PATH, "assets/icon.png");
const page = (name: string) => path.join(__dirname, "pages", name);

// Run from source, keep apart from an installed app's data and instance lock.
if (!app.isPackaged && !app.commandLine.hasSwitch("user-data-dir")) {
  app.setPath("userData", path.join(app.getPath("appData"), "ApexBuild-dev"));
}
const USER_DATA = app.getPath("userData");
const DATA_DIR = path.join(USER_DATA, "data");
const SETTINGS_FILE = path.join(USER_DATA, "settings.json");
if (process.platform !== "darwin") app.setAppLogsPath(path.join(USER_DATA, "logs"));
else app.setAppLogsPath();

let settings: Settings;
let log: RotatingLog;
let user: Promise<Record<string, string>>;
let server: ServerProcess | null = null;
/** The launch token of the running local server. */
let token = "";
let localUrl = "";

let mainWindow: BrowserWindow | null = null;
let mainPartition = "";
let connectWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
/** The server the main window shows (or is meant to show); null while none. */
let currentOrigin: string | null = null;
/** What the bundled status page shows. */
let status: Status | null = null;
let quitting = false;
let quitDone = false;

// Changes of server happen one at a time.
let queue: Promise<unknown> = Promise.resolve();
function enqueue<T>(task: () => Promise<T>): Promise<T | undefined> {
  const next = queue.then(() => (quitting ? undefined : task()));
  queue = next.catch((error) => log.write(`desktop: ${redact(String(error?.stack ?? error), [token])}`));
  return next;
}

// ---- Window -----------------------------------------------------------------

function windowBounds() {
  const { x, y, width, height } = settings.window;
  // A remembered place on a display that is gone would open the window out of sight.
  const visible =
    x !== undefined &&
    y !== undefined &&
    screen.getAllDisplays().some(({ workArea: a }) => {
      return x < a.x + a.width - 100 && x + width > a.x + 100 && y >= a.y - 20 && y < a.y + a.height - 100;
    });
  return visible ? { x, y, width, height } : { width, height };
}

let saveTimer: NodeJS.Timeout | undefined;
function rememberWindow(window: BrowserWindow): void {
  clearTimeout(saveTimer);
  // Hidden in the tray, it was remembered when it was closed.
  if (window.isDestroyed() || !window.isVisible() || window.isMinimized() || window.isFullScreen()) return;
  settings.window = { ...window.getNormalBounds(), maximized: window.isMaximized() };
  persist();
}

function persist(): void {
  try {
    saveSettings(SETTINGS_FILE, settings);
  } catch (error) {
    log.write(`desktop: could not save the settings: ${error}`);
  }
}

/** Closing the main window leaves its page and the server running; the tray icon brings it back. */
function hideToTray(window: BrowserWindow): void {
  rememberWindow(window);
  for (const other of BrowserWindow.getAllWindows()) if (other !== window) other.close();
  // macOS leaves a black screen behind a full-screen window that is hidden.
  if (process.platform === "darwin" && window.isFullScreen()) {
    window.once("leave-full-screen", () => window.hide());
    window.setFullScreen(false);
  } else window.hide();
}

/** The main window as a dialog's parent: a dialog on a hidden one couldn't be seen. */
const visibleWindow = () => (mainWindow?.isVisible() ? mainWindow : null);

/** The main window on `partition`. A server's cookies live in its own, so changing server replaces the window. */
function windowFor(partition: string): BrowserWindow {
  if (mainWindow && !mainWindow.isDestroyed() && mainPartition === partition) return mainWindow;
  const previous = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
  if (previous) rememberWindow(previous);

  const window = new BrowserWindow({
    ...windowBounds(),
    minWidth: 480,
    minHeight: 360,
    title: app.name,
    icon: ICON,
    backgroundColor: BACKGROUND,
    webPreferences: { preload: PRELOAD, partition, contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  if (settings.window.maximized) window.maximize();
  mainWindow = window;
  mainPartition = partition;

  const later = () => {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => rememberWindow(window), 500);
  };
  window.on("resize", later);
  window.on("move", later);
  window.on("close", (event) => {
    if (quitting) return;
    event.preventDefault();
    hideToTray(window);
  });
  window.on("closed", () => {
    if (mainWindow === window) mainWindow = null;
  });

  const contents = window.webContents;
  // Away from the server (a sign-in), say where the window is.
  const away = () => {
    const url = parseUrl(contents.getURL());
    return url && /^https?:$/.test(url.protocol) && url.origin !== currentOrigin ? url.host : null;
  };
  window.on("page-title-updated", (event) => {
    const host = away();
    if (!host) return;
    event.preventDefault();
    window.setTitle(`${host} — ${app.name}`);
  });
  contents.on("did-navigate", (_event, url) => {
    const host = away();
    if (host) window.setTitle(`${host} — ${app.name}`);
    // "Back" must not lead to the launch URL or to a status page.
    const passing = contents.navigationHistory.getAllEntries().some((e) => e.url.startsWith("file:") || e.url.includes("/api/auth/local?"));
    if (parseUrl(url)?.origin === currentOrigin && passing) contents.navigationHistory.clear();
    resume(url);
  });
  contents.on("did-navigate-in-page", (_event, url) => resume(url));
  contents.on("did-fail-load", (_event, code, description, url, isMainFrame) => {
    // -3 is a navigation replaced by another, or one the rules refused.
    if (!isMainFrame || code === -3 || !isWebUrl(url) || !currentOrigin) return;
    log.write(`desktop: page load failed: ${description} (${code})`);
    if (parseUrl(url)?.origin !== currentOrigin) void load(`${currentOrigin}/`);
    else if (settings.mode === "remote") showUnreachable(currentOrigin, `The page could not be loaded: ${description}.`);
    else showStatus({ title: "The page could not be loaded", message: description, log: server?.tail(30) ?? "", actions: ["restart", "logs"] });
  });
  contents.on("render-process-gone", (_event, details) => {
    if (quitting || details.reason === "clean-exit") return;
    log.write(`desktop: the page's process stopped: ${details.reason}`);
    void reopen();
  });

  previous?.destroy();
  return window;
}

async function load(url: string): Promise<void> {
  // Rejections are handled by `did-fail-load`; their text may hold the launch URL.
  await mainWindow?.loadURL(url).catch(() => {});
}

function showStatus(next: Status, partition?: string): void {
  status = next;
  showBundled("status.html", partition);
}

/** The first start: this computer or a server? Nothing runs until that is chosen. */
const showWelcome = () => showBundled("welcome.html");

function showBundled(name: string, partition = mainPartition || "persist:local"): void {
  const window = windowFor(partition);
  void window.loadFile(page(name)).then(
    () => window.isDestroyed() || window.webContents.navigationHistory.clear(),
    () => {},
  );
  window.setTitle(app.name);
}

// The local server's session ended (signed out, or expired): sign in again.
let lastResume = 0;
function resume(url: string): void {
  const target = parseUrl(url);
  if (settings.mode !== "local" || !server?.running || target?.origin !== localUrl || target.pathname !== "/login") return;
  if (Date.now() - lastResume < 10_000) return;
  lastResume = Date.now();
  void load(launchUrl());
}

/** Never logged: it holds the token. */
const launchUrl = () => `${localUrl}/api/auth/local?token=${encodeURIComponent(token)}`;

// ---- Local server -----------------------------------------------------------

function startFailed(message: string, output: string): void {
  log.write(`desktop: ${message}`);
  showStatus({ title: `${app.name} could not start`, message, log: output, actions: ["restart", "connect", "logs"] });
}

function readTestEnv(): Record<string, string> {
  try {
    return testEnv(readFileSync(path.join(process.resourcesPath, "test-env.json"), "utf8"));
  } catch {
    return {};
  }
}

/**
 * How long a start waits for another server to leave the data directory: the
 * one of an app that was just killed is still ending its runs.
 */
const LOCK_WAIT_MS = 30_000;
/**
 * How long a start waits for its usual port, which that server may still hold
 * too. Another port would stay: it is remembered, and what was set up with the
 * old address no longer finds the app.
 */
const PORT_WAIT_MS = 10_000;

async function startLocal(retried = false, lockDeadline = Date.now() + LOCK_WAIT_MS): Promise<void> {
  settings.mode = "local";
  persist();
  if (server?.running) {
    currentOrigin = localUrl;
    windowFor("persist:local");
    return load(launchUrl());
  }
  currentOrigin = null;
  showStatus({ title: `Starting ${app.name}…`, message: "", log: "", actions: [] }, "persist:local");

  const paths = bundledPaths({ packaged: app.isPackaged, resourcesPath: process.resourcesPath, appPath: APP_PATH, env: process.env });
  if (!existsSync(paths.serverEntry)) return startFailed(`The server is missing: ${paths.serverEntry}`, "");

  let port: number;
  try {
    port = await choosePort(settings.port, isPortFree, PORT_WAIT_MS);
    mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  } catch (error) {
    return startFailed((error as Error).message, "");
  }
  const userVariables = await user;
  // Nothing may be started once quitting: `stop` has already run.
  if (quitting) return;

  token = randomBytes(32).toString("base64url");
  const serverLog = new RotatingLog(path.join(app.getPath("logs"), "server.log"));
  const child = new ServerProcess({
    execPath: process.execPath,
    entry: paths.serverEntry,
    env: serverEnv(process.env, {
      user: userVariables,
      dataDir: DATA_DIR,
      port,
      token,
      webDir: paths.webDir,
      // Without a built runner (development) the server finds its own.
      runnerEntry: existsSync(paths.runnerEntry) ? paths.runnerEntry : undefined,
      // From source the runner finds them in `node_modules`.
      agentEnv: app.isPackaged ? agentEnv(path.dirname(paths.runnerEntry)) : undefined,
      testEnv: readTestEnv(),
    }),
    cwd: DATA_DIR,
    port,
    log: (line) => serverLog.write(line),
    secrets: [token],
  });
  server = child;
  child.onExit = (reason) => {
    if (quitting || server !== child) return;
    currentOrigin = null;
    for (const window of BrowserWindow.getAllWindows()) if (window !== mainWindow) window.close();
    status = { title: "The local server stopped", message: reason, log: child.tail(30), actions: ["restart", "logs"] };
    // In the tray, it is seen once the window is opened again.
    if (mainWindow) showStatus(status);
  };

  try {
    localUrl = await child.start();
  } catch (error) {
    if (quitting) return;
    // The port was taken between the check and the start: take another one.
    if (!retried && /Port \d+ on \S+ is already in use/.test(child.tail())) {
      settings.port = null;
      return startLocal(true, lockDeadline);
    }
    if (child.tail().includes("Another ApexBuild server is already using") && Date.now() < lockDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
      // Chosen again, so the usual port is taken once the other server is gone.
      return quitting ? undefined : startLocal(retried, lockDeadline);
    }
    return startFailed((error as Error).message, child.tail(30));
  }
  // The port is kept only once a server really ran on it.
  settings.port = port;
  persist();
  currentOrigin = localUrl;
  status = null;
  windowFor("persist:local");
  await load(launchUrl());
}

async function stopLocal(): Promise<void> {
  const running = server;
  server = null;
  token = "";
  await running?.stop();
}

// ---- Online servers ---------------------------------------------------------

const partitionFor = (origin: string) => `persist:server-${encodeURIComponent(origin)}`;

function probe(origin: string) {
  // Through that server's own session: the same proxy and certificate settings as its pages.
  const target = session.fromPartition(partitionFor(origin));
  return probeServer(origin, (url, init) => target.fetch(url, init));
}

function showUnreachable(origin: string, message: string): void {
  currentOrigin = null;
  showStatus({ title: "Can't reach the server", message, log: "", actions: ["retry", "local", "connect"] }, partitionFor(origin));
}

async function openRemote(origin: string): Promise<void> {
  const result = await probe(origin);
  if (quitting) return;
  if (!result.ok) return showUnreachable(origin, result.error);
  currentOrigin = result.origin;
  status = null;
  windowFor(partitionFor(origin));
  await load(`${result.origin}/`);
}

async function confirmLeavingLocal(): Promise<boolean> {
  if (!server?.running) return true;
  const options: Electron.MessageBoxOptions = {
    type: "warning",
    buttons: ["Switch server", "Cancel"],
    defaultId: 1,
    cancelId: 1,
    message: "Stop working on this computer?",
    detail: "The local server stops when you switch. Agents that are still working on this computer will be interrupted.",
  };
  const parent = connectWindow ?? visibleWindow();
  const { response } = await (parent ? dialog.showMessageBox(parent, options) : dialog.showMessageBox(options));
  return response === 0;
}

/** Before the first connection to a server whose traffic others in the network could read. */
async function confirmReadable(origin: string): Promise<boolean> {
  if (!isReadable(origin) || settings.recentServers.includes(origin)) return true;
  const options: Electron.MessageBoxOptions = {
    type: "warning",
    buttons: ["Connect anyway", "Cancel"],
    defaultId: 1,
    cancelId: 1,
    message: "This connection isn't encrypted",
    detail: `${origin} uses plain http. Anyone in the same network can read what you do there, your sign-in too. Only connect in a network you trust.`,
  };
  const parent = connectWindow ?? visibleWindow();
  const { response } = await (parent ? dialog.showMessageBox(parent, options) : dialog.showMessageBox(options));
  return response === 0;
}

/** Checks the server, then switches to it. */
async function connectTo(input: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const normalized = normalizeServerUrl(input);
  if (!normalized.ok) return normalized;
  if (!(await confirmReadable(normalized.origin))) return { ok: false, error: "" };
  const result = await probe(normalized.origin);
  if (!result.ok) return result;
  const origin = result.origin;
  const switched = await enqueue(async () => {
    if (!(await confirmLeavingLocal())) return false;
    // Before its parent window is replaced.
    connectWindow?.destroy();
    connectWindow = null;
    currentOrigin = null;
    await stopLocal();
    settings.mode = "remote";
    settings.remoteUrl = origin;
    settings.recentServers = addRecent(settings.recentServers, origin);
    persist();
    await openRemote(origin);
    showWindow();
    return true;
  });
  return switched ? { ok: true } : { ok: false, error: "" };
}

/** A window for what is chosen, after it was closed or lost. */
function reopen(): Promise<unknown> {
  return enqueue(async () => {
    if (settings.mode === null) return showWelcome();
    if (settings.mode === "remote" && settings.remoteUrl) return openRemote(settings.remoteUrl);
    if (status && !server?.running) return showStatus(status, "persist:local");
    return startLocal();
  });
}

function useLocal(): void {
  void enqueue(async () => {
    if (settings.mode === "local" && server?.running && mainWindow) return;
    await startLocal();
  });
}

// ---- Connect dialog ---------------------------------------------------------

function openConnectDialog(): void {
  if (connectWindow) return connectWindow.focus();
  const parent = visibleWindow() ?? undefined;
  const window = new BrowserWindow({
    parent,
    modal: parent !== undefined && process.platform !== "darwin",
    width: 480,
    height: 400,
    useContentSize: true,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    show: false,
    title: "Connect to a server",
    backgroundColor: BACKGROUND,
    webPreferences: { preload: PRELOAD, contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  connectWindow = window;
  window.removeMenu();
  window.once("ready-to-show", () => window.show());
  window.on("closed", () => {
    if (connectWindow === window) connectWindow = null;
  });
  void window.loadFile(page("connect.html")).catch(() => {});
}

// ---- IPC: the bundled pages, and the few calls of a server's own pages --------

function handle(channel: string, pageName: string, handler: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown): void {
  const expected = pathToFileURL(page(pageName)).href;
  ipcMain.handle(channel, (event, ...args) => {
    const frame = event.senderFrame;
    if (!frame || frame !== event.sender.mainFrame || frame.url.split(/[?#]/)[0] !== expected) {
      throw new Error("Refused.");
    }
    return handler(event, ...args);
  });
}

/** For the page the main window shows, while that is one of its server's. */
function handleServerPage(channel: string, handler: () => void): void {
  ipcMain.handle(channel, (event) => {
    if (!isServerPage(event)) throw new Error("Refused.");
    handler();
  });
}

function isServerPage(event: IpcMainInvokeEvent | IpcMainEvent): boolean {
  const frame = event.senderFrame;
  const shown = frame !== null && frame === event.sender.mainFrame && event.sender === mainWindow?.webContents;
  return shown && isShownServer(frame.url);
}

const isShownServer = (url: string) => currentOrigin !== null && parseUrl(url)?.origin === currentOrigin;

function openFolder(directory: string): void {
  mkdirSync(directory, { recursive: true });
  void shell.openPath(directory);
}

const openLogs = () => openFolder(app.getPath("logs"));

function registerIpc(): void {
  handle("status:get", "status.html", () => status);
  handle("status:action", "status.html", (_event, action) => {
    // Only what the page was offered.
    if (!status?.actions.includes(action as Action)) return;
    if (action === "logs") return openLogs();
    if (action === "connect") return openConnectDialog();
    if (action === "restart") return void enqueue(async () => startLocal());
    if (action === "local") return useLocal();
    const origin = settings.remoteUrl;
    if (action === "retry" && origin) void enqueue(() => openRemote(origin));
  });
  handle("welcome:choose", "welcome.html", (_event, choice) => {
    if (choice === "local") return useLocal();
    if (choice === "connect") return openConnectDialog();
  });
  // The preload script asks, before the page runs, whether to offer the calls below at all.
  ipcMain.on("server:shown", (event: IpcMainEvent, origin: unknown) => {
    event.returnValue = typeof origin === "string" && isShownServer(origin) ? { local: settings.mode === "local" } : null;
  });
  handleServerPage("server:use-local", useLocal);
  handleServerPage("server:connect", openConnectDialog);
  handle("connect:get", "connect.html", () => ({ current: settings.remoteUrl, recent: settings.recentServers }));
  handle("connect:submit", "connect.html", async (_event, url) => {
    if (typeof url !== "string") return { ok: false, error: "Enter the server's URL." };
    return connectTo(url);
  });
  handle("connect:cancel", "connect.html", () => connectWindow?.close());
  // Not from a bundled page: the server's own, whose notification was clicked (src/preload.ts).
  ipcMain.on("window:focus", (event) => {
    if (isServerPage(event)) showWindow();
  });
}

// ---- Rules for every page ----------------------------------------------------

function openExternal(url: string): void {
  if (isWebUrl(url)) void shell.openExternal(url);
}

function guard(contents: WebContents): void {
  let inFlow = false;
  let startedAt = "";
  contents.on("did-start-navigation", (details) => {
    if (details.isMainFrame && !details.isSameDocument) startedAt = details.url;
  });
  contents.on("did-navigate", (_event, url) => {
    if (parseUrl(url)?.origin === currentOrigin) inFlow = false;
  });

  const check = (event: { preventDefault: () => void }, url: string, redirectedFrom?: string) => {
    const decision = decideNavigation({ url, serverOrigin: currentOrigin, inFlow, redirectedFrom });
    if (decision === "flow") inFlow = true;
    if (decision === "external") openExternal(url);
    if (decision === "external" || decision === "block") event.preventDefault();
  };
  contents.on("will-navigate", (event) => {
    // The bundled pages navigate nowhere (nor does a file dropped on the window).
    if (contents.getURL().startsWith("file:")) return event.preventDefault();
    check(event, event.url);
  });
  contents.on("will-redirect", (event) => {
    if (event.isMainFrame) check(event, event.url, startedAt);
  });
  contents.on("will-attach-webview", (event) => event.preventDefault());
  contents.on("will-prevent-unload", (event) => {
    if (quitting) return event.preventDefault();
    const window = BrowserWindow.fromWebContents(contents);
    if (!window) return;
    const choice = dialog.showMessageBoxSync(window, {
      type: "question",
      buttons: ["Leave", "Stay"],
      defaultId: 1,
      cancelId: 1,
      message: "Leave this page?",
      detail: "Changes you made may not be saved.",
    });
    if (choice === 0) event.preventDefault();
  });
  contents.setWindowOpenHandler(({ url }) => {
    // The server's own pages (an attachment) open in the app: the browser isn't signed in.
    if (currentOrigin && parseUrl(url)?.origin === currentOrigin && !contents.getURL().startsWith("file:")) {
      return {
        action: "allow",
        overrideBrowserWindowOptions: {
          backgroundColor: BACKGROUND,
          webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false },
        },
      };
    }
    openExternal(url);
    return { action: "deny" };
  });
}

function restrict(target: Session): void {
  const allowed = (permission: string, url: string | undefined) =>
    ALLOWED_PERMISSIONS.has(permission) && currentOrigin !== null && parseUrl(url ?? "")?.origin === currentOrigin;
  target.setPermissionRequestHandler((_contents, permission, callback, details) => {
    callback(allowed(permission, details.requestingUrl));
  });
  target.setPermissionCheckHandler((_contents, permission, origin) => allowed(permission, origin));
}

// ---- Application --------------------------------------------------------------

/** The app's first page. An online server is checked first: one that doesn't answer has no menu to leave it with. */
function goHome(): void {
  showWindow();
  const origin = settings.remoteUrl;
  if (settings.mode === "remote" && origin) void enqueue(() => openRemote(origin));
  else if (currentOrigin) void load(`${currentOrigin}/`);
}

function showWindow(): void {
  if (quitting || !mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function focus(): void {
  if (quitting || !app.isReady()) return;
  if (mainWindow) showWindow();
  else void reopen();
}

function main(): void {
  if (!app.requestSingleInstanceLock()) return app.quit();
  app.on("second-instance", focus);
  app.on("activate", focus);
  app.on("web-contents-created", (_event, contents) => guard(contents));
  app.on("session-created", restrict);
  // Listening keeps the app from quitting: it stays in the tray.
  app.on("window-all-closed", () => {});
  app.on("before-quit", (event) => {
    if (quitDone) return;
    event.preventDefault();
    if (quitting) return;
    quitting = true;
    if (mainWindow) rememberWindow(mainWindow);
    for (const window of BrowserWindow.getAllWindows()) window.hide();
    tray?.destroy();
    tray = null;
    void stopLocal().finally(() => {
      quitDone = true;
      app.quit();
    });
  });
  // Should the process leave any other way, take the server with it.
  process.on("exit", () => server?.killNow());
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => app.quit());

  void app.whenReady().then(() => {
    if (process.platform === "win32") app.setAppUserModelId("app.apexbuild.desktop");
    nativeTheme.themeSource = "dark";
    log = new RotatingLog(path.join(app.getPath("logs"), "desktop.log"));
    settings = loadSettings(SETTINGS_FILE);
    user = userEnv();
    restrict(session.defaultSession);
    registerIpc();
    Menu.setApplicationMenu(buildMenu({ openLogs, openData: () => openFolder(DATA_DIR), home: goHome }));
    tray = createTray(ICON, { open: focus, quit: () => app.quit() });
    void reopen();
  });
}

main();
