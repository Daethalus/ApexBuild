// People, workspaces, runs and workers over HTTP, for the tests of what workers
// are told. The test itself is each worker's process.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

import { sql } from "./sql.mjs";

export const ready = (revision = 1_000) => ({ revision, state: "ready" });

export function worldOf(baseUrl) {
  async function call(path, { method = "GET", body, headers = {}, status } = {}) {
    const response = await fetch(`${baseUrl}/api${path}`, {
      method,
      headers: { "Content-Type": "application/json", ...headers },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    if (status) assert.equal(response.status, status, `${method} ${path}: ${text}`);
    return { status: response.status, data: text ? JSON.parse(text) : undefined, response };
  }

  async function signUp({ admin = false, name = "Ada" } = {}) {
    const { data, response } = await call("/auth/register", {
      method: "POST",
      body: { email: `${randomUUID()}@example.com`, password: "test-password-123", name },
      status: 201,
    });
    if (admin) await sql`update users set server_admin = true where id = ${data.user.id}`;
    return { id: data.user.id, headers: { Cookie: response.headers.getSetCookie()[0].split(";")[0] } };
  }

  async function makeWorkspace(user) {
    const { data } = await call("/workspaces", { method: "POST", body: { name: "W" }, headers: user.headers, status: 201 });
    const { id, slug } = data.workspace;
    await call(`/workspaces/${slug}/agents`, {
      method: "POST",
      headers: user.headers,
      body: { name: "M", role: "manager", instructions: "x", runtimes: [{ runtime: "scripted", model: "scripted" }] },
      status: 201,
    });
    const [{ organization_id: organizationId }] = await sql`select organization_id from workspaces where id = ${id}`;
    return { id, slug, base: `/workspaces/${slug}`, organizationId, user };
  }

  async function send(workspace, sessionId) {
    const { data } = await call(`/sessions/${sessionId}/runs`, {
      method: "POST",
      body: { message: "Hello." },
      headers: workspace.user.headers,
      status: 202,
    });
    return { runId: data.run?.id, sessionId };
  }

  async function queueRun(workspace) {
    const { data } = await call("/sessions", {
      method: "POST",
      body: { workspace: workspace.slug, title: "S" },
      headers: workspace.user.headers,
      status: 201,
    });
    return send(workspace, data.session.id);
  }

  /** Waits until the run's session says `pattern` about why it waits. */
  async function notice(workspace, run, pattern) {
    for (let i = 0; ; i++) {
      const { data } = await call(`/sessions/${run.sessionId}`, { headers: workspace.user.headers });
      const waiting = data.session.activeRun?.waiting ?? "";
      if (pattern.test(waiting)) return waiting;
      assert.ok(i < 60, `${pattern} but the session says: ${waiting}`);
      await sleep(100);
    }
  }

  /** An external worker, added by `admin`. */
  async function addWorker(admin, { organizationId = null } = {}) {
    const name = `w-${randomUUID()}`;
    const { data } = await call("/workers", {
      method: "POST",
      body: { name, organizationId },
      headers: admin.headers,
      status: 201,
    });
    const process = (instanceId = randomUUID()) => {
      const post = (path, body = {}) =>
        call(`/worker${path}`, {
          method: "POST",
          body: { instanceId, ...body },
          headers: { Authorization: `Bearer ${data.token}` },
        });
      return {
        post,
        claim: async (slots = 5) =>
          (await post("/claim", { slots, provider: "test", isolation: "container" })).data.runs,
        /** A heartbeat with the optional fields in `more`; gives its answer. */
        beat: async (more = {}, sandboxes = []) => {
          const { status, data } = await post("/heartbeat", {
            slots: 4,
            provider: "test",
            isolation: "container",
            sandboxes,
            ...more,
          });
          assert.equal(status, 200, JSON.stringify(data));
          return data;
        },
      };
    };
    return { name, ...process(), process };
  }

  const settings = (user, worker, patch, status = 200) =>
    call(`/workers/${worker}/settings`, { method: "PATCH", body: patch, headers: user.headers, status });

  return { call, signUp, makeWorkspace, queueRun, send, notice, addWorker, settings };
}

/** Ends a run as its runner would. */
export async function finishRun(baseUrl, run, event = {}) {
  const response = await fetch(`${baseUrl}/api/runner/runs/${run.runId}/events`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${run.token}` },
    body: JSON.stringify({ events: [{ seq: 1, type: "run-finished", status: "completed", ...event }] }),
  });
  assert.equal(response.status, 200, await response.text());
}
