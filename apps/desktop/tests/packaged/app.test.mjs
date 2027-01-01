// The packaged app with the real server, web app and runner, driven as a person
// would. Package first (`npm run package -- --dir`), then `npm run
// test:packaged` (under xvfb-run on a headless Linux machine).
//
// No model is called: agents run on the scripted test runtime, and where a real
// runtime has to run (the bundled Claude Code), on a fake model API. So it also
// passes with no network at all:
//
//   unshare -rn sh -c 'ip link set lo up && xvfb-run -a -s -noreset npm run test:packaged'
//
//   APEX_E2E_EXECUTABLE   the app's binary, instead of the one in release/
//   APEX_E2E_SHOTS        directory to write screenshots to
import "../../../../scripts/test-env.ts";

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, afterEach, before, describe, it } from "node:test";

import { _electron } from "playwright";

import { killApp, rememberProcess } from "../app-process.mjs";
import { startFakeDocker } from "../fake-docker.mjs";
import { startFakeModel } from "../fake-model.mjs";
import { keepFailure } from "../keep-failure.mjs";

const desktop = path.resolve(import.meta.dirname, "../..");
const executable = process.env.APEX_E2E_EXECUTABLE ? path.resolve(process.env.APEX_E2E_EXECUTABLE) : builtApp();
const resources = path.join(path.dirname(executable), process.platform === "darwin" ? "../Resources" : "resources");
const testEnv = path.join(resources, "test-env.json");
// The real path: the temporary directory is a link on macOS and a short (8.3)
// name on Windows, and the app reports paths in full.
const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "apex-packaged-")));
// Chromium refuses its sandbox to root.
const flags = process.getuid?.() === 0 ? ["--no-sandbox"] : [];

function builtApp() {
  const release = path.join(desktop, "release");
  const found = (existsSync(release) ? readdirSync(release) : [])
    .map((directory) =>
      path.join(
        release,
        directory,
        { win32: "ApexBuild.exe", darwin: "ApexBuild.app/Contents/MacOS/ApexBuild" }[process.platform] ?? "apexbuild",
      ),
    )
    .find(existsSync);
  if (!found) throw new Error("No packaged app in release/. Run `npm run package -- --dir` first.");
  return found;
}

// ---- Processes ---------------------------------------------------------------

/** Every process with its parent and command line. */
function processes() {
  if (process.platform === "win32") {
    const script = "Get-CimInstance Win32_Process | ForEach-Object { '{0} {1} {2}' -f $_.ProcessId, $_.ParentProcessId, $_.CommandLine }";
    return parse(execFileSync("powershell", ["-NoProfile", "-Command", script], { encoding: "utf8", maxBuffer: 1 << 26 }));
  }
  return parse(execFileSync("ps", ["-A", "-ww", "-o", "pid=,ppid=,command="], { encoding: "utf8", maxBuffer: 1 << 26 }));
}
const parse = (table) =>
  table.split(/\r?\n/).flatMap((line) => {
    const match = /^\s*(\d+)\s+(\d+)\s*(.*)$/.exec(line);
    return match ? [{ pid: Number(match[1]), ppid: Number(match[2]), command: match[3] }] : [];
  });

function descendants(pid, table = processes(), seen = new Set([pid])) {
  // Windows keeps a dead parent's id, which may be in use again: never go round.
  const children = table.filter((p) => p.ppid === pid && !seen.has(p.pid));
  for (const child of children) seen.add(child.pid);
  return children.flatMap((child) => [child, ...descendants(child.pid, table, seen)]);
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return process.platform !== "linux" || !/^State:\s+Z/m.test(readFileSync(`/proc/${pid}/status`, "utf8"));
  } catch {
    return false;
  }
};

/** The variable names a process was started with; null where they can't be read (Windows). */
function environmentOf(pid) {
  if (process.platform === "linux") return readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").map((v) => v.split("=")[0]);
  if (process.platform === "darwin") return execFileSync("ps", ["eww", "-o", "command=", "-p", String(pid)], { encoding: "utf8" }).split(/\s+/).map((v) => v.split("=")[0]);
  return null;
}

async function until(check, what, timeout = 60_000) {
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

const gone = (list, what) =>
  until(() => !list.some((p) => alive(p.pid)), `${what}: ${list.filter((p) => alive(p.pid)).map((p) => p.command.slice(0, 160)).join(" | ")}`, 20_000);

// ---- The app -----------------------------------------------------------------

let model;
let running = null;

async function launch(userData, env = {}) {
  const app = await _electron.launch({
    executablePath: executable,
    args: [...flags, `--user-data-dir=${userData}`],
    env: { ...process.env, ANTHROPIC_API_KEY: "sk-ant-test", ANTHROPIC_AUTH_TOKEN: "", CLAUDE_CODE_OAUTH_TOKEN: "", ...env },
  });
  running = app;
  await rememberProcess(app);
  if (!existsSync(path.join(userData, "settings.json"))) {
    const welcome = await until(() => app.windows().find((p) => p.url().endsWith("welcome.html")), "the first start's question", 90_000);
    await welcome.getByRole("button", { name: /^On this computer/ }).click();
  }
  const page = await until(() => app.windows().find((p) => /^http:\/\/127\.0\.0\.1:\d+\/(?!api\/)/.test(p.url())), "the signed-in page", 90_000);
  page.setDefaultTimeout(60_000);
  const api = (method, url, body) =>
    page.evaluate(
      async ([method, url, body]) => {
        const response = await fetch(url, { method, headers: { "content-type": "application/json" }, body: body && JSON.stringify(body) });
        return { status: response.status, body: await response.json().catch(() => null) };
      },
      [method, url, body],
    );
  const go = (url) => page.goto(new URL(url, page.url()).href);
  return { app, page, api, go, origin: new URL(page.url()).origin };
}

/** Quits as the menu does, and checks nothing the app started is left. */
async function quit({ app }) {
  const child = app.process();
  const started = descendants(child.pid);
  const exited = new Promise((r) => (child.exitCode === null && child.signalCode === null ? child.once("exit", r) : r()));
  await app.evaluate(({ app }) => void setImmediate(() => app.quit())).catch(() => {});
  await exited;
  running = null;
  await gone([{ pid: child.pid, command: "the app" }, ...started], "processes left after quitting");
}

/** The runner, which renames itself where the system shows that. */
const isRunner = (p) => /^apex-runner\b|[\\/]runner[\\/]index\.js/.test(p.command);

/** A step list for the scripted runtime; the title keeps the session readable. */
const script = (title, ...steps) => JSON.stringify([{ title }, ...steps]);
const composer = (page) => page.getByRole("textbox", { name: /^(Message ApexBuild|Ask your director)/ }).filter({ visible: true });
const stopButton = (page) => page.getByRole("button", { name: "Stop", exact: true }).filter({ visible: true });
const log = (page) => page.getByRole("log").filter({ visible: true });

async function send(page, text) {
  await composer(page).fill(text);
  // Enter does nothing until the page has loaded the session.
  const submit = page.getByRole("button", { name: "Submit" }).filter({ visible: true });
  await until(() => submit.isEnabled(), "the composer to be ready");
  await composer(page).press("Enter");
}

/** Opens the new session page with the workspace, or "Director", chosen in its select. */
async function newSession({ page, go }, workspace = "Desk") {
  await go("/sessions");
  const select = page.locator("form").filter({ visible: true }).getByRole("button", { name: /Desk|Director/ });
  if (!(await select.innerText()).includes(workspace)) {
    await select.click();
    await page.getByRole("option", { name: workspace }).click();
  }
  await until(async () => (await select.innerText()).includes(workspace), `${workspace} to be chosen`);
}

/** The address of the session a message was sent in. */
async function sessionPath(page) {
  await page.waitForURL(/\/sessions\/[0-9a-f-]{36}$/);
  return new URL(page.url()).pathname;
}

async function shot(page, name) {
  const directory = process.env.APEX_E2E_SHOTS;
  if (!directory) return;
  mkdirSync(directory, { recursive: true });
  await page.screenshot({ path: path.join(directory, `${name}.png`) });
}

/** Clicks a link and returns the bytes Electron downloads, without its save dialog. */
async function download({ app }, locator) {
  const target = path.join(mkdtempSync(path.join(root, "download-")), "file");
  await app.evaluate(({ BrowserWindow }, target) => {
    globalThis.downloaded = null;
    BrowserWindow.getAllWindows()[0].webContents.session.once("will-download", (_event, item) => {
      item.setSavePath(target);
      item.once("done", (_done, state) => (globalThis.downloaded = state));
    });
  }, target);
  await locator.click();
  assert.equal(await until(() => app.evaluate(() => globalThis.downloaded), "the download"), "completed");
  return readFileSync(target, "utf8");
}

async function mcp(url, key, method, params) {
  const response = await fetch(url, {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const text = await response.text();
  assert.equal(response.status, 200, text);
  return JSON.parse(text.startsWith("{") ? text : /^data: (.*)$/m.exec(text)[1]).result;
}

before(async () => {
  model = await startFakeModel();
  writeFileSync(testEnv, JSON.stringify({ APEX_ENABLE_SCRIPTED_RUNTIME: "1" }));
});
afterEach(async (test) => {
  await keepFailure(test, running);
  model.release();
  if (running) killApp(running);
  running = null;
});
after(async () => {
  rmSync(testEnv, { force: true });
  await model.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

// ---- The tests, in order, on one person's data --------------------------------

describe("packaged app", { timeout: 600_000 }, () => {
  const userData = mkdtempSync(path.join(root, "user-"));
  const fileText = `apex ${"0123456789".repeat(100)}\n`;
  const kept = {};

  it("signs in, creates a workspace and an agent, and streams a reply", async () => {
    const session = await launch(userData);
    const { page, api, go } = session;
    kept.origin = session.origin;
    assert.equal((await api("GET", "/api/auth/me")).status, 200);

    // The first start leads to the setup, which asks how agents run here.
    assert.equal(new URL(page.url()).pathname, "/onboarding");
    await page.getByRole("heading", { name: "Where agents run" }).waitFor();
    await page.getByText("This computer takes runs with these settings.").waitFor();
    await shot(page, "setup");
    await page.getByRole("button", { name: "Continue to dashboard" }).click();
    // The menu under the user's name says which server this is.
    await page.getByRole("button", { name: /account menu/ }).click();
    assert.equal(await page.getByRole("menuitemcheckbox", { name: "Use this computer" }).isChecked(), true);
    await shot(page, "user-menu");
    await page.getByRole("menuitem", { name: "Connect to a server…" }).click();
    const connect = await until(() => session.app.windows().find((p) => p.url().endsWith("connect.html")), "the dialog");
    await connect.getByRole("button", { name: "Cancel" }).click().catch(() => {});
    await until(() => session.app.windows().length === 1, "the dialog to close");

    await page.getByRole("button", { name: "Create workspace" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("textbox", { name: "Workspace name" }).fill("Desk");
    await dialog.getByRole("button", { name: "Create workspace" }).click();
    await page.waitForURL(/\/sessions$/);

    await go("/desk/agents/new");
    await page.getByRole("textbox", { name: "Name" }).fill("Scout");
    await page.getByRole("combobox", { name: "Model 1 runtime" }).click();
    await page.getByRole("option", { name: "Scripted (test)" }).click();
    await page.getByRole("button", { name: "Create agent" }).click();
    await page.getByRole("link", { name: /Scout/ }).first().waitFor();

    await newSession(session);
    await send(page, script("Streaming", { reply: "The first half," }, { sleep: 8000 }, { reply: "and the second half." }));
    // Streamed: the first part shows while the run is still going.
    await log(page).getByRole("paragraph").filter({ hasText: "The first half," }).waitFor();
    assert.equal(await log(page).getByRole("paragraph").filter({ hasText: "and the second half." }).count(), 0);
    await stopButton(page).waitFor();
    kept.chat = await sessionPath(page);
    // A reload in the middle of the run follows it to its end.
    await page.reload();
    assert.equal(new URL(page.url()).pathname, kept.chat);
    await log(page).getByRole("paragraph").filter({ hasText: "The first half," }).waitFor();
    await stopButton(page).waitFor();
    await log(page).getByRole("paragraph").filter({ hasText: "and the second half." }).waitFor();
    await stopButton(page).waitFor({ state: "detached" });
    // The window is named after the session it shows.
    const title = () => session.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getTitle());
    await until(async () => (await title()) === "Streaming · ApexBuild", "the window's title");
    await shot(page, "streamed-reply");
    await quit(session);
  });

  it("stops a run, keeps a task, and takes a file and gives it back", async () => {
    const session = await launch(userData);
    const { page, go } = session;
    assert.equal(session.origin, kept.origin, "the same port as before");
    await go(kept.chat);

    await send(page, script("Streaming", { reply: "Working on it." }, { sleep: 600_000 }, { reply: "never" }));
    await log(page).getByRole("paragraph").filter({ hasText: "Working on it." }).waitFor();
    await stopButton(page).click();
    await stopButton(page).waitFor({ state: "detached" });
    await until(async () => (await page.getByText("Stopped by user").filter({ visible: true }).count()) > 0, "the run to end as stopped");
    assert.equal(await log(page).getByText("never", { exact: true }).count(), 0);

    await go("/desk/tasks");
    await page.getByRole("link", { name: "New task" }).filter({ visible: true }).first().click();
    await page.getByRole("textbox", { name: "Title" }).fill("Ship the desktop app");
    await page.getByRole("button", { name: "Create task" }).click();
    await page.waitForURL(/:\d+\/tasks\/[0-9a-f-]{36}$/);
    kept.task = new URL(page.url()).pathname;
    await shot(page, "task");

    await newSession(session);
    const chooser = page.waitForEvent("filechooser");
    await page.getByRole("button", { name: "Attach files" }).filter({ visible: true }).click();
    await (await chooser).setFiles({ name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from(fileText) });
    await send(page, script("Files", { tool: "send_file", input: { path: "attachments/notes.txt" } }, { reply: "Here it is again." }));
    await log(page).getByRole("paragraph").filter({ hasText: "Here it is again." }).waitFor();
    await stopButton(page).waitFor({ state: "detached" });
    kept.files = await sessionPath(page);
    const links = log(page).getByRole("link", { name: "Download notes.txt" });
    await until(async () => (await links.count()) === 2, "the file on both messages");
    assert.equal(await download(session, links.last()), fileText);
    await shot(page, "files");
    await quit(session);
  });

  it("talks to the director, and archives and restores sessions", async () => {
    const session = await launch(userData);
    const { page, api, go } = session;
    const runtimes = [{ runtime: "scripted", model: "scripted" }];
    assert.equal((await api("PATCH", "/api/director", { runtimes })).status, 200);

    await newSession(session, "Director");
    assert.equal(await page.getByRole("button", { name: "Attach files" }).filter({ visible: true }).count(), 0);
    await send(page, script("Rounds", { tool: "list_workspaces" }, { reply: "I looked around." }));
    await log(page).getByRole("paragraph").filter({ hasText: "I looked around." }).waitFor();
    kept.director = await sessionPath(page);
    await page.reload();
    await log(page).getByRole("paragraph").filter({ hasText: "I looked around." }).waitFor();
    await stopButton(page).waitFor({ state: "detached" });
    await shot(page, "director");

    // Both kinds from the one list: the director's comes back, the chat stays there.
    const archive = async (title) => {
      await page.getByRole("complementary").getByRole("link", { name: title }).first().hover();
      await page.getByRole("button", { name: `Options for session "${title}"` }).click();
      await page.getByRole("menuitem", { name: "Archive" }).click();
      await page.getByText("Session archived.").filter({ visible: true }).waitFor();
    };
    await archive("Rounds");
    await archive("Files");
    await go("/settings/archived-sessions");
    const row = (title) => page.getByRole("listitem").filter({ has: page.getByRole("link", { name: title, exact: true }), hasText: "Archived" });
    await row("Files").waitFor();
    await shot(page, "archived-sessions");
    await row("Rounds").getByRole("button", { name: "Restore" }).click();
    await row("Rounds").waitFor({ state: "detached" });
    const listed = async (query) => (await api("GET", `/api/sessions${query}`)).body.sessions.map((s) => `/sessions/${s.id}`);
    assert.deepEqual(await listed("?archived=true"), [kept.files]);
    assert.deepEqual((await listed("")).sort(), [kept.chat, kept.director].sort());
    await quit(session);
  });

  it("serves MCP on the same address with an API key made in Settings", async () => {
    let session = await launch(userData);
    const { page, go } = session;
    await go("/settings/api-keys");
    const url = await page.getByRole("textbox", { name: "MCP server URL" }).inputValue();
    assert.equal(url, `${kept.origin}/mcp`);
    await page.getByPlaceholder("What will use it, e.g. Claude Desktop").fill("Desktop test");
    await page.getByRole("button", { name: /create/i }).click();
    const key = await page.getByRole("textbox", { name: "API key", exact: true }).inputValue();
    kept.key = key;

    const hello = await mcp(url, key, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
    assert.ok(hello.serverInfo.name);
    const { tools } = await mcp(url, key, "tools/list", {});
    assert.ok(tools.some((tool) => tool.name === "list_workspaces"), tools.map((t) => t.name).join());
    const result = await mcp(url, key, "tools/call", { name: "list_workspaces", arguments: {} });
    assert.match(result.content[0].text, /Desk/);
    await quit(session);

    session = await launch(userData);
    assert.equal(session.origin, kept.origin);
    await mcp(url, key, "tools/list", {});
    await quit(session);
  });

  it("quits during a run, and finds everything again", async () => {
    let session = await launch(userData);
    await session.go(kept.chat);
    await send(session.page, script("Streaming", { reply: "Cut off here." }, { sleep: 600_000 }));
    await log(session.page).getByRole("paragraph").filter({ hasText: "Cut off here." }).waitFor();
    const agents = descendants(session.app.process().pid).filter(isRunner);
    assert.equal(agents.length >= 1, true, "a runner process is working");
    await quit(session);
    await gone(agents, "the runner outlived the app");

    session = await launch(userData);
    const { page, go } = session;
    await go(kept.chat);
    for (const text of ["The first half,", "and the second half.", "Working on it.", "Cut off here."]) {
      await log(page).getByRole("paragraph").filter({ hasText: text }).waitFor();
    }
    // The run ended with the server: it is a failed run, and the chat, its panel and the inbox say why.
    await page.getByRole("link", { name: /^Streaming\b.*\bDesk\b.*Last run failed$/ }).waitFor();
    assert.equal(await stopButton(page).count(), 0, "the run is over");
    const reason = "This run stopped because ApexBuild was closed.";
    await page.getByText(reason, { exact: true }).filter({ visible: true }).waitFor();
    const panel = page.getByRole("complementary", { name: "Session details" });
    await panel.getByText("Failed", { exact: true }).waitFor();
    for (const text of ["Live", "Running"]) assert.equal(await panel.getByText(text, { exact: true }).count(), 0, text);
    await shot(page, "interrupted-run");
    await go("/inbox");
    await page.getByRole("button", { name: /Run failed: Streaming/ }).first().click();
    await page.getByText(reason).filter({ visible: true }).first().waitFor();
    assert.equal(await page.getByText("stopped unexpectedly").count(), 0);
    await shot(page, "interrupted-inbox");
    await go(kept.task);
    assert.equal(await page.getByRole("textbox", { name: "Title" }).inputValue(), "Ship the desktop app");
    await go(kept.files);
    await page.getByText("This session is archived and hidden from the sidebar.").waitFor();
    assert.equal(await download(session, log(page).getByRole("link", { name: "Download notes.txt" }).first()), fileText);
    await go(kept.director);
    await log(page).getByRole("paragraph").filter({ hasText: "I looked around." }).waitFor();
    await go("/desk/agents");
    await page.getByRole("link", { name: /Scout/ }).first().waitFor();
    await mcp(`${kept.origin}/mcp`, kept.key, "tools/list", {});
    await quit(session);
  });

  it("finds the three runtimes and their models, offers full access, and shows no organizations", async () => {
    const session = await launch(userData);
    const { page, api, go } = session;
    // Made up: Codex lists its models only for someone who has a key. No run uses it.
    assert.equal((await api("POST", "/api/account/model-secrets", { name: "OPENAI_API_KEY", value: "sk-test-made-up" })).status, 201);

    // What the runner of the package reports, not the server's built-in lists.
    const file = path.join(userData, "data", "apex.db");
    const reported = await until(() => {
      const database = new DatabaseSync(file, { readOnly: true });
      try {
        const rows = database.prepare("select runtime_id, models from runtime_models order by reported_at").all();
        const models = Object.fromEntries(rows.map((row) => [row.runtime_id, JSON.parse(row.models).length]));
        return ["claude-agent-sdk", "codex-sdk", "pi-coding-agent"].every((id) => models[id] > 0) && models;
      } finally {
        database.close();
      }
    }, "the runner to report every runtime's models", 120_000);
    assert.ok(reported);

    await go("/desk/agents/new");
    for (const [runtime, model] of [["Claude Agent SDK", /^Claude /], ["Codex SDK", /^GPT-/], ["Pi", /^Claude /]]) {
      await page.getByRole("combobox", { name: "Model 1 runtime" }).click();
      await page.getByRole("option", { name: runtime, exact: true }).click();
      await page.getByRole("combobox", { name: "Model 1", exact: true }).click();
      const options = page.getByRole("option", { name: model });
      await options.first().waitFor();
      assert.ok((await options.count()) > 1, `${runtime} lists its models`);
      await page.keyboard.press("Escape");
    }

    await page.getByRole("textbox", { name: "Name" }).fill("Trusted");
    await shot(page, "agent-page");
    await page.getByRole("button", { name: "Create agent" }).click();
    await page.getByRole("link", { name: /Trusted/ }).first().waitFor();

    await go("/settings/workers");
    const access = page.getByRole("checkbox", { name: "Full access to this computer" });
    await access.waitFor();
    assert.equal(await access.isChecked(), false);
    await access.check();
    await shot(page, "computer-page");
    await page.getByRole("button", { name: "Save changes" }).click();
    await page.getByText("Changes saved").last().waitFor();
    const { workers } = (await api("GET", "/api/workers")).body;
    assert.equal(workers.find((worker) => worker.builtIn).settings.fullAccess, true);

    for (const [url, heading] of [["/settings/account", "Account"], ["/desk/general", "General"]]) {
      await go(url);
      await page.getByRole("heading", { name: heading, exact: true }).first().waitFor();
      assert.equal(await page.getByText(/organization/i).filter({ visible: true }).count(), 0, url);
    }
    await quit(session);
  });

  it("leaves a database of another version alone, and says which folder to delete", async () => {
    const other = mkdtempSync(path.join(root, "other-"));
    writeFileSync(path.join(other, "settings.json"), JSON.stringify({ mode: "local" }));
    const data = path.join(other, "data");
    mkdirSync(data);
    const file = path.join(data, "apex.db");
    let database = new DatabaseSync(file);
    database.exec("create table kept (note text); insert into kept values ('still here')");
    database.close();

    const app = await _electron.launch({ executablePath: executable, args: [...flags, `--user-data-dir=${other}`] });
    running = app;
    await rememberProcess(app);
    const page = await until(() => app.windows().find((p) => p.url().endsWith("status.html")), "the status page", 90_000);
    const message = page.locator("#message");
    await until(async () => (await message.textContent()).includes("another development version"), "the reason");
    assert.ok((await message.textContent()).includes(`delete the folder ${data} `), await message.textContent());
    await shot(page, "other-version");
    await quit({ app });

    database = new DatabaseSync(file, { readOnly: true });
    assert.deepEqual(database.prepare("select name from sqlite_master").all().map((row) => row.name), ["kept"]);
    assert.equal(database.prepare("select note from kept").get().note, "still here");
    database.close();
  });

  // Before the next ones, which make Claude the agent of new sessions.
  it("runs agents in the computer's containers, and leaves none behind", { skip: process.platform !== "linux" }, async () => {
    // The image of the app's own version, and no other.
    const { version } = JSON.parse(readFileSync(path.join(desktop, "package.json"), "utf8"));
    const docker = await startFakeDocker({ image: `ghcr.io/daethalus/apexbuild:${version}`, runnerDir: path.join(resources, "runner") });
    const { engine } = docker;
    const roles = () => [...engine.containers.values()].map((container) => container.labels["build.apex.role"]);
    const ready = ({ api }) =>
      until(async () => {
        const { status } = (await api("GET", "/api/workers")).body.workers[0];
        return status?.state === "ready" && status;
      }, "the worker to be ready", 60_000);
    const work = async (session) => {
      await newSession(session);
      await send(session.page, script("Contained", { reply: "From a container." }, { sleep: 600_000 }));
      await log(session.page).getByRole("paragraph").filter({ hasText: "From a container." }).waitFor();
      assert.deepEqual(roles(), ["run"]);
    };
    const serverLog = () => execFileSync("find", [userData, "-name", "server.log", "-exec", "cat", "{}", ";"], { encoding: "utf8" });
    try {
      let session = await launch(userData, docker.env);
      const [worker] = (await session.api("GET", "/api/workers")).body.workers;
      docker.state.hangPulls = true;
      // As Settings does it: full access, on since the test before, goes with it.
      const changed = await session.api("PATCH", `/api/workers/${worker.id}/settings`, { runtime: "container", fullAccess: false });
      assert.equal(changed.status, 200, JSON.stringify(changed.body));
      // Quit while the image downloads: the app doesn't wait for it.
      await until(() => engine.calls.some(([command]) => command === "pull"), "the download to start");
      await quit(session);
      docker.state.hangPulls = false;

      session = await launch(userData, docker.env);
      await ready(session);
      await work(session);
      const before = Date.now();
      await quit(session);
      assert.ok(Date.now() - before < 10_000, `it took ${Date.now() - before} ms`);
      assert.deepEqual(roles(), [], "containers left after quitting");
      assert.doesNotMatch(serverLog(), /did not stop in time/);

      // App and server killed at once: nobody is left to stop the container.
      session = await launch(userData, docker.env);
      await ready(session);
      await work(session);
      const [left] = engine.containers.keys();
      const server = descendants(session.app.process().pid).find((p) => /[\\/]server[\\/]index\.js/.test(p.command));
      process.kill(server.pid, "SIGKILL");
      killApp(session.app);
      running = null;
      await gone([server], "the server");
      assert.ok(engine.containers.has(left), "the container goes on");
      session = await launch(userData, docker.env);
      await ready(session);
      assert.ok(!engine.containers.has(left), "the next start removes it");
      assert.equal((await session.api("PATCH", `/api/workers/${worker.id}/settings`, { runtime: "local" })).status, 200);
      await quit(session);
    } finally {
      await docker.close();
    }
  });

  // The bundled Claude Code, held in the middle of a turn: a real agent process
  // for the next tests to look at and to lose.
  async function startClaudeRun(session) {
    const { page, api } = session;
    if (!kept.claude) {
      const variable = await api("PUT", "/api/workspaces/desk/environment-variables/ANTHROPIC_BASE_URL", { value: model.url });
      assert.equal(variable.status, 200, JSON.stringify(variable.body));
      const created = await api("POST", "/api/workspaces/desk/agents", {
        name: "Claude",
        role: "manager",
        isDefault: true,
        runtimes: [{ runtime: "claude-agent-sdk", model: "claude-sonnet-5-6" }],
      });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      kept.claude = true;
    }
    model.hold();
    await newSession(session);
    await send(page, "Say hello.");
    await until(() => model.held() > 0, "Claude Code to call the model", 120_000);
    const all = descendants(session.app.process().pid);
    const runner = all.find(isRunner);
    const claude = all.filter((p) => /claude-agent-sdk-[^\\/]*[\\/]claude/.test(p.command));
    assert.ok(runner && claude.length, `a runner and the bundled Claude Code:\n${all.map((p) => p.command.slice(0, 200)).join("\n")}`);
    return { runner, all, commandsInherit: descendants(runner.pid) };
  }

  it("runs the bundled Claude Code without the app's secrets in its environment", async (test) => {
    const session = await launch(userData);
    const { commandsInherit } = await startClaudeRun(session);
    for (const child of commandsInherit) {
      const names = environmentOf(child.pid);
      if (!names) {
        test.diagnostic("Not checked: Windows does not let a process's environment be read.");
        break;
      }
      // macOS may hide the environment of a signed binary; Linux never does.
      if (process.platform === "linux" && /claude-agent-sdk/.test(child.command)) assert.ok(names.includes("APEX_AGENT_WORKDIR"), "the agent's environment");
      assert.deepEqual(names.filter((n) => n === "ELECTRON_RUN_AS_NODE" || n === "APEX_LAUNCH_TOKEN"), [], child.command.slice(0, 200));
    }
    model.release();
    await log(session.page).getByRole("paragraph").filter({ hasText: "Fake model reply." }).waitFor();
    await quit(session);
  });

  it("leaves no process behind when the app is killed", async () => {
    const session = await launch(userData);
    const { all } = await startClaudeRun(session);
    killApp(session.app);
    running = null;
    // Opened again at once, while the old server may still be stopping.
    const again = await launch(userData);
    assert.equal(again.origin, kept.origin, "on the usual port");
    await gone(all, "processes left after the app was killed");
    model.release();
    await quit(again);
  });

  it("leaves no runner or agent behind when the server is killed, and restarts it", async () => {
    const session = await launch(userData);
    const { app } = session;
    const { runner } = await startClaudeRun(session);
    const server = processes().find((p) => p.pid === runner.ppid);
    assert.match(server.command, /[\\/]server[\\/]index\.js/);
    const under = descendants(server.pid);
    process.kill(server.pid, "SIGKILL");
    await gone([server, ...under], "processes left after the server was killed");
    model.release();

    const status = await until(() => app.windows().find((p) => p.url().endsWith("status.html")), "the status page");
    await status.getByRole("button", { name: "Restart" }).click();
    const page = await until(() => app.windows().find((p) => p.url().startsWith(kept.origin) && !p.url().includes("/api/")), "the app again");
    // On the same port and signed in: a session's address still opens it.
    await page.goto(kept.origin + kept.chat);
    await log(page).getByRole("paragraph").filter({ hasText: "and the second half." }).waitFor({ timeout: 60_000 });
    await quit(session);
  });
});
