// Deleting a workspace (docs/architecture.md §5.7): who may, that nothing of it
// stays, and that nothing else goes. Over HTTP, with this test as the worker.
import { dataDir } from "./helpers/env.ts";
import { setBuiltInWorker, startTestServer } from "./helpers/server.mjs";
import { sql } from "./helpers/sql.mjs";
import { ready, worldOf } from "./helpers/world.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

const { baseUrl } = await startTestServer();
await setBuiltInWorker({ enabled: false });
const { call, signUp, makeWorkspace, queueRun, addWorker } = worldOf(baseUrl);
const root = await signUp({ admin: true });

const stored = (key) => path.join(dataDir, "files", key);

/** A transcript a run of the session saved. */
async function saveTranscript(sessionId, workspaceId) {
  const runId = `run-${randomUUID()}`;
  const key = `${workspaceId}/${sessionId}/transcript-${runId}`;
  await sql`insert into runs (id, session_id, status, assignment, token_hash, lease_expires_at)
    values (${runId}, ${sessionId}, 'completed', ${sql.json({ history: [] })}, 'x', ${new Date()})`;
  await sql`insert into run_transcripts (run_id, session_id, workspace_id, runtime, storage_key, size)
    values (${runId}, ${sessionId}, ${workspaceId}, 'scripted', ${key}, 1)`;
  mkdirSync(path.dirname(stored(key)), { recursive: true });
  writeFileSync(stored(key), "x");
  return key;
}

/** What people make in a workspace, besides the agent it has: something in as many tables as possible. */
async function fill(workspace, member) {
  const { headers } = member;
  const post = async (path, body, status = 201) => (await call(path, { method: "POST", body, headers, status })).data;
  const { session } = await post("/sessions", { workspace: workspace.slug, title: "Chat" });
  const upload = await fetch(`${baseUrl}/api/sessions/${session.id}/files?name=note.txt`, {
    method: "POST",
    headers: { ...headers, "Content-Type": "text/plain" },
    body: "hello",
  });
  assert.equal(upload.status, 201);
  const { file } = await upload.json();
  const { task } = await post(`${workspace.base}/tasks`, { title: "Task" });

  const [repository, workflow, connector, taskSession] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  await sql`insert into sessions (id, workspace_id, user_id, title, kind, task_id)
    values (${taskSession}, ${workspace.id}, ${member.id}, 'Task', 'task', ${task.id})`;
  await sql`insert into sessions (workspace_id, user_id, title, kind, parent_session_id)
    values (${workspace.id}, ${member.id}, 'Sub', 'subagent', ${session.id})`;
  await sql`insert into repositories (id, workspace_id, name, url, default_branch)
    values (${repository}, ${workspace.id}, 'app', 'https://git.example.com/acme/app', 'main')`;
  // The one reference in the workspace that nothing may delete by itself.
  await sql`insert into workspace_images (workspace_id, kind, repository_id, dockerfile, context, image_id)
    values (${workspace.id}, 'dockerfile', ${repository}, 'Dockerfile', '.', ${`img_${randomUUID().slice(0, 20)}`})`;
  await sql`insert into workflows (id, workspace_id, name, graph) values (${workflow}, ${workspace.id}, 'Nightly', '{}')`;
  await sql`insert into connectors (id, workspace_id, name, slug, url, auth)
    values (${connector}, ${workspace.id}, 'Docs', 'docs', 'https://mcp.example.com', '{"type":"none"}')`;
  await sql`insert into connector_sessions (connector_id, session_id, mcp_session_id)
    values (${connector}, ${session.id}, 'x')`;
  await sql`insert into inbox_items (workspace_id, user_id, session_id, kind, sender, title, body)
    values (${workspace.id}, ${member.id}, ${session.id}, 'done', 'M', 'Hi', 'x')`;
  await sql`insert into run_issues (run_id, session_id, workspace_id, source, kind, message)
    values ('gone', ${session.id}, ${workspace.id}, 'worker', 'sandbox_exited', 'x')`;
  const transcript = await saveTranscript(session.id, workspace.id);
  const [{ storage_key: uploaded }] = await sql`select storage_key from files where id = ${file.id}`;
  return { sessionId: session.id, taskId: task.id, fileId: file.id, keys: [uploaded, transcript] };
}

/** How many rows each table with a `workspace_id` has for the workspace. */
async function rowsOf(workspaceId) {
  const { db } = await import("../src/server/db/index.ts");
  const connection = db().$reader;
  const tables = connection.all(
    "select m.name from sqlite_master m join pragma_table_info(m.name) c where m.type = 'table' and c.name = 'workspace_id'"
  );
  return Object.fromEntries(
    tables.map(({ name }) => [
      name,
      connection.all(`select count(*) as n from "${name}" where workspace_id = ?`, [workspaceId])[0].n,
    ])
  );
}

const workspacesOf = async ({ headers }) =>
  (await call("/workspaces", { headers, status: 200 })).data.workspaces.map(({ id }) => id);
const remove = (workspace, { headers }, status) => call(workspace.base, { method: "DELETE", headers, status });

/** The rest of an event stream, once the server ends it. */
async function restOf(response) {
  assert.equal(response.status, 200);
  return response.text();
}

test("an admin deletes a workspace with everything in it, and nothing else", { timeout: 60_000 }, async () => {
  const [admin, member, stranger] = [await signUp({ name: "Admin" }), await signUp({ name: "Member" }), await signUp()];
  const [workspace, other] = [await makeWorkspace(admin), await makeWorkspace(admin)];
  await call(`/organizations/${workspace.organizationId}/members`, {
    method: "POST",
    body: { userId: member.id },
    headers: admin.headers,
    status: 201,
  });
  const [made, kept] = [await fill(workspace, member), await fill(other, member)];
  const before = await rowsOf(other.id);
  for (const table of ["sessions", "tasks", "agents", "files", "repositories", "workspace_images", "run_transcripts"]) {
    assert.ok(before[table] > 0, `${table} has something to lose`);
  }

  // The director's sessions are their user's; this workspace is only the anchor of these.
  const directors = [];
  for (const user of [admin, member]) {
    const { data } = await call("/sessions", { method: "POST", body: { kind: "director" }, headers: user.headers, status: 201 });
    await sql`update sessions set workspace_id = ${workspace.id} where id = ${data.session.id}`;
    directors.push({ user, id: data.session.id, key: await saveTranscript(data.session.id, workspace.id) });
  }

  // Only its admins may: a member is told so, to a stranger it doesn't exist.
  await remove(workspace, stranger, 404);
  await remove(workspace, member, 403);
  await call(workspace.base, { method: "DELETE", status: 401 });
  assert.deepEqual(await workspacesOf(member), [workspace.id, other.id]);

  // A run that works, and the member looks at their session.
  const worker = await addWorker(root);
  await worker.beat({ status: ready() });
  await sql`update workspace_images set image_id = null where workspace_id = ${workspace.id}`;
  const queued = await queueRun(workspace);
  const [run] = await worker.claim();
  assert.equal(run.runId, queued.runId);
  const sandbox = { runId: run.runId, attempt: run.attempt, sandboxId: "box", state: "running" };
  assert.deepEqual((await worker.beat({ status: ready() }, [sandbox])).destroy, []);
  const events = await fetch(`${baseUrl}/api/sessions/${made.sessionId}/events`, { headers: member.headers });
  const commands = await fetch(`${baseUrl}/api/runner/runs/${run.runId}/commands`, {
    headers: { Authorization: `Bearer ${run.token}` },
  });

  await remove(workspace, admin, 204);

  assert.match(await restOf(events), /event: gone/);
  assert.match(await restOf(commands), /"cancel"/);
  assert.deepEqual((await worker.beat({ status: ready() }, [sandbox])).destroy, [{ runId: run.runId, attempt: run.attempt }]);

  const left = Object.entries(await rowsOf(workspace.id)).filter(([, count]) => count);
  assert.deepEqual(left, [], "no table has a row of it");
  for (const key of made.keys) assert.equal(existsSync(stored(key)), false, key);
  await call(`/sessions/${made.sessionId}`, { headers: member.headers, status: 404 });
  await call(`/tasks/${made.taskId}`, { headers: member.headers, status: 404 });
  await call(`/files/${made.fileId}`, { headers: member.headers, status: 404 });
  assert.deepEqual(await workspacesOf(admin), [other.id]);
  assert.deepEqual(await workspacesOf(member), [other.id]);
  await remove(workspace, admin, 404);

  // What isn't its own stays: another workspace, and the director's sessions with what they continue from.
  assert.deepEqual(await rowsOf(other.id), before);
  for (const key of kept.keys) assert.equal(existsSync(stored(key)), true, key);
  for (const { user, id, key } of directors) {
    await call(`/sessions/${id}`, { headers: user.headers, status: 200 });
    const [transcript] = await sql`select workspace_id, storage_key from run_transcripts where session_id = ${id}`;
    assert.deepEqual({ ...transcript }, { workspace_id: null, storage_key: key });
    assert.equal(existsSync(stored(key)), true, key);
  }
  const { db } = await import("../src/server/db/index.ts");
  assert.deepEqual(db().$reader.all("pragma foreign_key_check"), []);
});

test("the last workspace can go too, and its address is free again", async () => {
  const admin = await signUp();
  const workspace = await makeWorkspace(admin);
  // The id names it as well as the slug.
  await call(`/workspaces/${workspace.id}`, { method: "DELETE", headers: admin.headers, status: 204 });
  assert.deepEqual(await workspacesOf(admin), []);
  const next = await makeWorkspace(admin);
  assert.equal(next.slug, workspace.slug);
  assert.notEqual(next.id, workspace.id);
});
