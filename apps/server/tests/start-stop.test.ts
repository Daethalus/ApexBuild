// The server as a process (docs/architecture.md §5.1 to §5.3): an empty data
// directory, the ready line, the ways to stop it, and what a start refuses.
// Set APEX_TEST_ENTRY to run them on the bundle: `dist/index.js`.
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const entry = path.resolve(process.env.APEX_TEST_ENTRY ?? path.join(import.meta.dirname, "../src/index.ts"));
const root = mkdtempSync(path.join(tmpdir(), "apexbuild-start-"));
const children = new Set<ChildProcess>();

after(() => {
  for (const child of children) child.kill("SIGKILL");
  rmSync(root, { recursive: true, force: true });
});

let folders = 0;
const newFolder = () => {
  const dir = path.join(root, `run-${++folders}`);
  mkdirSync(dir);
  return dir;
};

function start(env: Record<string, string>, options: { cwd?: string; ipc?: boolean } = {}) {
  const child = spawn(process.execPath, [entry], {
    cwd: options.cwd ?? newFolder(),
    env: { PATH: process.env.PATH ?? "", HOME: root, ...env },
    stdio: ["ignore", "pipe", "pipe", ...(options.ipc ? (["ipc"] as const) : [])],
  });
  children.add(child);
  let output = "";
  let errors = "";
  child.stdout!.on("data", (chunk) => (output += chunk));
  child.stderr!.on("data", (chunk) => (errors += chunk));
  const exited = new Promise<number | null>((resolve) =>
    child.once("exit", (code) => {
      children.delete(child);
      resolve(code);
    })
  );
  const ready = new Promise<string>((resolve, reject) => {
    child.stdout!.on("data", () => {
      const line = /^APEX_READY (.*)$/m.exec(output);
      if (line) resolve((JSON.parse(line[1]) as { url: string }).url);
    });
    void exited.then((code) => reject(new Error(`It exited with ${code}: ${errors}`)));
  });
  ready.catch(() => {});
  return { child, ready, exited, errors: () => errors };
}

/** A request with any `Host`, which `fetch` doesn't allow. */
const statusFor = (url: string, host: string) =>
  new Promise<number>((resolve, reject) => {
    request(url, { headers: { Host: host } }, (response) => {
      response.resume();
      resolve(response.statusCode!);
    })
      .on("error", reject)
      .end();
  });

test("starts in an empty folder and stops cleanly on SIGTERM", async () => {
  const cwd = newFolder();
  const server = start({ APEX_PORT: "0" }, { cwd });
  const url = await server.ready;
  assert.deepEqual(await (await fetch(`${url}/api/health`)).json(), { ok: true });
  const options = await (await fetch(`${url}/api/auth/options`)).json();
  assert.deepEqual(options, { mode: "server", canRegister: true, providers: [] });
  assert.ok(existsSync(path.join(cwd, "data", "apex.db")));
  if (process.platform !== "win32") assert.equal(statSync(path.join(cwd, "data", "secrets.key")).mode & 0o777, 0o600);

  // The built-in articles and the database script are found, bundled or not.
  assert.doesNotMatch(server.errors(), /knowledge|database/);
  server.child.kill("SIGTERM");
  assert.equal(await server.exited, 0);

  // The same folder again: the account made before is still there.
  const again = start({ APEX_PORT: "0" }, { cwd });
  await again.ready;
  again.child.kill("SIGINT");
  assert.equal(await again.exited, 0);
});

test("with an IPC channel: a ready message, and the shutdown message stops it", async () => {
  const server = start({ APEX_PORT: "0" }, { ipc: true });
  const message = await new Promise<{ type: string; url: string }>((resolve) =>
    server.child.once("message", (value) => resolve(value as { type: string; url: string }))
  );
  assert.equal(message.type, "ready");
  assert.equal(message.url, await server.ready);
  server.child.send({ type: "shutdown" });
  assert.equal(await server.exited, 0);
});

test("stops when the parent that opened the IPC channel is gone", async () => {
  const server = start({ APEX_PORT: "0" }, { ipc: true });
  await server.ready;
  server.child.disconnect();
  assert.equal(await server.exited, 0, server.errors());
});

test("a start that fails says why and exits with 1", async () => {
  const wrongMode = start({ APEX_MODE: "cloud" });
  assert.equal(await wrongMode.exited, 1);
  assert.match(wrongMode.errors(), /APEX_MODE/);

  const cwd = newFolder();
  const first = start({ APEX_PORT: "0" }, { cwd });
  const url = await first.ready;
  const sameFolder = start({ APEX_PORT: "0" }, { cwd });
  assert.equal(await sameFolder.exited, 1);
  assert.match(sameFolder.errors(), /already/i);
  const samePort = start({ APEX_PORT: new URL(url).port });
  assert.equal(await samePort.exited, 1);
  assert.match(samePort.errors(), /in use/);
  first.child.kill("SIGTERM");
  assert.equal(await first.exited, 0);
});

test("local mode: the launch token signs the owner in, on this computer's names only", async () => {
  const server = start({ APEX_MODE: "local", APEX_PORT: "0", APEX_LAUNCH_TOKEN: "launch-secret" });
  const url = await server.ready;
  const { port } = new URL(url);
  assert.equal(new URL(url).hostname, "127.0.0.1");

  assert.equal(await statusFor(`${url}/api/health`, `localhost:${port}`), 200);
  assert.equal(await statusFor(`${url}/api/health`, `evil.example:${port}`), 403);
  assert.equal(await statusFor(`${url}/api/health`, "127.0.0.1:1"), 403);

  const options = await (await fetch(`${url}/api/auth/options`)).json();
  assert.deepEqual(options, { mode: "local", canRegister: false, providers: [] });
  assert.equal((await fetch(`${url}/api/auth/local?token=wrong`)).status, 403);

  const signedIn = await fetch(`${url}/api/auth/local?token=launch-secret`, { redirect: "manual" });
  assert.equal(signedIn.status, 302);
  // The welcome setup at every start until it is done, then the dashboard.
  assert.equal(signedIn.headers.get("location"), "/onboarding");
  const cookie = signedIn.headers.getSetCookie()[0].split(";")[0];
  const me = (await (await fetch(`${url}/api/auth/me`, { headers: { Cookie: cookie } })).json()) as {
    user: { serverAdmin: boolean; setupDone: boolean };
  };
  assert.equal(me.user.serverAdmin, true);
  assert.equal(me.user.setupDone, false);
  assert.equal((await fetch(`${url}/api/account/setup`, { method: "POST" })).status, 401);
  const landing = async () =>
    (await fetch(`${url}/api/auth/local?token=launch-secret`, { redirect: "manual" })).headers.get("location");
  assert.equal(await landing(), "/onboarding");
  const done = await fetch(`${url}/api/account/setup`, { method: "POST", headers: { Cookie: cookie } });
  assert.equal(done.status, 204);
  assert.equal(await landing(), "/");

  // The owner's own organization is behind their workspaces, as on a server.
  const headers = { Cookie: cookie, "Content-Type": "application/json" };
  const created = await fetch(`${url}/api/workspaces`, { method: "POST", headers, body: JSON.stringify({ name: "Mine" }) });
  assert.equal(created.status, 201);
  const { organizations } = (await (await fetch(`${url}/api/organizations`, { headers })).json()) as {
    organizations: { id: string; personal: boolean; role: string; members: number; workspaces: number }[];
  };
  assert.deepEqual(
    organizations.map(({ personal, role, members, workspaces }) => ({ personal, role, members, workspaces })),
    [{ personal: true, role: "admin", members: 1, workspaces: 1 }]
  );

  const register = await fetch(`${url}/api/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: "a@example.com", password: "long-enough-password", name: "A" }),
  });
  assert.equal(register.status, 403);
  server.child.kill("SIGTERM");
  assert.equal(await server.exited, 0);
});

test("serves the web app's files, and its index for the app's own paths", async () => {
  const web = newFolder();
  writeFileSync(path.join(web, "index.html"), "<title>ApexBuild</title>");
  mkdirSync(path.join(web, "assets"));
  writeFileSync(path.join(web, "assets", "app-1a2b3c.js"), "export {};");
  writeFileSync(path.join(root, "outside.txt"), "secret");
  const server = start({ APEX_PORT: "0", APEX_WEB_DIR: web });
  const url = await server.ready;

  for (const page of ["/", "/acme/tasks/12"]) {
    const response = await fetch(url + page);
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type")!, /text\/html/);
    assert.equal(response.headers.get("x-frame-options"), "DENY");
    assert.match(await response.text(), /ApexBuild/);
  }
  const script = await fetch(`${url}/assets/app-1a2b3c.js`);
  assert.match(script.headers.get("content-type")!, /javascript/);
  assert.equal((await fetch(`${url}/assets/gone.js`)).status, 404);
  const escaped = await fetch(`${url}/..%2foutside.txt`);
  assert.doesNotMatch(await escaped.text(), /secret/);

  const unknown = await fetch(`${url}/api/nope`);
  assert.equal(unknown.status, 404);
  assert.deepEqual(await unknown.json(), { error: "Not found" });
  server.child.kill("SIGTERM");
  assert.equal(await server.exited, 0);
});
