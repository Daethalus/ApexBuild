import "./helpers/env.ts";
import { startTestServer } from "./helpers/server.mjs";
import { startFakeWorker } from "./helpers/worker.mjs";
import { sql } from "./helpers/sql.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";


// Read-only, workspace-scoped session search, end to end. One user's session
// is found and read from another user's session in the same workspace — by
// message content, by title and through a subagent (worker role) — and
// nothing of the shared workspace is visible from another one. Runs against
// the test server with the scripted runtime enabled (the same setup as
// tests/subagents.test.mjs):
//
// Each test workspace is removed in finally; existing workspaces and their
// contents are never edited.
const { baseUrl, workerToken } = await startTestServer();
startFakeWorker({ baseUrl, workerToken });

test("session search and reads are workspace-scoped and read-only", { timeout: 240_000 }, async (t) => {
  const workspaceIds = [];
  const cookies = new Map();

  async function api(path, { user = "a", workspace, method = "GET", body, status = 200 } = {}) {
    const response = await fetch(new URL(workspace ? `/api/workspaces/${workspace}${path}` : `/api${path}`, baseUrl), {
      method,
      headers: {
        "Content-Type": "application/json",
        Cookie: cookies.get(user),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const data = response.status === 204 ? undefined : await response.json();
    assert.equal(response.status, status, `${method} ${path}: ${JSON.stringify(data)}`);
    return { data, response };
  }

  async function signUp(name) {
    const response = await fetch(new URL("/api/auth/register", baseUrl), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: `test-${randomUUID()}@example.com`,
        password: "test-password-123",
        name,
      }),
    });
    const text = await response.text();
    assert.equal(response.status, 201, text);
    const cookie = (response.headers.getSetCookie?.()[0] ?? response.headers.get("set-cookie")).split(";")[0];
    return cookie;
  }

  async function createWorkspace(user, name) {
    const { data } = await api("/workspaces", { user, method: "POST", body: { name }, status: 201 });
    workspaceIds.push(data.workspace.id);
    return data.workspace;
  }

  async function createAgent(user, workspace, name, role = "manager") {
    const { data } = await api("/runtimes", { user });
    const runtime = data.runtimes.find((item) => item.id === "scripted");
    assert.ok(runtime, "The scripted runtime must be enabled for these tests");
    const { data: created } = await api("/agents", {
      user,
      workspace,
      method: "POST",
      body: {
        name,
        role,
        instructions: "Scripted test agent.",
        runtimes: [{ runtime: runtime.id, model: runtime.models[0].id }],
      },
      status: 201,
    });
    return created.agent;
  }

  async function createSession(user, workspace, title) {
    const { data } = await api("/sessions", {
      user,
      method: "POST",
      body: { workspace, title: title ?? `Session test ${randomUUID()}` },
      status: 201,
    });
    return data.session.id;
  }

  const script = (steps) => JSON.stringify(steps);

  /**
   * Queue a scripted reply. A wake run of the manager may still be streaming
   * when the next script is queued — a session allows one reply at a time — so
   * the 409 for "already in progress" is retried; it clears on its own.
   */
  async function runScripted(user, sessionId, agentId, steps) {
    for (let attempt = 0; ; attempt++) {
      const response = await fetch(new URL(`/api/sessions/${sessionId}/runs`, baseUrl), {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookies.get(user) },
        body: JSON.stringify({ agentId, message: script(steps) }),
      });
      const text = await response.text();
      if (response.status === 409 && /already in progress/.test(text) && attempt < 150) {
        await new Promise((resolve) => setTimeout(resolve, 200));
        continue;
      }
      assert.equal(response.status, 202, text);
      return;
    }
  }

  async function session(user, sessionId) {
    return (await api(`/sessions/${sessionId}`, { user })).data.session;
  }

  async function waitFor(label, fn, timeout = 90_000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      const value = await fn();
      if (value) return value;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    throw new Error(`Timed out waiting for ${label}`);
  }

  /** Runs `steps` (which must end in a `reply`) and returns its tool calls. */
  async function runAndGet(user, sessionId, agentId, steps, marker) {
    await runScripted(user, sessionId, agentId, steps);
    const detail = await waitFor(`the reply "${marker}"`, async () => {
      const current = await session(user, sessionId);
      return !current.activeRun && current.messages.some((m) => m.versions[0] === marker)
        ? current
        : null;
    });
    return detail.messages.flatMap((m) => m.tools ?? []);
  }

  const byName = (calls, name) => calls.find((t) => t.name === name);
  const parse = (tool) => JSON.parse(tool.output);

  // A and B share a workspace; C has one of its own.
  for (const [user, name] of [["a", "Session test A"], ["b", "Session test B"], ["c", "Session test C"]]) {
    cookies.set(user, await signUp(name));
  }
  const { slug: shared, organization } = await createWorkspace("a", `Sessions test ${randomUUID()}`);
  const outside = (await createWorkspace("c", `Sessions outside ${randomUUID()}`)).slug;
  // Add B to A's workspace, through its organization.
  const { data: me } = await api("/auth/me", { user: "b" });
  await api(`/organizations/${organization.id}/members`, {
    user: "a",
    method: "POST",
    body: { userId: me.user.id, role: "member" },
    status: 201,
  });

  const sharedManager = await createAgent("a", shared, "Scripted search manager");
  const sharedWorker = await createAgent("a", shared, "Scripted search worker", "worker");
  // Agents are each member's own: b runs theirs,
  // named like a's.
  const bManager = await createAgent("b", shared, "Scripted search manager");
  await createAgent("b", shared, "Scripted search worker", "worker");
  const outsideManager = await createAgent("c", outside, "Scripted search manager");

  // A's session holds the content the other sessions must find: the needle in
  // its reply, not its title, so the search below matches message content. It
  // keeps the placeholder title so the scripted `title` step can name it.
  const needle = `zephyr${randomUUID().slice(0, 8)}`;
  const seeded = await createSession("a", shared, "New session");
  await runScripted("a", seeded, sharedManager.id, [
    { title: "Deployment notes" },
    { reply: `The ${needle} cluster needs three nodes in eu-1.` },
  ]);
  await waitFor("the seeded reply", async () => {
    const current = await session("a", seeded);
    return !current.activeRun && current.messages.some((m) => m.versions[0]?.includes(needle))
      ? current
      : null;
  });
  assert.equal((await session("a", seeded)).title, "Deployment notes");

  try {
    await t.test("another user's session is found by content and title, then read", async () => {
      const titleNeedle = `quasar${randomUUID().slice(0, 8)}`;
      const sessionId = await createSession("b", shared, `Research ${titleNeedle}`);
      const calls = await runAndGet("b", sessionId, bManager.id, [
        { tool: "search_sessions", input: { query: needle } },
        { tool: "search_sessions", input: { query: titleNeedle } },
        { tool: "get_session", input: { session: seeded } },
        { reply: "Read the notes." },
      ], "Read the notes.");

      const searches = calls.filter((t) => t.name === "search_sessions");
      assert.equal(searches.length, 2);
      assert.ok(searches.every((t) => t.state === "output-available"), searches.map((t) => t.errorText).join());

      const [byContent, byTitle] = searches.map(parse);
      const hit = byContent.sessions.find((s) => s.id === seeded);
      assert.ok(hit, `the seeded session is found: ${searches[0].output}`);
      assert.equal(hit.messages, 2, "user prompt and assistant reply");
      assert.equal(hit.self, false);
      assert.ok(hit.excerpt.includes(needle), "the excerpt shows the match");
      assert.equal(byTitle.total, 1, `only the titled session matches: ${searches[1].output}`);
      assert.equal(byTitle.sessions[0].id, sessionId);
      assert.equal(byTitle.sessions[0].self, true);

      const read = parse(byName(calls, "get_session"));
      assert.equal(read.session.id, seeded);
      assert.equal(read.session.kind, "chat");
      assert.equal(read.session.self, false);
      assert.equal(read.total, 2);
      assert.equal(read.more, false);
      assert.deepEqual(read.messages.map((m) => m.role), ["user", "assistant"]);
      assert.ok(read.messages[1].text.includes(needle), "the reply text is readable");
      assert.ok(!read.messages[1].tools, "the reply had no tool calls");
    });

    await t.test("a subagent (worker role) can search, and pages read back", async () => {
      const sessionId = await createSession("b", shared);
      await runAndGet("b", sessionId, bManager.id, [
        { tool: "spawn_subagents", input: {
          subagents: [{
            agent: sharedWorker.name,
            title: "Find the notes",
            prompt: script([{ tool: "search_sessions", input: { query: needle } }, { reply: "ok" }]),
          }],
        } },
        { reply: "Started one subagent." },
      ], "Started one subagent.");

      const subagent = await waitFor("the subagent to finish", async () => {
        const current = await session("b", sessionId);
        const done = current.subagents.every((s) => s.status !== "queued" && s.status !== "running");
        return done && current.subagents.length ? current.subagents[0] : null;
      }, 120_000);
      assert.equal(subagent.status, "completed", subagent.error);

      const child = await waitFor("the subagent's search result", async () => {
        const current = await session("b", subagent.sessionId);
        const search = current.messages.flatMap((m) => m.tools ?? []).find((t) => t.name === "search_sessions");
        return search?.state === "output-available" ? search : null;
      });
      assert.ok(parse(child).sessions.some((s) => s.id === seeded), "the worker found the session");

      const pages = await runAndGet("b", sessionId, bManager.id, [
        { tool: "get_session", input: { session: subagent.sessionId, limit: 1 } },
        { tool: "get_session", input: { session: seeded, offset: 1 } },
        { tool: "get_session", input: { session: subagent.sessionId } },
        { reply: "Paged." },
      ], "Paged.");
      const first = parse(byName(pages, "get_session"));
      assert.equal(first.session.kind, "subagent");
      assert.equal(first.session.self, false);
      assert.equal(first.messages.length, 1, "limit is respected");
      assert.equal(first.more, true, "another page is signaled");
      const tail = parse(pages.filter((t) => t.name === "get_session")[1]);
      assert.equal(tail.session.id, seeded);
      assert.equal(tail.messages[0].role, "assistant", "offset skips the user message");
      assert.equal(tail.more, false);
      assert.ok(!tail.messages[0].toolTimes, "no tools, no times");

      const whole = parse(pages.filter((t) => t.name === "get_session")[2]);
      const reply = whole.messages.find((m) => m.role === "assistant");
      assert.deepEqual(reply.tools, ["search_sessions"]);
      assert.equal(typeof child.durationMs, "number", "the call is stored with its duration");
      assert.deepEqual(reply.toolTimes, [
        { name: "search_sessions", calls: 1, totalMs: child.durationMs, maxMs: child.durationMs },
      ]);
    });

    await t.test("other workspaces stay invisible in both tools", async () => {
      const sessionId = await createSession("c", outside);
      const calls = await runAndGet("c", sessionId, outsideManager.id, [
        { tool: "search_sessions", input: { query: "three nodes" } },
        { tool: "get_session", input: { session: seeded } },
        { reply: "Nothing here." },
      ], "Nothing here.");

      // The calling session always matches itself: the script (its prompt) is
      // one of its own messages. Isolation is that nothing else matches.
      const search = parse(byName(calls, "search_sessions"));
      assert.equal(search.total, 1, `only the calling session matches: ${search.output}`);
      assert.equal(search.sessions[0].self, true);
      assert.ok(!search.sessions.some((s) => s.id === seeded), "the shared session stays out");

      const read = byName(calls, "get_session");
      assert.equal(read.state, "output-error");
      assert.match(read.errorText, /No session with that id in this workspace/);
    });

    await t.test("a queryless search lists the workspace, and bad ids fail cleanly", async () => {
      const sessionId = await createSession("b", shared);
      const calls = await runAndGet("b", sessionId, bManager.id, [
        { tool: "search_sessions", input: {} },
        { tool: "get_session", input: { session: "not-a-session-id" } },
        { reply: "Listed." },
      ], "Listed.");

      const search = parse(byName(calls, "search_sessions"));
      assert.ok(search.sessions.some((s) => s.id === seeded), "every session is listed");
      assert.ok(search.sessions.some((s) => s.id === sessionId && s.self === true), "self is marked");
      assert.ok(search.total >= search.sessions.length);

      const bad = byName(calls, "get_session");
      assert.equal(bad.state, "output-error");
      assert.match(bad.errorText, /not a session id/);
    });
  } finally {
    if (workspaceIds.length) {
      await sql.begin(async (tx) => {
        await tx`delete from sessions where workspace_id in ${tx(workspaceIds)}`;
        await tx`delete from tasks where workspace_id in ${tx(workspaceIds)}`;
        await tx`delete from agents where workspace_id in ${tx(workspaceIds)}`;
        await tx`delete from workspaces where id in ${tx(workspaceIds)}`;
      }).catch(() => {});
    }
  }
});
