import { dataDir } from "./helpers/env.ts";
import { startTestServer } from "./helpers/server.mjs";
import { startFakeWorker } from "./helpers/worker.mjs";
import { sql } from "./helpers/sql.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";


// The files feature end to end: uploads, attachments on sent messages, the
// runner restoring files into ./attachments/, `send_file` back onto a reply,
// subagent file passing, and cleanup. Like the subagents suite it runs against
// the test server with a scripted-runtime worker of its own, and it needs the
// small upload limit so the size cap can be exercised cheaply:
//
//   npm run db:test -w app
//   APEX_FILES_MAX_MB=1 npm run dev:test -w app
//   APEX_BACKEND_URL=http://localhost:3001 APEX_WORKER_ID=test-worker \
//     APEX_ENABLE_SCRIPTED_RUNTIME=1 npm run dev -w worker
//   APEX_TEST_URL=http://localhost:3001 npm run test:files -w app
//
// Both storage drivers are covered: no bucket variables set (a local folder,
// APEX_FILES_DIR) and MinIO behind the S3 variables. Each test workspace is
// removed in finally; existing workspaces and their contents are never edited.
process.env.APEX_FILES_MAX_MB = "1";
const { baseUrl, workerToken } = await startTestServer();
startFakeWorker({ baseUrl, workerToken });
const maxBytes = 1024 * 1024;
const storageDir = join(dataDir, "files");

test("files: uploads, attachments, send_file, cleanup", { timeout: 300_000 }, async (t) => {
  const workspaceIds = [];
  let authCookie;
  let strangerCookie;
  let userId;
  let strangerId;
  let strangerWorkspaceId;

  async function api(path, { workspace, method = "GET", body, status = 200 } = {}) {
    const response = await fetch(new URL(workspace ? `/api/workspaces/${workspace}${path}` : `/api${path}`, baseUrl), {
      method,
      headers: {
        "Content-Type": "application/json",
        Cookie: authCookie,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const data = response.status === 204 ? undefined : await response.json();
    assert.equal(response.status, status, `${method} ${path}: ${JSON.stringify(data)}`);
    return { data, response };
  }

  async function signUpForTests() {
    const response = await fetch(new URL("/api/auth/register", baseUrl), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: `test-${randomUUID()}@example.com`,
        password: "test-password-123",
        name: "Integration test",
      }),
    });
    const text = await response.text();
    assert.equal(response.status, 201, text);
    const setCookie = response.headers.getSetCookie?.()[0] ?? response.headers.get("set-cookie");
    const cookie = setCookie.split(";")[0];
    const { user } = JSON.parse(text);
    return { cookie, userId: user.id };
  }

  async function createWorkspace(name) {
    const { data } = await api("/workspaces", { method: "POST", body: { name }, status: 201 });
    workspaceIds.push(data.workspace.id);
    return data.workspace;
  }

  async function createScriptedAgent(workspaceSlug, name, role) {
    const { data } = await api("/runtimes");
    const runtime = data.runtimes.find((item) => item.id === "scripted");
    assert.ok(runtime, "The scripted runtime must be enabled for these tests");
    const { data: created } = await api("/agents", {
      workspace: workspaceSlug,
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

  async function createSession(workspaceSlug) {
    const { data } = await api("/sessions", {
      workspace: workspaceSlug,
      method: "POST",
      body: { title: `Files test ${randomUUID()}` },
      status: 201,
    });
    return data.session.id;
  }

  async function session(workspaceSlug, sessionId) {
    return (await api(`/sessions/${sessionId}`, { workspace: workspaceSlug })).data.session;
  }

  async function waitFor(label, fn, timeout = 90_000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      const value = await fn();
      if (value) return value;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new Error(`Timed out waiting for ${label}`);
  }

  const scriptMessage = (steps) => JSON.stringify(steps);

  /** POST the raw body as an upload; asserts the 201 and returns the file. */
  async function upload(workspaceSlug, sessionId, content, { name = "file.txt", type, cookie } = {}) {
    const response = await fetch(
      new URL(
        `/api/workspaces/${workspaceSlug}/sessions/${encodeURIComponent(sessionId)}/files?name=${encodeURIComponent(name)}`,
        baseUrl
      ),
      {
        method: "POST",
        headers: {
          ...(type ? { "Content-Type": type } : {}),
          Cookie: cookie ?? authCookie,
        },
        body: content,
      }
    );
    const data = await response.json();
    assert.equal(response.status, 201, `upload ${name}: ${JSON.stringify(data)}`);
    return data.file;
  }

  /** GET a file's content as the signed-in user (or a stranger). */
  async function download(workspaceSlug, fileId, { download: dl, cookie = authCookie } = {}) {
    return fetch(
      new URL(`/api/workspaces/${workspaceSlug}/files/${encodeURIComponent(fileId)}${dl ? "?download=1" : ""}`, baseUrl),
      { headers: { ...(cookie ? { Cookie: cookie } : {}) } }
    );
  }

  async function sendRun(workspaceSlug, sessionId, message, options = {}) {
    return api(`/sessions/${sessionId}/runs`, {
      workspace: workspaceSlug,
      method: "POST",
      body: { agentId: options.agentId, message, ...options.body },
      status: 202,
    });
  }

  ({ cookie: authCookie, userId } = await signUpForTests());

  try {
    const workspace = await createWorkspace(`Files test ${randomUUID()}`);
    const workspaceId = workspace.id;
    const workspaceSlug = workspace.slug;
    const manager = await createScriptedAgent(workspaceSlug, "Scripted manager", "manager");
    const worker = await createScriptedAgent(workspaceSlug, "Scripted worker", "worker");

    // The stranger: a second user in their own workspace, who must never see
    // the first user's files.
    ({ cookie: strangerCookie, userId: strangerId } = await signUpForTests());
    {
      const response = await fetch(new URL("/api/workspaces", baseUrl), {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: strangerCookie },
        body: JSON.stringify({ name: `Stranger ${randomUUID()}` }),
      });
      assert.equal(response.status, 201);
      const { workspace } = await response.json();
      strangerWorkspaceId = workspace.id;
    }

    await t.test("the upload route round-trips content, types and names", async () => {
      const sessionId = await createSession(workspaceSlug);

      // Text: the type given is served back (with a charset), inline.
      const text = await upload(workspaceSlug, sessionId, "the handout", {
        name: "handout.txt",
        type: "text/plain",
      });
      assert.ok(text.id);
      assert.equal(text.name, "handout.txt");
      assert.equal(text.contentType, "text/plain");
      assert.equal(text.size, 11);

      const inline = await download(workspaceSlug, text.id);
      assert.equal(inline.status, 200);
      assert.match(inline.headers.get("content-type") ?? "", /^text\/plain\b/);
      assert.match(inline.headers.get("content-disposition") ?? "", /^inline/);
      assert.equal(await inline.text(), "the handout");

      // ?download=1 forces an attachment, whatever the type.
      const saved = await download(workspaceSlug, text.id, { download: true });
      assert.match(saved.headers.get("content-disposition") ?? "", /^attachment/);
      assert.equal(await saved.text(), "the handout");

      // A path in the name is never kept; the file id is what matters.
      const mangled = await upload(workspaceSlug, sessionId, "x", {
        name: "../secrets/evil name.txt",
        type: "text/plain",
      });
      assert.ok(!mangled.name.includes("/"));
      assert.match(mangled.name, /evil name\.txt$/);

      // The type is guessed from the name when the request has none.
      const guessed = await upload(workspaceSlug, sessionId, Buffer.from("%PDF-1.4 test"), {
        name: "report.pdf",
      });
      assert.equal(guessed.contentType, "application/pdf");
      const pdf = await download(workspaceSlug, guessed.id);
      assert.match(pdf.headers.get("content-disposition") ?? "", /^inline/);

      // Unknown types download instead of rendering.
      const archive = await upload(workspaceSlug, sessionId, Buffer.from([0, 1, 2, 3]), {
        name: "archive.bin",
        type: "application/octet-stream",
      });
      const bin = await download(workspaceSlug, archive.id);
      assert.match(bin.headers.get("content-disposition") ?? "", /^attachment/);
      assert.deepEqual(Buffer.from(await bin.arrayBuffer()), Buffer.from([0, 1, 2, 3]));

      // No such file, or not the caller's.
      assert.equal((await download(workspaceSlug, randomUUID())).status, 404);
      assert.equal((await download(workspaceSlug, text.id, { cookie: strangerCookie })).status, 403);
      // A stranger can't upload into the session either.
      const strangerUpload = await fetch(
        new URL(`/api/workspaces/${workspaceSlug}/sessions/${encodeURIComponent(sessionId)}/files?name=x.txt`, baseUrl),
        {
          method: "POST",
          headers: {
            "Content-Type": "text/plain",
            Cookie: strangerCookie,
          },
          body: "no",
        }
      );
      assert.equal(strangerUpload.status, 403);

      // Only POST is routed; other methods answer 405 before auth.
      const put = await fetch(new URL(`/api/workspaces/${workspaceSlug}/sessions/${sessionId}/files`, baseUrl), {
        method: "PUT",
        headers: { Cookie: authCookie },
      });
      assert.equal(put.status, 405);

      // Over the configured cap (the test server runs with APEX_FILES_MAX_MB=1).
      const oversize = await fetch(
        new URL(`/api/workspaces/${workspaceSlug}/sessions/${encodeURIComponent(sessionId)}/files?name=big.bin`, baseUrl),
        {
          method: "POST",
          headers: {
            "Content-Type": "application/octet-stream",
            Cookie: authCookie,
          },
          body: Buffer.alloc(maxBytes + 1024, 7),
        }
      );
      assert.equal(oversize.status, 413, await oversize.text());
    });

    await t.test("the composer limits are served with the chat options", async () => {
      const { data } = await api("/chat/options", { workspace: workspaceSlug });
      assert.equal(data.files.maxBytes, maxBytes);
      assert.equal(data.files.maxPerMessage, 10);
    });

    await t.test("attachments ride a sent message, once", async () => {
      const sessionId = await createSession(workspaceSlug);
      const ids = [];
      for (let i = 0; i < 11; i++) {
        ids.push((await upload(workspaceSlug, sessionId, `f${i}`, { name: `f${i}.txt`, type: "text/plain" })).id);
      }

      // More than ten on one message is refused.
      await api(`/sessions/${sessionId}/runs`, {
        workspace: workspaceSlug,
        method: "POST",
        body: { agentId: manager.id, message: "too many", attachments: ids },
        status: 400,
      });
      // A file id from nowhere else is refused.
      await api(`/sessions/${sessionId}/runs`, {
        workspace: workspaceSlug,
        method: "POST",
        body: { agentId: manager.id, message: "ghost", attachments: [randomUUID()] },
        status: 400,
      });

      // Send two of them; they land on the user message.
      await sendRun(workspaceSlug, sessionId, "Here you go.", {
        body: { attachments: [ids[0], ids[1]] },
      });
      const detail = await waitFor("the run to start", async () => {
        const current = await session(workspaceSlug, sessionId);
        return current.messages.some((m) => m.attachments?.length === 2) ? current : null;
      });
      // The scripted manager answers right away; wait for its reply before
      // sending again, or the run still in progress answers 409.
      await waitFor("the run to finish", async () => {
        const current = await session(workspaceSlug, sessionId);
        return current.messages.some((m) => m.role === "assistant") ? current : null;
      });
      const user = detail.messages.find((m) => m.role === "user" && m.attachments?.length);
      assert.deepEqual(
        user.attachments.map((file) => file.name).sort(),
        ["f0.txt", "f1.txt"]
      );

      // An attached file can't be attached again.
      await api(`/sessions/${sessionId}/runs`, {
        workspace: workspaceSlug,
        method: "POST",
        body: { agentId: manager.id, message: "again", attachments: [ids[0]] },
        status: 400,
      });
    });

    await t.test("a message can be files-only", async () => {
      const sessionId = await createSession(workspaceSlug);
      const brief = await upload(workspaceSlug, sessionId, "just the file", {
        name: "brief.txt",
        type: "text/plain",
      });
      await sendRun(workspaceSlug, sessionId, "", { body: { attachments: [brief.id] } });
      const detail = await waitFor("the files-only run to start", async () => {
        const current = await session(workspaceSlug, sessionId);
        return current.messages.some((m) => m.role === "user" && m.attachments?.length) ? current : null;
      });
      const user = detail.messages.find((m) => m.role === "user" && m.attachments?.length);
      assert.equal(user.versions[0], "");
      assert.equal(user.attachments[0].name, "brief.txt");
    });

    await t.test("the runner restores files, and send_file attaches to the reply", async () => {
      const sessionId = await createSession(workspaceSlug);
      const handout = await upload(workspaceSlug, sessionId, "the handout", {
        name: "handout.txt",
        type: "text/plain",
      });

      // One message carries the file and the script that sends it back. The
      // send_file only succeeds if the runner restored it into
      // ./attachments/ first.
      await sendRun(workspaceSlug, sessionId, scriptMessage([
        { tool: "send_file", input: { path: "attachments/handout.txt" } },
        { reply: "Sent the handout back." },
      ]), { body: { attachments: [handout.id] } });

      const assistant = await waitFor("the reply with the file", async () => {
        const current = await session(workspaceSlug, sessionId);
        return current.messages.find(
          (m) => m.role === "assistant" && m.versions[0] === "Sent the handout back."
        );
      });
      assert.equal(assistant.attachments?.length, 1, JSON.stringify(assistant.attachments));
      assert.equal(assistant.attachments[0].name, "handout.txt");
      assert.notEqual(assistant.attachments[0].id, handout.id, "send_file stores its own copy");
      const sent = await download(workspaceSlug, assistant.attachments[0].id);
      assert.equal(sent.status, 200);
      assert.equal(await sent.text(), "the handout");
    });

    await t.test("subagents get files and send theirs back with the report", async () => {
      const sessionId = await createSession(workspaceSlug);
      const handout = await upload(workspaceSlug, sessionId, "the handout", {
        name: "handout.txt",
        type: "text/plain",
      });

      await sendRun(workspaceSlug, sessionId, scriptMessage([
        {
          tool: "spawn_subagents",
          input: {
            subagents: [
              {
                agent: worker.name,
                title: "Hand the file back",
                prompt: scriptMessage([
                  { tool: "send_file", input: { path: "attachments/handout.txt" } },
                  { reply: "Child finished." },
                ]),
                files: ["attachments/handout.txt"],
              },
            ],
          },
        },
      ]), { body: { attachments: [handout.id] } });

      const report = await waitFor("the report with the subagent's file", async () => {
        const current = await session(workspaceSlug, sessionId);
        return current.messages.find(
          (m) => m.kind === "subagent-report" && m.attachments?.length
        );
      });
      assert.match(report.versions[0], /Files sent \(in \.\/attachments\/\): handout\.txt/);
      assert.equal(report.attachments[0].name, "handout.txt");
      const sent = await download(workspaceSlug, report.attachments[0].id);
      assert.equal(sent.status, 200);
      assert.equal(await sent.text(), "the handout");

      // The child's own session is read-only for uploads, by either route.
      const detail = await session(workspaceSlug, sessionId);
      const child = detail.subagents.find((sub) => sub.title === "Hand the file back");
      assert.ok(child?.sessionId, "the subagent must have its own session");
      const childUpload = await fetch(
        new URL(
          `/api/workspaces/${workspaceSlug}/sessions/${encodeURIComponent(child.sessionId)}/files?name=x.txt`,
          baseUrl
        ),
        {
          method: "POST",
          headers: {
            "Content-Type": "text/plain",
            Cookie: authCookie,
          },
          body: "no",
        }
      );
      assert.equal(childUpload.status, 409);
    });

    await t.test("an unknown file reference is refused with a tool error", async () => {
      const sessionId = await createSession(workspaceSlug);
      await sendRun(workspaceSlug, sessionId, scriptMessage([
        {
          tool: "spawn_subagents",
          input: {
            subagents: [
              {
                agent: worker.name,
                title: "No file",
                prompt: scriptMessage([{ reply: "Never runs." }]),
                files: ["ghost.txt"],
              },
            ],
          },
        },
        { reply: "Couldn't hand the file over." },
      ]));

      // The agent sees the refusal the way it sees any tool error: on the
      // tool call, while the run itself goes on.
      const assistant = await waitFor("the spawn refusal", async () => {
        const current = await session(workspaceSlug, sessionId);
        return current.messages.find(
          (m) => m.role === "assistant" && m.versions[0] === "Couldn't hand the file over."
        );
      });
      const spawn = assistant.tools.find((tool) => tool.name === "spawn_subagents");
      assert.ok(spawn, "the spawn call must be on the reply");
      assert.match(
        spawn.errorText ?? "",
        /"ghost\.txt" isn't one of this conversation's files/,
        JSON.stringify(spawn)
      );
    });

    await t.test("deleting a session removes its files", async () => {
      const sessionId = await createSession(workspaceSlug);
      const one = await upload(workspaceSlug, sessionId, "one", { name: "one.txt", type: "text/plain" });
      const two = await upload(workspaceSlug, sessionId, "two", { name: "two.txt", type: "text/plain" });
      await sendRun(workspaceSlug, sessionId, "keep", { body: { attachments: [one.id] } });

      await api(`/sessions/${sessionId}`, { workspace: workspaceSlug, method: "DELETE", status: 204 });

      assert.equal((await download(workspaceSlug, one.id)).status, 404);
      assert.equal((await download(workspaceSlug, two.id)).status, 404);
      if ((process.env.APEX_FILES_STORAGE ?? "local") === "local") {
        const dir = join(storageDir, workspaceId, sessionId);
        assert.ok(!exists(dir), `the session's storage folder must be gone: ${dir}`);
      }
    });
  } finally {
    if (workspaceIds.length) {
      await sql.begin(async (tx) => {
        await tx`delete from sessions where workspace_id in ${tx(workspaceIds)}`;
        await tx`delete from tasks where workspace_id in ${tx(workspaceIds)}`;
        await tx`delete from agents where workspace_id in ${tx(workspaceIds)}`;
        await tx`delete from workspaces where id in ${tx(workspaceIds)}`;
      });
    }
    if (strangerWorkspaceId) {
      await sql`delete from sessions where workspace_id = ${strangerWorkspaceId}`;
      await sql`delete from workspaces where id = ${strangerWorkspaceId}`;
    }
    if (userId) await sql`delete from users where id = ${userId}`;
    if (strangerId) await sql`delete from users where id = ${strangerId}`;
  }
});

function exists(path) {
  try {
    readdirSync(path);
    return true;
  } catch {
    return false;
  }
}
