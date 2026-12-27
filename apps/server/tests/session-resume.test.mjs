import { dataDir } from "./helpers/env.ts";
import { startTestServer } from "./helpers/server.mjs";
import { startFakeWorker } from "./helpers/worker.mjs";
import { sql } from "./helpers/sql.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";


// Runs continue the runtime transcript an earlier run of the session saved
// (docs/session-resume.md): the next turn, a regenerate, and a retry of a
// failed reply. Run against the test server with a worker of its own and the
// scripted runtime, whose transcript is the list of prompts it was given.
// Use the local provider (no shared workdir or keep-sandboxes) and share
// APEX_LOCAL_SANDBOX_ROOT and APEX_FILES_DIR with this test if overridden:
//
//   npm run dev:test -w app
//   APEX_BACKEND_URL=http://localhost:3001 APEX_WORKER_ID=test-worker \
//   APEX_ENABLE_SCRIPTED_RUNTIME=1 npm run dev -w worker
//   APEX_TEST_URL=http://localhost:3001 npm run test:session-resume -w app
const { baseUrl, workerToken } = await startTestServer();
startFakeWorker({ baseUrl, workerToken });

test("runs continue the session's saved transcript", { timeout: 300_000 }, async (t) => {
  let authCookie;
  let workspaceId;

  async function api(path, { workspace, method = "GET", body, status = 200 } = {}) {
    const response = await fetch(new URL(workspace ? `/api/workspaces/${workspace}${path}` : `/api${path}`, baseUrl), {
      method,
      headers: { "Content-Type": "application/json", Cookie: authCookie },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const data = response.status === 204 ? undefined : await response.json();
    assert.equal(response.status, status, `${method} ${path}: ${JSON.stringify(data)}`);
    return data;
  }

  async function waitFor(label, fn, timeout = 60_000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      const value = await fn();
      if (value) return value;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    throw new Error(`Timed out waiting for ${label}`);
  }

  const users = [];
  async function signInNewUser() {
    const register = await fetch(new URL("/api/auth/register", baseUrl), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: `test-${randomUUID()}@example.com`, password: "test-password-123", name: "Resume test" }),
    });
    assert.equal(register.status, 201, await register.clone().text());
    authCookie = (register.headers.getSetCookie?.()[0] ?? register.headers.get("set-cookie")).split(";")[0];
    const { user } = await register.json();
    users.push(user.id);
    return user.id;
  }

  async function assertDeletesTranscripts(ids, remove) {
    const keys = () => sql`select session_id, storage_key from run_transcripts where session_id in ${sql(ids)}`;
    const before = await keys();
    assert.deepEqual(new Set(before.map((row) => row.session_id)), new Set(ids));
    const objects = before.map((row) => join(dataDir, "files", row.storage_key));
    for (const file of objects) assert.ok(existsSync(file), file);
    await remove();
    assert.equal((await keys()).length, 0);
    for (const file of objects) assert.ok(!existsSync(file), file);
  }

  try {
    const owner = await signInNewUser();
    const { workspace } = await api("/workspaces", { method: "POST", body: { name: `Resume test ${randomUUID()}` }, status: 201 });
    workspaceId = workspace.id;
    const slug = workspace.slug;
    const { runtimes } = await api("/runtimes");
    const scripted = runtimes.find((item) => item.id === "scripted");
    assert.ok(scripted, "The scripted runtime must be enabled for these tests");
    async function createAgent(role) {
      const { agent } = await api("/agents", {
        workspace: slug,
        method: "POST",
        body: {
          name: "Scripted " + role,
          role,
          instructions: "Scripted test agent.",
          runtimes: [{ runtime: scripted.id, model: scripted.models[0].id }],
        },
        status: 201,
      });
      return agent;
    }
    const agent = await createAgent("manager");
    const { session: created } = await api("/sessions", { workspace: slug, method: "POST", body: { title: "Resume test" }, status: 201 });
    const sessionId = created.id;

    /** Send (or regenerate) and wait for the run to end; the last assistant message after it. */
    async function turn(body) {
      const { run } = await api(`/sessions/${sessionId}/runs`, { workspace: slug, method: "POST", body: { agentId: agent.id, ...body }, status: 202 });
      await waitFor(`run ${run.id}`, async () => {
        const [row] = await sql`select status from runs where id = ${run.id}`;
        return row && !["queued", "running"].includes(row.status);
      });
      const { session } = await api(`/sessions/${sessionId}`, { workspace: slug });
      const reply = session.messages.findLast((m) => m.role === "assistant");
      const resume = /RESUME (.*)$/m.exec(reply.versions[0] ?? "")?.[1];
      return { run, session, reply, resume: resume ? JSON.parse(resume) : undefined };
    }

    const first = JSON.stringify([{ sleep: 1500 }, { resume: true }]);
    const second = JSON.stringify([{ resume: true }, { reply: " second" }]);
    const third = JSON.stringify([{ resume: true }, { reply: " partial" }, { errorUnlessRetry: "boom" }]);

    await t.test("the first run starts a new session", async () => {
      const { resume } = await turn({ message: first });
      assert.equal(resume, null);
    });

    let secondRunId;
    await t.test("after disk loss the next run continues it, with only its prompt new", async () => {
      const { run, resume } = await turn({ message: second });
      secondRunId = run.id;
      assert.deepEqual(resume, { covered: 2, retry: null, prompts: [first] });
    });

    await t.test("regenerating a finished reply starts from the turn before it", async () => {
      const { resume } = await turn({ regenerate: true });
      assert.deepEqual(resume, { covered: 2, retry: null, prompts: [first] });
      // The replaced reply's transcript is dropped; the one it continued stays.
      const rows = await sql`select run_id from run_transcripts where session_id = ${sessionId}`;
      assert.equal(rows.length, 2);
      assert.ok(!rows.some((row) => row.run_id === secondRunId));
    });

    await t.test("retrying a failed reply continues the failed attempt", async () => {
      const failed = await turn({ message: third });
      assert.equal(failed.session.messages.at(-1).role, "assistant");
      const [run] = await sql`select status, error from runs where id = ${failed.run.id}`;
      assert.equal(run.status, "failed");
      assert.equal(run.error, "boom");

      const retried = await turn({ regenerate: true });
      assert.deepEqual(retried.resume, {
        covered: 5,
        retry: { error: "boom" },
        prompts: [first, second, third],
      });
      assert.match(retried.reply.versions[0], /partial$/);
    });

    await t.test("deleting the session removes its own and the child's transcript objects", async () => {
      const worker = await createAgent("worker");
      const child = { agent: worker.name, title: "Child", prompt: JSON.stringify([{ reply: "ok" }]) };
      await turn({ message: JSON.stringify([
        { tool: "spawn_subagents", input: { subagents: [child] } },
        { reply: "Started." },
      ]) });
      await waitFor("the wake to finish", async () => {
        const [wake] = await sql`select status from runs where session_id = ${sessionId} and trigger = 'wake'`;
        return wake?.status === "completed";
      });
      const [{ id: childId }] = await sql`select id from sessions where parent_session_id = ${sessionId}`;
      await assertDeletesTranscripts([sessionId, childId], () =>
        api(`/sessions/${sessionId}`, { workspace: slug, method: "DELETE", status: 204 })
      );
    });

    for (const target of ["task", "sole workspace owner"]) {
      await t.test(`deleting the ${target} deletes the task conversation's transcript`, async () => {
        const { task } = await api("/tasks", {
          workspace: slug, method: "POST", status: 201,
          // The owner assigns themselves, which starts their manager
          // (docs/user-ownership.md §4).
          body: {
            title: "Transient",
            description: JSON.stringify([{ reply: "Done." }]),
            assigneeId: owner,
            startSession: true,
          },
        });
        const id = await waitFor("the task manager to finish", async () => {
          const { session } = await api(`/tasks/${task.id}`, { workspace: slug });
          return session?.state === "completed" && session.id;
        });
        if (target === "task") {
          await assertDeletesTranscripts([id], () =>
            api(`/tasks/${task.id}`, { workspace: slug, method: "DELETE", status: 204 })
          );
        } else {
          const admin = await signInNewUser();
          await sql`update users set server_admin = true where id = ${admin}`;
          await assertDeletesTranscripts([id], () => api(`/users/${owner}`, { method: "DELETE" }));
          assert.equal((await sql`select id from workspaces where id = ${workspaceId}`).length, 0);
        }
      });
    }
  } finally {
    if (workspaceId) await sql`delete from workspaces where id = ${workspaceId}`.catch(() => {});
    if (users.length) await sql`delete from users where id in ${sql(users)}`;
  }
});
