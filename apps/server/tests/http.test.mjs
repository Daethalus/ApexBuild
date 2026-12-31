// The server over HTTP on a first start: the first account, the routes that are
// new in ApexBuild, the generic answers, and one run watched over SSE.
import "./helpers/env.ts";
import { startTestServer } from "./helpers/server.mjs";
import { startFakeWorker } from "./helpers/worker.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";

const { baseUrl, workerToken } = await startTestServer({ empty: true });
const { isWatched } = await import("../src/server/signals.ts");

async function api(path, { cookie, method = "GET", body, status = 200, headers = {} } = {}) {
  const response = await fetch(baseUrl + path, {
    method,
    redirect: "manual",
    headers: { "Content-Type": "application/json", ...(cookie && { Cookie: cookie }), ...headers },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  assert.equal(response.status, status, `${method} ${path}: ${text}`);
  const data = text && response.headers.get("content-type")?.includes("json") ? JSON.parse(text) : text;
  return { data, response };
}

async function register(name, status = 201) {
  const { data, response } = await api("/api/auth/register", {
    method: "POST",
    body: { email: `${randomUUID()}@example.com`, password: "test-password-123", name },
    status,
  });
  return { user: data.user, cookie: response.headers.getSetCookie()[0]?.split(";")[0] };
}

async function until(what, check, ms = 10_000) {
  for (const end = Date.now() + ms; Date.now() < end; ) {
    const value = await check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail(`Waited too long for ${what}`);
}

let admin;
let member;
let workspace;

test("the first account is the server's admin and closes registration", async () => {
  assert.equal((await api("/api/auth/options")).data.canRegister, true);
  // Two at once: one is first, the other finds registration closed.
  const answers = await Promise.all(
    ["Ada", "Eve"].map((name) =>
      fetch(`${baseUrl}/api/auth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: `${name}@example.com`, password: "test-password-123", name }),
      })
    )
  );
  assert.deepEqual(answers.map((r) => r.status).sort(), [201, 403]);
  const winner = answers.find((r) => r.status === 201);
  admin = { cookie: winner.headers.getSetCookie()[0].split(";")[0] };
  assert.equal((await api("/api/auth/me", admin)).data.user.serverAdmin, true);
  assert.equal((await api("/api/auth/options")).data.canRegister, false);
});

test("PATCH /api/registration opens and closes registration, for server admins", async () => {
  const open = (registrationOpen, options) =>
    api("/api/registration", { method: "PATCH", body: { registrationOpen }, ...options });
  await open(true, { status: 401 });
  assert.deepEqual((await open(true, admin)).data, { registrationOpen: true });
  member = await register("Member");
  assert.equal(member.user.serverAdmin, false);
  await open(false, { cookie: member.cookie, status: 403 });
  await open("yes", { cookie: admin.cookie, status: 400 });
  assert.deepEqual((await open(false, admin)).data, { registrationOpen: false });
  await register("Late", 403);
});

test("the routes the web app's pages read", async () => {
  ({
    data: { workspace },
  } = await api("/api/workspaces", { ...admin, method: "POST", body: { name: "Acme" }, status: 201 }));
  assert.deepEqual((await api(`/api/workspaces/${workspace.slug}/access`, admin)).data, {
    workspaceId: workspace.id,
    role: "admin",
  });
  await api("/api/workspaces/nobody/access", { ...admin, status: 404 });
  // For the page, a workspace of others is one that doesn't exist.
  await api(`/api/workspaces/${workspace.slug}/access`, { cookie: member.cookie, status: 404 });
  const { article } = (await api("/api/knowledge/apex-merges", admin)).data;
  assert.equal(article.slug, "apex-merges");
  assert.match(article.body, /list_merges/);
  await api("/api/knowledge/apex-nope", { ...admin, status: 404 });
  await api("/api/knowledge/apex-merges", { status: 401 });
  // Only the local mode has a launch token.
  await api("/api/auth/local?token=x", { status: 404 });
  assert.deepEqual((await api("/api/registration/invites/preview?token=nope")).data, { preview: null });
});

test("unknown routes, methods, HEAD, OPTIONS and requests from other sites", async () => {
  assert.deepEqual((await api("/api/nope", { status: 404 })).data, { error: "Not found" });
  const wrong = await api("/api/auth/login", { method: "DELETE", status: 405 });
  assert.match(wrong.response.headers.get("allow"), /POST/);
  const options = await api("/api/health", { method: "OPTIONS", status: 204 });
  assert.match(options.response.headers.get("allow"), /GET, HEAD/);
  const head = await fetch(`${baseUrl}/api/health`, { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), "");
  assert.equal(head.headers.get("x-frame-options"), "DENY");
  await api("/api/workspaces", {
    ...admin,
    method: "POST",
    body: { name: "Forged" },
    headers: { "Sec-Fetch-Site": "cross-site" },
    status: 403,
  });
  // A runner of an older protocol is told so, and who told it.
  const old = await api("/api/runner/runs/x", { headers: { "X-Apex-Protocol": "0" }, status: 426 });
  assert.equal(old.response.headers.get("x-apex-api"), "1");
});

test("what the web app loads is compressed for clients that read gzip", async () => {
  const path = "/api/auth/options";
  const response = await fetch(baseUrl + path, { headers: { "Accept-Encoding": "gzip" } });
  assert.equal(response.headers.get("content-encoding"), "gzip");
  assert.match(response.headers.get("vary"), /Accept-Encoding/i);
  assert.equal(response.headers.get("x-frame-options"), "DENY");
  const plain = await fetch(baseUrl + path, { headers: { "Accept-Encoding": "identity" } });
  assert.equal(plain.headers.get("content-encoding"), null);
  assert.deepEqual(await response.json(), await plain.json());
  // Runners and workers get theirs as it is.
  assert.equal((await fetch(`${baseUrl}/api/runner/runs/x`)).headers.get("content-encoding"), null);
});

test("an idle connection stays open longer than a reverse proxy keeps it", async () => {
  const response = await fetch(`${baseUrl}/api/health`);
  const seconds = Number(/timeout=(\d+)/.exec(response.headers.get("keep-alive"))?.[1]);
  assert.ok(seconds > 120, response.headers.get("keep-alive"));
});

test("a run is watched over SSE, resumes from a cursor, and the server lets go of a closed stream", async () => {
  startFakeWorker({ baseUrl, workerToken });
  const at = `/api/workspaces/${workspace.slug}`;
  const { agent } = (
    await api(`${at}/agents`, {
      ...admin,
      method: "POST",
      body: { name: "Manager", role: "manager", instructions: "", runtimes: [{ runtime: "scripted", model: "scripted" }] },
      status: 201,
    })
  ).data;
  const { session } = (await api("/api/sessions", { ...admin, method: "POST", body: { workspace: workspace.slug, title: "SSE" }, status: 201 })).data;

  /** Reads events until one matches; leaves the stream open. */
  async function listen(headers = {}) {
    const abort = new AbortController();
    const response = await fetch(`${baseUrl}/api/sessions/${session.id}/events`, {
      headers: { Cookie: admin.cookie, ...headers },
      signal: abort.signal,
    });
    assert.match(response.headers.get("content-type"), /text\/event-stream/);
    assert.equal(response.headers.get("content-encoding"), null);
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    const events = [];
    let buffer = "";
    return {
      events,
      close: () => abort.abort(),
      async waitFor(match) {
        while (!events.some(match)) {
          const { value, done } = await reader.read();
          assert.ok(!done, "the stream ended early");
          buffer += value;
          const blocks = buffer.split("\n\n");
          buffer = blocks.pop();
          for (const block of blocks) {
            const id = /^id: (.*)$/m.exec(block)?.[1];
            const data = /^data: (.*)$/m.exec(block)?.[1];
            if (id && data) events.push({ id: Number(id), ...JSON.parse(data) });
          }
        }
      },
    };
  }

  const stream = await listen();
  await api(`/api/sessions/${session.id}/runs`, {
    ...admin,
    method: "POST",
    body: { agentId: agent.id, message: JSON.stringify([{ sleep: 200 }, { reply: "Hello from the run." }]) },
    status: 202,
  });
  const isEnd = (event) => JSON.stringify(event).includes('"completed"') && JSON.stringify(event).includes("run-updated");
  await stream.waitFor(isEnd);
  assert.ok(stream.events.some((event) => JSON.stringify(event).includes("Hello from the run.")));
  const ids = stream.events.map((event) => event.id);
  assert.deepEqual(ids, [...ids].sort((a, b) => a - b));
  assert.equal(new Set(ids).size, ids.length);

  // From a cursor: exactly what came after it.
  const middle = ids[Math.floor(ids.length / 2)];
  const resumed = await listen({ "Last-Event-ID": String(middle) });
  await resumed.waitFor(isEnd);
  assert.deepEqual(resumed.events.map((event) => event.id), ids.filter((id) => id > middle));

  assert.ok(isWatched(`session:${session.id}`));
  stream.close();
  resumed.close();
  await until("the server to end the streams", () => !isWatched(`session:${session.id}`));
});
