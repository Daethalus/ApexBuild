// The server's lifecycle, with the fake server under plain Node.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

import { choosePort } from "../../src/main/port.ts";
import { ServerProcess } from "../../src/main/server.ts";

const root = mkdtempSync(path.join(tmpdir(), "apex-desktop-server-"));
const started: ServerProcess[] = [];
after(() => {
  for (const server of started) server.killNow();
  // Windows holds a directory for a moment after its processes are gone.
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    // A zombie still answers; it is dead all the same.
    return process.platform !== "linux" || !/^State:\s+Z/m.test(readFileSync(`/proc/${pid}/status`, "utf8"));
  } catch {
    return false;
  }
};
const gone = async (pids: number[]) => {
  for (let i = 0; i < 50 && pids.some(alive); i++) await new Promise((r) => setTimeout(r, 100));
  return pids.filter(alive);
};

let run = 0;
async function setup(extra: NodeJS.ProcessEnv = {}, options: { stopTimeoutMs?: number; readyTimeoutMs?: number } = {}) {
  const directory = path.join(root, String(++run));
  const port = await choosePort(null);
  const lines: string[] = [];
  const server = new ServerProcess({
    execPath: process.execPath,
    entry: path.resolve(import.meta.dirname, "../fake-server.mjs"),
    cwd: root,
    port,
    env: {
      ...process.env,
      APEX_MODE: "local",
      APEX_PORT: String(port),
      APEX_DATA_DIR: path.join(directory, "data"),
      APEX_LAUNCH_TOKEN: "launch-secret",
      FAKE_PID_DIR: path.join(directory, "pids"),
      ...extra,
    },
    secrets: ["launch-secret"],
    log: (line) => lines.push(line),
    ...options,
  });
  started.push(server);
  const pids = (): number[] => {
    const dir = path.join(directory, "pids");
    return readdirSync(dir).flatMap((file) => JSON.parse(readFileSync(path.join(dir, file), "utf8")));
  };
  return { server, port, lines, pids };
}

describe("server process", () => {
  it("starts, signs in, stops with the message and leaves nothing", async () => {
    const { server, port, lines, pids } = await setup();
    const url = await server.start();
    assert.equal(url, `http://127.0.0.1:${port}`);
    const response = await fetch(`${url}/api/auth/local?token=launch-secret`, { redirect: "manual" });
    assert.equal(response.status, 302);
    const all = pids();
    assert.equal(all.length, 3);
    let unexpected = false;
    server.onExit = () => (unexpected = true);
    await server.stop();
    assert.equal(server.running, false);
    assert.equal(unexpected, false);
    assert.deepEqual(await gone(all), []);
    assert.ok(lines.includes("fake server stopped cleanly"));
    assert.ok(!lines.join("\n").includes("launch-secret"));
  });

  it("kills the whole tree when shutdown is ignored", async () => {
    const { server, lines, pids } = await setup({ FAKE_IGNORE_SHUTDOWN: "1" }, { stopTimeoutMs: 500 });
    await server.start();
    const all = pids();
    await server.stop();
    assert.deepEqual(await gone(all), []);
    assert.match(lines.join("\n"), /did not stop in time/);
  });

  it("reports a crash and cleans up the process group", async () => {
    const { server, pids } = await setup();
    const url = await server.start();
    const exit = new Promise<string>((resolve) => (server.onExit = resolve));
    await fetch(`${url}/__test/crash`);
    assert.match(await exit, /code 7/);
    assert.match(server.tail(), /crashed on purpose/);
    const [own, grouped, left] = pids();
    // The one that left the group is beyond reach once its parent is dead.
    assert.deepEqual(await gone([own!, grouped!]), []);
    // Windows has ended it with its parent already.
    if (alive(left!)) process.kill(left!, "SIGKILL");
  });

  it("rejects a failed start with the reason in the tail", async () => {
    const { server } = await setup({ FAKE_FAIL_START: "1" });
    await assert.rejects(server.start(), /exited with code 1/);
    assert.match(server.tail(), /database is corrupt/);
    assert.equal(server.running, false);
  });

  it("rejects a failed start with the server's own words when it said why", async () => {
    const { server } = await setup({ FAKE_FAIL_START: "The database is from another version." });
    await assert.rejects(server.start(), { message: "The database is from another version." });
  });

  it("gives up on a server that is never ready", async () => {
    const { server, pids } = await setup({ FAKE_NEVER_READY: "1" }, { readyTimeoutMs: 5000 });
    await assert.rejects(server.start(), /not ready/);
    assert.deepEqual(await gone(pids()), []);
  });

  it("can be stopped while starting", async () => {
    const { server } = await setup({ FAKE_NEVER_READY: "1" }, { stopTimeoutMs: 500 });
    const starting = assert.rejects(server.start());
    await server.stop();
    await starting;
    assert.equal(server.running, false);
  });

  it("can be started again on the same port", async () => {
    const { server, port } = await setup();
    await server.start();
    await server.stop();
    assert.equal(await server.start(), `http://127.0.0.1:${port}`);
    await server.stop();
  });
});
