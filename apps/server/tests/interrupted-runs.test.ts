// What people see of a run that was cut off because the server stopped: the
// chat, the panel beside it and the inbox say the same, and tell a stop from a
// crash (docs/architecture.md §5.2).
import { dataDir } from "./helpers/env.ts";
import { type Api, apiWith, cookieOf, LOCAL, localOwner, startOn, useLocalRuntime } from "./helpers/process.ts";

import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";

import { Connection } from "../src/server/db/connection.ts";

const script = JSON.stringify([{ title: "Cut off" }, { reply: "Half an answer" }, { sleep: 600_000 }, { reply: "never" }]);

/** A workspace with an agent in the middle of a reply; returns how to read it again. */
async function startRun(api: Api) {
  await api("/workspaces", { method: "POST", body: { name: "Desk" }, status: 201 });
  const body = { name: "Scout", role: "manager", instructions: "", runtimes: [{ runtime: "scripted", model: "scripted" }] };
  await api("/workspaces/desk/agents", { method: "POST", body, status: 201 });
  const { session } = await api("/sessions", { method: "POST", body: { workspace: "desk", title: "Cut off" }, status: 201 });
  const route = `/sessions/${session.id}`;
  await api(`${route}/runs`, { method: "POST", body: { message: script }, status: 202 });
  for (let i = 0; ; i++) {
    const { session } = await api(route);
    const replied = session.messages.some((m: any) => m.role === "assistant" && m.versions[0]?.includes("Half an answer"));
    if (replied && session.agent?.manager.status === "running") break;
    assert.ok(i < 300, "the run replies");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return route;
}

/** Everything that tells how the run ended says `reason`. */
async function expectEnded(api: Api, route: string, reason: string) {
  const { session } = await api(route);
  assert.equal(session.activeRun, null);
  assert.equal(session.lastRun.status, "failed");
  assert.equal(session.lastRun.error, reason);
  assert.equal(session.agent.manager.status, "failed", "the panel");
  assert.equal(session.agent.manager.step, "Run failed");
  assert.equal(session.messages.at(-1).streaming ?? false, false);
  const { items } = await api("/workspaces/desk/inbox");
  assert.equal(items.length, 1);
  assert.equal(items[0].title, "Run failed: Cut off");
  assert.equal(items[0].preview, reason);
  assert.match(items[0].body, new RegExp(`${reason.replace(".", "\\.")}$`));
}

const issuesIn = (directory: string) => {
  const connection = new Connection(path.join(directory, "apex.db"));
  const kinds = connection.all("select kind from run_issues").map((row) => row.kind);
  connection.close();
  return kinds;
};

test("desktop app: closed during a run", async () => {
  const directory = path.join(dataDir, "closed");
  let server = await startOn(directory, LOCAL);
  const route = await startRun(await localOwner(server.url));
  assert.equal(await server.stop(), 0);
  // The watchdog tells nobody about it.
  assert.deepEqual(issuesIn(directory), ["server_stopped"]);

  // Versions before this one left the panel at work: that is mended when read.
  const connection = new Connection(path.join(directory, "apex.db"));
  connection.exec("update sessions set agent = json_set(agent, '$.manager.status', 'running', '$.manager.step', 'Writing')");
  connection.close();

  server = await startOn(directory, LOCAL);
  await expectEnded(await localOwner(server.url), route, "This run stopped because ApexBuild was closed.");
  assert.equal(await server.stop(), 0);
});

test("online server: restarted during a run", async () => {
  const directory = path.join(dataDir, "restarted");
  let server = await startOn(directory);
  const response = await fetch(`${server.url}/api/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: "ann@example.com", password: "test-password-123", name: "Ann" }),
  });
  const cookie = cookieOf(response);
  await useLocalRuntime(apiWith(server.url, cookie));
  const route = await startRun(apiWith(server.url, cookie));
  assert.equal(await server.stop(), 0);

  server = await startOn(directory);
  await expectEnded(apiWith(server.url, cookie), route, "This run stopped because the server was restarted.");
  assert.equal(await server.stop(), 0);
});

test("a server that is killed during a run reads as a crash", { skip: process.platform === "win32" }, async () => {
  const directory = path.join(dataDir, "killed");
  let server = await startOn(directory, LOCAL);
  const route = await startRun(await localOwner(server.url));
  await server.stop("SIGKILL");

  server = await startOn(directory, LOCAL);
  await expectEnded(await localOwner(server.url), route, "This run stopped because ApexBuild ended unexpectedly.");
  assert.equal(await server.stop(), 0);
});
