// The server with its own worker and MCP endpoint, as it starts by itself: a
// chat over HTTP runs in a real runner process, and an MCP client signs in
// with OAuth or an API key and uses the same server.
import "./helpers/env.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import { startTestServer } from "./helpers/server.mjs";

// The checkout's runner, so the built-in worker starts.
delete process.env.APEX_RUNNER_ENTRY;
const server = await startTestServer();
const { baseUrl } = server;

let cookie = "";
async function api(path, { method = "GET", body, status = 200 } = {}) {
  const response = await fetch(`${baseUrl}/api${path}`, {
    method,
    headers: { "Content-Type": "application/json", Cookie: cookie },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  assert.equal(response.status, status, `${method} ${path}: ${text.slice(0, 500)}`);
  if (path === "/auth/register") cookie = response.headers.getSetCookie()[0].split(";")[0];
  return text ? JSON.parse(text) : undefined;
}

async function waitFor(label, fn, timeout = 60_000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

const textOf = (result) => result.content.map((part) => part.text ?? "").join("\n");

test("the built-in worker and the MCP endpoint", { timeout: 180_000 }, async (t) => {
  await api("/auth/register", {
    method: "POST",
    body: { email: `built-in-${randomUUID()}@example.com`, password: "test-password-123", name: "Ada" },
    status: 201,
  });
  const { workspace } = await api("/workspaces", { method: "POST", body: { name: "Built in" }, status: 201 });
  const base = `/workspaces/${workspace.slug}`;
  await api(`${base}/agents`, {
    method: "POST",
    body: {
      name: "Scripted",
      role: "manager",
      instructions: "Scripted test agent.",
      runtimes: [{ runtime: "scripted", model: "scripted" }],
    },
    status: 201,
  });
  const newSession = async (title) =>
    (await api("/sessions", { method: "POST", body: { workspace: workspace.slug, title }, status: 201 })).session.id;
  const send = (id, steps) =>
    api(`/sessions/${id}/runs`, { method: "POST", body: { message: JSON.stringify(steps) }, status: 202 });
  const lastText = async (id) => JSON.stringify((await api(`/sessions/${id}`)).session);

  await t.test("a message runs in a runner process and its reply arrives", async () => {
    const id = await newSession("Built-in worker");
    await send(id, [{ reply: "Hello from the runner." }]);
    await waitFor("the reply", async () => (await lastText(id)).includes("Hello from the runner.\""));
  });

  await t.test("an MCP client with an API key lists workspaces and chats", async () => {
    const { token } = await api("/api-keys", { method: "POST", body: { name: "Test" }, status: 201 });
    const client = new Client({ name: "test", version: "1" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${token}` } },
      })
    );
    const listed = await client.callTool({ name: "list_workspaces", arguments: {} });
    assert.match(textOf(listed), new RegExp(workspace.slug));
    const chat = await client.callTool({
      name: "chat",
      arguments: { message: JSON.stringify([{ reply: "Over MCP." }]), timeout_seconds: 60 },
    });
    assert.ok(!chat.isError, textOf(chat));
    assert.match(textOf(chat), /Over MCP\./);
    await client.close();
  });

  await t.test("an MCP client without a key is led through the OAuth sign-in", async () => {
    let clientInfo, tokens, verifier, code;
    const provider = {
      redirectUrl: "http://localhost:45454/callback",
      clientMetadata: { client_name: "SDK client", redirect_uris: ["http://localhost:45454/callback"] },
      clientInformation: () => clientInfo,
      saveClientInformation: (info) => void (clientInfo = info),
      tokens: () => tokens,
      saveTokens: (value) => void (tokens = value),
      codeVerifier: () => verifier,
      saveCodeVerifier: (value) => void (verifier = value),
      // The user's browser: the web app's page sends the answer.
      redirectToAuthorization: async (url) => {
        const { redirectTo } = await api("/oauth/authorize", {
          method: "POST",
          body: { ...Object.fromEntries(url.searchParams), decision: "allow" },
        });
        code = new URL(redirectTo).searchParams.get("code");
      },
    };
    const url = new URL(`${baseUrl}/mcp`);
    const first = new StreamableHTTPClientTransport(url, { authProvider: provider });
    await assert.rejects(new Client({ name: "sdk", version: "1" }).connect(first), /Unauthorized/);
    assert.ok(code, "the client was sent to the sign-in");
    await first.finishAuth(code);
    const client = new Client({ name: "sdk", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(url, { authProvider: provider }));
    assert.match(textOf(await client.callTool({ name: "whoami", arguments: {} })), /Ada/);
    await client.close();
  });

  await t.test("stopping the server ends a run in progress", async () => {
    const id = await newSession("Cut off");
    await send(id, [{ reply: "Working." }, { sleep: 60_000 }]);
    await waitFor("the run", async () => (await lastText(id)).includes("Working.\""));
    const started = Date.now();
    await server.stop();
    assert.ok(Date.now() - started < 12_000, `took ${Date.now() - started} ms`);
    const { sql } = await import("./helpers/sql.mjs");
    const [run] = await sql`select status, error from runs where session_id = ${id}`;
    assert.equal(run.status, "failed");
  });
});
