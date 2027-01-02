// End-to-end tests for the MCP tools: a real MCP client talks to the server
// over the SDK's in-memory transport, and the server talks to a fake Apex API.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { ApexClient } from "../src/client.ts";
import { createApexServer } from "../src/server.ts";
import { type FakeApex, startFakeApex, TEST_KEY } from "./fake-apex.ts";

let fake: FakeApex;

before(async () => {
  fake = await startFakeApex();
});

after(async () => {
  await fake.close();
});

async function connect() {
  const server = createApexServer(new ApexClient(fake.url, TEST_KEY));
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "apex-mcp-test", version: "0.0.1" });
  await client.connect(clientTransport);
  return { client, server };
}

const text = (result: CallToolResult): string => {
  const block = result.content.find((item) => item.type === "text");
  assert.ok(block && block.type === "text", "expected a text result");
  return block.text;
};

test("lists the tool set and identifies the key's user", async () => {
  const { client, server } = await connect();
  const tools = await client.listTools();
  const names = tools.tools.map((tool) => tool.name);
  for (const expected of [
    "whoami",
    "list_workspaces",
    "chat",
    "create_session",
    "send_message",
    "wait_for_run",
    "list_sessions",
    "get_session",
    "get_session_progress",
    "list_tasks",
    "create_task",
    "update_task",
    "comment_on_task",
    "list_task_labels",
    "create_task_label",
    "list_agents",
    "get_agent",
    "create_agent",
    "update_agent",
    "delete_agent",
    "get_usage_limits",
    "get_director",
    "update_director",
    "list_workflows",
    "get_workflow",
    "create_workflow",
    "update_workflow",
    "delete_workflow",
    "rotate_workflow_webhook",
    "revoke_workflow_webhook",
    "run_workflow",
    "get_workflow_run",
    "list_inbox",
    "mark_inbox_read",
    "list_repositories",
    "add_repository",
    "update_repository",
    "delete_repository",
    "list_environment_variables",
    "set_environment_variable",
    "delete_environment_variable",
    "attach_file",
    "list_registration_invites",
    "create_registration_invite",
    "revoke_registration_invite",
    "list_server_users",
    "set_server_admin",
    "delete_server_user",
    "get_github_app",
    "delete_github_app",
    "search_knowledge",
    "get_knowledge_article",
    "create_knowledge_article",
    "update_knowledge_article",
    "delete_knowledge_article",
  ]) {
    assert.ok(names.includes(expected), `missing tool ${expected}`);
  }

  const me = (await client.callTool({ name: "whoami", arguments: {} })) as CallToolResult;
  assert.equal(me.isError, undefined);
  assert.match(text(me), /ada@example\.com/);

  await server.close();
});

test("chat creates a session, sends the message with the API key, and waits for the reply", async () => {
  const { client, server } = await connect();

  const workspaces = (await client.callTool({
    name: "list_workspaces",
    arguments: {},
  })) as CallToolResult;
  assert.match(text(workspaces), /acme/);
  assert.match(text(workspaces), /organization "Acme Inc"/);

  const result = (await client.callTool({
    name: "chat",
    arguments: { message: "Ship the release", timeout_seconds: 5 },
  })) as CallToolResult;
  assert.equal(result.isError, undefined, text(result));
  const output = text(result);
  assert.match(output, /Echo: Ship the release/);
  assert.match(output, /completed/);

  // The session was created in the only workspace, and the run used the
  // bearer key — every call did.
  const created = fake.requests.find(
    (request) => request.method === "POST" && request.path === "/api/sessions"
  );
  assert.ok(created, "the session was created in the default workspace");
  const run = fake.requests.find((request) => request.path.endsWith("/runs"));
  assert.deepEqual(run?.body, { message: "Ship the release" });
  assert.ok(fake.requests.every((request) => request.authorization === `Bearer ${TEST_KEY}`));

  await server.close();
});

test("list_sessions and get_session show real last activity and current activity", async () => {
  const { client, server } = await connect();
  const id = fake.addSession({
    title: "Add manual graph editor",
    activeRun: { id: "run-live", status: "running", trigger: "user" },
    updatedAt: "2026-12-19T20:05:00.000Z",
    lastActivityAt: "2026-12-19T20:31:00.000Z",
    activity: "Running bash",
  });

  const listed = (await client.callTool({ name: "list_sessions", arguments: {} })) as CallToolResult;
  assert.equal(listed.isError, undefined, text(listed));
  const listedText = text(listed);
  assert.match(listedText, /Add manual graph editor/);
  assert.match(listedText, /updated 2026-12-19 20:05 UTC/);
  assert.match(listedText, /last activity 2026-12-19 20:31 UTC/);
  assert.match(listedText, /activity: Running bash/);

  const read = (await client.callTool({ name: "get_session", arguments: { session_id: id } })) as CallToolResult;
  assert.equal(read.isError, undefined, text(read));
  assert.match(text(read), /last activity 2026-12-19 20:31 UTC/);
  assert.match(text(read), /Activity: Running bash/);
  await server.close();
});

test("get_session shows how long tool calls ran, and the total per tool", async () => {
  const { client, server } = await connect();
  const call = (id: string, name: string, durationMs?: number) => ({
    id,
    name,
    state: "output-available",
    input: { of: id },
    output: "ok",
    ...(durationMs !== undefined && { durationMs }),
  });
  const id = fake.addSession({
    title: "Slow tools",
    messages: [
      { id: "m1", role: "assistant", versions: ["First"], tools: [call("t1", "Bash", 2_400), call("t2", "Read", 35)] },
      { id: "m2", role: "assistant", versions: ["Second"], tools: [call("t3", "Bash", 185_000), call("t4", "Edit")] },
    ],
  });
  const read = async (args: object) =>
    text((await client.callTool({ name: "get_session", arguments: { session_id: id, ...args } })) as CallToolResult);

  const output = await read({ include_tool_calls: true });
  assert.match(output, /Tool time \(calls can run side by side\): Bash 3m 07s in 2 calls \(longest 3m 05s\), Read 35ms in 1 call\n/);
  assert.match(output, /\[tool Bash · 2\.4s\] \{"of":"t1"\} → ok/);
  assert.match(output, /\[tool Edit\] \{"of":"t4"\} → ok/, "an untimed call shows no time");
  assert.doesNotMatch(await read({}), /Tool time/);
  await server.close();
});

test("get_session_progress returns a compact progress view and polls with since", async () => {
  const { client, server } = await connect();
  const id = fake.addSession({ title: "Add manual graph editor" });
  fake.setSessionProgress(id, {
    session: {
      id,
      title: "Add manual graph editor",
      createdAt: "2026-12-19T20:00:00.000Z",
      updatedAt: "2026-12-19T20:05:00.000Z",
      lastActivityAt: "2026-12-19T20:31:00.000Z",
      activity: "Running bash",
      activeRun: { id: "run-live", status: "running", trigger: "user" },
      lastRun: null,
      waitingForSubagents: false,
    },
    cursor: 456,
    toolCalls: 37,
    commits: 2,
    tests: { status: "passed", command: "npm test" },
    recentTools: [
      {
        id: "t1",
        messageId: "m1",
        name: "bash",
        state: "output-available",
        input: "npm test",
        output: "Tests: 3 passed",
        durationMs: 2_400,
      },
      { id: "t2", messageId: "m1", name: "bash", state: "input-available", input: "git status" },
    ],
    events: [
      {
        seq: 400,
        at: "2026-12-19T20:31:00.000Z",
        type: "tool-updated",
        summary: "Tool bash (input-available): git status",
      },
    ],
  });

  const result = (await client.callTool({
    name: "get_session_progress",
    arguments: { session_id: id, limit: 3, since: "400" },
  })) as CallToolResult;
  assert.equal(result.isError, undefined, text(result));
  const output = text(result);
  assert.match(output, /Status: running \(run run-live\)/);
  assert.match(output, /last activity 2026-12-19 20:31 UTC/);
  assert.match(output, /activity: Running bash/);
  assert.match(output, /Tool calls: 37 · commits: 2 · tests: passed \(npm test\)/);
  assert.match(output, /\[ok\] bash · 2\.4s — npm test → Tests: 3 passed/);
  assert.match(output, /\[running\] bash — git status/);
  assert.match(output, /New activity since 400:/);
  assert.match(output, /Tool bash \(input-available\): git status/);
  assert.match(output, /Cursor: 456/);

  const request = fake.requests.findLast(
    (item) => item.method === "GET" && item.path.endsWith(`/sessions/${id}/progress`)
  );
  assert.ok(request, "the progress endpoint was called");
  const query = new URLSearchParams(request.search);
  assert.equal(query.get("limit"), "3");
  assert.equal(query.get("since"), "400");
  await server.close();
});

test("get_usage_limits returns the sidebar's provider limits from the cached account model-usage route", async () => {
  const { client, server } = await connect();
  const tools = await client.listTools();
  const tool = tools.tools.find((item) => item.name === "get_usage_limits");
  assert.ok(tool, "get_usage_limits is registered");
  assert.equal(tool.annotations?.readOnlyHint, true);
  const properties = tool.inputSchema.properties as Record<string, { description?: string }>;
  assert.equal(properties.workspace, undefined, "usage limits belong to the account, not a workspace");
  assert.ok(properties.refresh?.description, "refresh is described");

  const result = (await client.callTool({ name: "get_usage_limits", arguments: {} })) as CallToolResult;
  assert.equal(result.isError, undefined, text(result));
  const output = text(result);
  assert.match(output, /Claude \(anthropic\) — state: ok · plan: Claude subscription/);
  assert.match(output, /5-hour \(five_hour\): 32% used of 100% limit · resets 2026-12-19 22:00 UTC/);
  assert.match(
    output,
    /Weekly · Opus \(seven_day_opus\): 100% used of 100% limit · limit reached · resets 2026-12-23 09:00 UTC/
  );
  assert.match(output, /OpenCode Go \(opencode-go\) — state: error \(usage unavailable\) · plan: Go subscription/);
  assert.match(output, /OpenCode is limiting how often usage can be read/);
  assert.match(output, /Codex \(openai\) — state: not configured · plan: —/);
  assert.match(output, /Add a ChatGPT sign-in in Settings → Model secrets/);
  assert.match(output, /checked 2026-12-19 20:00 UTC/);
  assert.ok(!output.includes("sk-ant-should-not-leak"), "unknown fields from the API are not echoed");

  const request = fake.requests.findLast(
    (item) => item.method === "GET" && item.path === "/api/account/model-usage"
  );
  assert.ok(request, "the account model-usage route was called");
  assert.ok(
    !fake.requests.some((item) => item.path.endsWith("/model-usage") && item.path.startsWith("/api/workspaces/")),
    "no workspace model-usage route was called"
  );
  assert.equal(request.search, "", "the cached answer is used by default");
  assert.equal(request.authorization, `Bearer ${TEST_KEY}`);

  const refreshed = (await client.callTool({
    name: "get_usage_limits",
    arguments: { refresh: true },
  })) as CallToolResult;
  assert.equal(refreshed.isError, undefined, text(refreshed));
  const refreshRequest = fake.requests.findLast(
    (item) => item.method === "GET" && item.path === "/api/account/model-usage"
  );
  assert.equal(refreshRequest?.search, "?refresh=1");

  // Old clients may still send workspace; the account's limits are returned regardless.
  const ignored = (await client.callTool({
    name: "get_usage_limits",
    arguments: { workspace: "ignored", refresh: false },
  })) as CallToolResult;
  assert.equal(ignored.isError, undefined, text(ignored));
  const ignoredRequest = fake.requests.findLast(
    (item) => item.method === "GET" && item.path === "/api/account/model-usage"
  );
  assert.equal(ignoredRequest?.search, "", "the workspace argument is ignored");

  fake.setModelUsage({
    providers: [
      {
        provider: "openai",
        name: "Codex",
        state: "no-limits",
        plan: "API key",
        windows: [],
        message: "OpenAI API keys bill per token, so there are no ChatGPT plan limits to show.",
        checkedAt: "2026-12-19T20:00:00.000Z",
      },
      {
        provider: "openai",
        name: "Codex",
        state: "ok",
        plan: "ChatGPT plan",
        secret: { id: "s2", name: "CODEX_AUTH_JSON", label: "Work" },
        windows: [{ id: "primary_window", label: "Weekly", percent: 12, resetsAt: null, limited: false }],
        message: null,
        checkedAt: "2026-12-19T20:00:00.000Z",
      },
    ],
  });
  const noLimits = (await client.callTool({ name: "get_usage_limits", arguments: {} })) as CallToolResult;
  assert.equal(noLimits.isError, undefined, text(noLimits));
  assert.match(text(noLimits), /Codex \(openai\) — state: no-limits \(billed per token\) · plan: API key/);
  assert.match(text(noLimits), /Codex \(openai\) · model secret "Work" — state: ok · plan: ChatGPT plan/);

  await server.close();
});

test("tasks are created, read and updated by number", async () => {
  const { client, server } = await connect();

  const created = (await client.callTool({
    name: "create_task",
    arguments: { title: "Write the MCP docs", description: "Cover stdio and HTTP", status: "todo" },
  })) as CallToolResult;
  assert.equal(created.isError, undefined, text(created));
  assert.match(text(created), /#1/);

  const updated = (await client.callTool({
    name: "update_task",
    arguments: { task: "#1", status: "in_progress", priority: "high" },
  })) as CallToolResult;
  assert.equal(updated.isError, undefined, text(updated));
  const patch = fake.requests.find((request) => request.method === "PATCH" && request.path.includes("/tasks/"));
  assert.deepEqual(patch?.body, { status: "in_progress", priority: "high" });

  const read = (await client.callTool({
    name: "get_task",
    arguments: { task: "1" },
  })) as CallToolResult;
  assert.equal(read.isError, undefined, text(read));
  assert.match(text(read), /Write the MCP docs/);
  assert.match(text(read), /in_progress/);

  const commented = (await client.callTool({
    name: "comment_on_task",
    arguments: { task: "#1", body: "On it." },
  })) as CallToolResult;
  assert.equal(commented.isError, undefined, text(commented));

  await server.close();
});

test("tasks take labels by name, and unknown names list the workspace's labels", async () => {
  const { client, server } = await connect();

  const listed = (await client.callTool({ name: "list_task_labels", arguments: {} })) as CallToolResult;
  assert.equal(listed.isError, undefined, text(listed));
  assert.match(text(listed), /bug \(red\)/);
  assert.match(text(listed), /Something is broken/);

  const label = (await client.callTool({
    name: "create_task_label",
    arguments: { name: "docs", color: "blue" },
  })) as CallToolResult;
  assert.equal(label.isError, undefined, text(label));
  assert.match(text(label), /Created label docs \(blue\)/);

  const created = (await client.callTool({
    name: "create_task",
    arguments: { title: "Label the docs", labels: ["Bug", "docs"] },
  })) as CallToolResult;
  assert.equal(created.isError, undefined, text(created));
  assert.match(text(created), /labels: bug, docs/);
  const post = fake.requests.findLast(
    (request) => request.method === "POST" && request.path === "/api/workspaces/acme/tasks"
  );
  assert.deepEqual((post?.body as { labelIds: string[] }).labelIds, [
    "44444444-4444-4444-8444-000000000001",
    "44444444-4444-4444-8444-000000000002",
  ]);
  const number = /#(\d+)/.exec(text(created))![1];

  const updated = (await client.callTool({
    name: "update_task",
    arguments: { task: `#${number}`, remove_labels: ["bug"] },
  })) as CallToolResult;
  assert.equal(updated.isError, undefined, text(updated));
  const patch = fake.requests.findLast((request) => request.method === "PATCH");
  assert.deepEqual(patch?.body, { removeLabelIds: ["44444444-4444-4444-8444-000000000001"] });
  assert.match(text(updated), /labels: docs/);

  const filtered = (await client.callTool({
    name: "list_tasks",
    arguments: { label: "docs" },
  })) as CallToolResult;
  assert.match(text(filtered), /Label the docs/);
  assert.doesNotMatch(text(filtered), /Write the MCP docs/);

  const unknown = (await client.callTool({
    name: "update_task",
    arguments: { task: `#${number}`, add_labels: ["urgent-ish"] },
  })) as CallToolResult;
  assert.equal(unknown.isError, true);
  assert.match(text(unknown), /No label "urgent-ish".*"bug", "docs"/);

  await server.close();
});

test("knowledge base: search, read, write, edit with its version, and delete", async () => {
  const { client, server } = await connect();
  const call = async (name: string, args: Record<string, unknown>) =>
    (await client.callTool({ name, arguments: args })) as CallToolResult;

  const created = await call("create_knowledge_article", {
    title: "Release checklist",
    summary: "What to check before a release.",
    body: "1. Run the tests.",
  });
  assert.equal(created.isError, undefined, text(created));
  assert.match(text(created), /release-checklist — Release checklist/);
  const post = fake.requests.find((r) => r.method === "POST" && r.path.endsWith("/knowledge"));
  assert.deepEqual(post?.body, {
    title: "Release checklist",
    summary: "What to check before a release.",
    body: "1. Run the tests.",
  });

  const listed = await call("search_knowledge", {});
  assert.match(text(listed), /This workspace's articles \(1\)/);
  assert.match(text(listed), /apex-merges — .*ApexBuild's, read-only/);

  const searched = await call("search_knowledge", { query: "release", limit: 5 });
  assert.equal(searched.isError, undefined, text(searched));
  assert.match(text(searched), /release-checklist/);
  const search = fake.requests.findLast((r) => r.method === "GET" && r.path.endsWith("/knowledge"));
  assert.match(search?.search ?? "", /query=release/);
  assert.match(search?.search ?? "", /limit=5/);

  const read = await call("get_knowledge_article", { article: "release-checklist" });
  assert.match(text(read), /1\. Run the tests\./);
  const version = /updatedAt: (\S+)/.exec(text(read))?.[1];
  assert.ok(version);

  // Without updated_at the tool reads the article first and sends its version.
  const edited = await call("update_knowledge_article", { article: "release-checklist", body: "1. Run all the tests." });
  assert.equal(edited.isError, undefined, text(edited));
  const patch = fake.requests.findLast((r) => r.method === "PATCH");
  assert.deepEqual(patch?.body, { body: "1. Run all the tests.", updatedAt: version });

  // A version someone else replaced is refused, and the current text shown.
  const stale = /updatedAt: (\S+)/.exec(text(edited))?.[1];
  fake.editArticleElsewhere("release-checklist", { body: "1. Grace's steps." });
  const conflict = await call("update_knowledge_article", {
    article: "release-checklist",
    body: "Mine",
    updated_at: stale,
  });
  assert.equal(conflict.isError, true);
  assert.match(text(conflict), /Not saved: The article was changed by Grace/);
  assert.match(text(conflict), /Grace's steps/);
  assert.deepEqual(fake.requests.findLast((r) => r.method === "PATCH")?.body, { body: "Mine", updatedAt: stale });

  const builtin = await call("update_knowledge_article", { article: "apex-merges", body: "x", updated_at: "2026-11-26T00:00:00.000Z" });
  assert.equal(builtin.isError, true);
  assert.match(text(builtin), /can't be edited/);

  const deleted = await call("delete_knowledge_article", { article: "release-checklist" });
  assert.equal(deleted.isError, undefined, text(deleted));
  assert.ok(fake.requests.some((r) => r.method === "DELETE" && r.path.endsWith("/knowledge/release-checklist")));
  const gone = await call("get_knowledge_article", { article: "release-checklist" });
  assert.equal(gone.isError, true);

  await server.close();
});

test("environment variables: names only, set, delete", async () => {
  const { client, server } = await connect();
  const call = async (name: string, args: Record<string, unknown>) =>
    (await client.callTool({ name, arguments: args })) as CallToolResult;

  const empty = await call("list_environment_variables", {});
  assert.equal(empty.isError, undefined, text(empty));
  assert.match(text(empty), /No environment variables in acme/);

  const secret = "sk-elevenlabs-test-secret-value";
  const set = await call("set_environment_variable", { name: "ELEVENLABS_API_KEY", value: secret });
  assert.equal(set.isError, undefined, text(set));
  assert.match(text(set), /Set ELEVENLABS_API_KEY in acme/);
  assert.ok(!text(set).includes(secret), "the tool result never echoes the value");
  const put = fake.requests.findLast(
    (request) => request.method === "PUT" && request.path === "/api/workspaces/acme/environment-variables/ELEVENLABS_API_KEY"
  );
  assert.deepEqual(put?.body, { value: secret });

  const listed = await call("list_environment_variables", {});
  assert.equal(listed.isError, undefined, text(listed));
  assert.match(text(listed), /ELEVENLABS_API_KEY/);
  assert.ok(!text(listed).includes(secret), "the list shows names only");

  const replaced = await call("set_environment_variable", { name: "ELEVENLABS_API_KEY", value: "sk-new" });
  assert.equal(replaced.isError, undefined, text(replaced));
  assert.equal(fake.requests.filter((r) => r.method === "PUT" && r.path.endsWith("/ELEVENLABS_API_KEY")).length, 2);

  const badName = await call("set_environment_variable", { name: "PATH", value: "x" });
  assert.equal(badName.isError, true);
  assert.match(text(badName), /set by the system or the sandbox/);
  const badValue = await call("set_environment_variable", { name: "ELEVENLABS_API_KEY", value: "two\nlines" });
  assert.equal(badValue.isError, true);
  assert.match(text(badValue), /line breaks/);

  const deleted = await call("delete_environment_variable", { name: "ELEVENLABS_API_KEY" });
  assert.equal(deleted.isError, undefined, text(deleted));
  assert.match(text(deleted), /Deleted ELEVENLABS_API_KEY from acme/);
  const gone = await call("list_environment_variables", {});
  assert.ok(!text(gone).includes("ELEVENLABS_API_KEY"));

  await server.close();
});

test("update_agent sends only what changes and shows the result", async () => {
  const { client, server } = await connect();

  const listed = (await client.callTool({ name: "list_agents", arguments: {} })) as CallToolResult;
  assert.equal(listed.isError, undefined, text(listed));
  assert.match(text(listed), /Ada Manager/);

  const updated = (await client.callTool({
    name: "update_agent",
    arguments: { agent: "Ada Manager", description: "Ships it." },
  })) as CallToolResult;
  assert.equal(updated.isError, undefined, text(updated));
  const patch = fake.requests.find(
    (request) => request.method === "PATCH" && request.path.includes("/agents/")
  );
  assert.equal(patch?.path, "/api/workspaces/acme/agents/22222222-2222-4222-8222-222222222222");
  assert.deepEqual(patch?.body, { description: "Ships it." });
  assert.match(text(updated), /Description: Ships it\./);

  const chain = (await client.callTool({
    name: "update_agent",
    arguments: {
      agent: "22222222-2222-4222-8222-222222222222",
      runtimes: [{ runtime: "claude-agent-sdk", model: "claude-opus-5-5" }],
      default: true,
    },
  })) as CallToolResult;
  assert.equal(chain.isError, undefined, text(chain));
  const second = fake.requests.filter(
    (request) => request.method === "PATCH" && request.path.includes("/agents/")
  )[1];
  assert.deepEqual(second?.body, {
    isDefault: true,
    runtimes: [{ runtime: "claude-agent-sdk", model: "claude-opus-5-5" }],
  });
  assert.match(text(chain), /- priority 1: claude-agent-sdk \/ claude-opus-5-5/);

  const nothing = (await client.callTool({
    name: "update_agent",
    arguments: { agent: "Ada Manager" },
  })) as CallToolResult;
  assert.equal(nothing.isError, true);
  assert.match(text(nothing), /Nothing to change/);

  await server.close();
});

test("create_agent checks the catalog and registers an agent of your own", async () => {
  const { client, server } = await connect();
  const call = async (args: Record<string, unknown>) =>
    (await client.callTool({ name: "create_agent", arguments: args })) as CallToolResult;

  const badRuntime = await call({
    name: "Bad runtime",
    role: "worker",
    runtimes: [{ runtime: "nope", model: "x" }],
  });
  assert.equal(badRuntime.isError, true);
  assert.match(text(badRuntime), /Unknown runtime "nope" \(entry 1\)\. Available runtimes: claude-agent-sdk, codex-sdk, pi-coding-agent/);

  const badModel = await call({
    name: "Bad model",
    role: "worker",
    runtimes: [{ runtime: "claude-agent-sdk", model: "nope" }],
  });
  assert.equal(badModel.isError, true);
  assert.match(text(badModel), /Claude Agent SDK doesn't offer model "nope" \(entry 1\)\. It offers: claude-opus-5-5, claude-sonnet-5-5/);

  const badEffort = await call({
    name: "Bad effort",
    role: "worker",
    runtimes: [{ runtime: "codex-sdk", model: "gpt-6.3-astra", thinking: "turbo" }],
  });
  assert.equal(badEffort.isError, true);
  assert.match(
    text(badEffort),
    /GPT-6.3-Astra on Codex SDK has no "turbo" effort level \(entry 1\)\. Choose one of: low, medium, high, xhigh, max\./
  );

  const noLevels = await call({
    name: "No levels",
    role: "worker",
    runtimes: [{ runtime: "claude-agent-sdk", model: "claude-opus-5-5", thinking: "high" }],
  });
  assert.equal(noLevels.isError, true);
  assert.match(text(noLevels), /has no thinking or effort levels to choose from/);

  assert.ok(
    !fake.requests.some(
      (request) => request.method === "POST" && request.path === "/api/workspaces/acme/agents"
    ),
    "invalid chains never reach the API"
  );

  const created = await call({
    name: "Release manager",
    role: "manager",
    description: "Ships releases.",
    instructions: "Keep the release train moving.",
    runtimes: [
      { runtime: "codex-sdk", model: "gpt-6.3-astra", thinking: "xhigh", priority: 1 },
      { runtime: "claude-agent-sdk", model: "claude-opus-5-5", priority: 1 },
      { runtime: "claude-agent-sdk", model: "claude-sonnet-5-5" },
    ],
    default: true,
  });
  assert.equal(created.isError, undefined, text(created));
  assert.match(text(created), /Created Release manager\./);
  assert.match(text(created), /runs with your account model secrets/);
  assert.match(text(created), /- priority 1: codex-sdk \/ gpt-6.3-astra \(thinking xhigh\)/);
  assert.match(text(created), /- priority 1: claude-agent-sdk \/ claude-opus-5-5/);
  // Without one, its place in the list.
  assert.match(text(created), /- priority 3: claude-agent-sdk \/ claude-sonnet-5-5/);
  const post = fake.requests.find(
    (request) => request.method === "POST" && request.path === "/api/workspaces/acme/agents"
  );
  assert.deepEqual(post?.body, {
    name: "Release manager",
    role: "manager",
    description: "Ships releases.",
    instructions: "Keep the release train moving.",
    runtimes: [
      { runtime: "codex-sdk", model: "gpt-6.3-astra", thinking: "xhigh", priority: 1 },
      { runtime: "claude-agent-sdk", model: "claude-opus-5-5", priority: 1 },
      { runtime: "claude-agent-sdk", model: "claude-sonnet-5-5" },
    ],
    isDefault: true,
  });

  const removed = await client.callTool({
    name: "delete_agent",
    arguments: { agent: "Release manager" },
  }) as CallToolResult;
  assert.equal(removed.isError, undefined, text(removed));
  assert.match(text(removed), /Deleted agent Release manager/);
  assert.match(text(removed), /Runs already started keep their configuration/);
  const deleted = fake.requests.find(
    (request) => request.method === "DELETE" && request.path.startsWith("/api/workspaces/acme/agents/")
  );
  assert.ok(deleted, "delete_agent sends the DELETE the Agents screen uses");
  const gone = await client.callTool({
    name: "delete_agent",
    arguments: { agent: "Release manager" },
  }) as CallToolResult;
  assert.equal(gone.isError, true);
  assert.match(text(gone), /No agent matches "Release manager"/);

  const tools = await client.listTools();
  assert.equal(
    tools.tools.find((tool) => tool.name === "delete_agent")?.annotations?.destructiveHint,
    true
  );

  await server.close();
});

test("director settings are readable and writable through MCP", async () => {
  const { client, server } = await connect();
  const call = async (name: string, args: Record<string, unknown> = {}) =>
    (await client.callTool({ name, arguments: args })) as CallToolResult;

  const read = await call("get_director");
  assert.equal(read.isError, undefined, text(read));
  assert.match(text(read), /Director — id 33333333-3333-4333-8333-333333333333/);
  assert.match(text(read), /- priority 1: claude-agent-sdk \/ claude-opus-5-5/);
  assert.match(text(read), /account model secrets/);

  const badChain = await call("update_director", {
    runtimes: [{ runtime: "codex-sdk", model: "gpt-6.3-26-astra", thinking: "xhigh" }],
  });
  assert.equal(badChain.isError, true);
  assert.match(text(badChain), /Codex SDK doesn't offer model "gpt-6.3-26-astra"/);
  assert.ok(
    !fake.requests.some(
      (request) => request.method === "PATCH" && request.path === "/api/director"
    ),
    "an invalid chain never reaches the API"
  );

  const updated = await call("update_director", {
    name: "Chief of Staff",
    instructions: "Keep an eye on everything and tell me what needs a decision.",
    runtimes: [{ runtime: "codex-sdk", model: "gpt-6.3-astra", thinking: "xhigh" }],
  });
  assert.equal(updated.isError, undefined, text(updated));
  assert.match(text(updated), /Updated your Director\./);
  assert.match(text(updated), /Chief of Staff/);
  assert.match(text(updated), /- priority 1: codex-sdk \/ gpt-6.3-astra \(thinking xhigh\)/);
  const patch = fake.requests.find(
    (request) => request.method === "PATCH" && request.path === "/api/director"
  );
  assert.deepEqual(patch?.body, {
    name: "Chief of Staff",
    instructions: "Keep an eye on everything and tell me what needs a decision.",
    runtimes: [{ runtime: "codex-sdk", model: "gpt-6.3-astra", thinking: "xhigh" }],
  });

  const nothing = await call("update_director");
  assert.equal(nothing.isError, true);
  assert.match(text(nothing), /Nothing to change/);

  await server.close();
});

test("an unknown task number is a clear tool error", async () => {
  const { client, server } = await connect();
  const result = (await client.callTool({
    name: "get_task",
    arguments: { task: "#999" },
  })) as CallToolResult;
  assert.equal(result.isError, true);
  assert.match(text(result), /No task #999/);
  await server.close();
});

test("with several workspaces, tools ask which one instead of guessing", async () => {
  const { client, server } = await connect();
  fake.workspaces.push({
    id: "44444444-4444-4444-8444-444444444444",
    name: "Beta",
    slug: "beta",
    description: "",
    role: "member",
  });
  try {
    const result = (await client.callTool({
      name: "list_sessions",
      arguments: {},
    })) as CallToolResult;
    assert.equal(result.isError, true);
    assert.match(text(result), /Which workspace/);
    assert.match(text(result), /acme/);
    assert.match(text(result), /beta/);

    const named = (await client.callTool({
      name: "list_sessions",
      arguments: { workspace: "beta" },
    })) as CallToolResult;
    assert.equal(named.isError, undefined, text(named));
  } finally {
    fake.workspaces.pop();
    await server.close();
  }
});

test("a rejected API key is reported with how to fix it", async () => {
  const server = createApexServer(new ApexClient(fake.url, "apex_wrong_key_0000000000"));
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "apex-mcp-test", version: "0.0.1" });
  await client.connect(clientTransport);

  const result = (await client.callTool({ name: "whoami", arguments: {} })) as CallToolResult;
  assert.equal(result.isError, true);
  assert.match(text(result), /Settings → API keys/);
  await server.close();
});

test("workflow settings: create, set the trigger, pause, rotate the webhook and delete", async () => {
  const { client, server } = await connect();

  const created = (await client.callTool({
    name: "create_workflow",
    arguments: {
      name: "Nightly digest",
      description: "Summarize the day",
      trigger: { kind: "schedule", every_minutes: 1440, overlap: "skip" },
    },
  })) as CallToolResult;
  assert.equal(created.isError, undefined, text(created));
  assert.match(text(created), /Nightly digest/);
  assert.match(text(created), /Every day/);

  const createRequest = fake.requests.find(
    (request) => request.method === "POST" && request.path === "/api/workspaces/acme/workflows"
  );
  const createdBody = createRequest?.body as {
    name: string;
    description: string;
    graph: { nodes: { name: string; config: Record<string, unknown> }[] };
  };
  assert.equal(createdBody.name, "Nightly digest");
  assert.equal(createdBody.description, "Summarize the day");
  assert.deepEqual(createdBody.graph.nodes[0].config, { kind: "schedule", everyMinutes: 1440, overlap: "skip" });
  assert.equal(createdBody.graph.nodes[0].name, "Schedule trigger");

  const updated = (await client.callTool({
    name: "update_workflow",
    arguments: {
      workflow: "Nightly digest",
      active: false,
      trigger: { kind: "webhook" },
    },
  })) as CallToolResult;
  assert.equal(updated.isError, undefined, text(updated));
  assert.match(text(updated), /off/);
  assert.match(text(updated), /webhook/i);

  const patch = fake.requests
    .filter((request) => request.method === "PATCH" && request.path.startsWith("/api/workspaces/acme/workflows/"))
    .at(-1);
  const patchBody = patch?.body as {
    active: boolean;
    graph: { nodes: { name: string; config: Record<string, unknown> }[] };
  };
  assert.equal(patchBody.active, false);
  assert.deepEqual(patchBody.graph.nodes[0].config, { kind: "webhook" });
  assert.equal(patchBody.graph.nodes[0].name, "Webhook trigger");

  const handed = (await client.callTool({
    name: "update_workflow",
    arguments: { workflow: "Nightly digest", hand_over_to: "Grace" },
  })) as CallToolResult;
  assert.equal(handed.isError, undefined, text(handed));
  const handoverBody = fake.requests
    .filter((request) => request.method === "PATCH" && request.path.startsWith("/api/workspaces/acme/workflows/"))
    .at(-1)?.body as { handoverTo?: string };
  assert.equal(handoverBody.handoverTo, "user-2");
  const declined = (await client.callTool({
    name: "update_workflow",
    arguments: { workflow: "Nightly digest", hand_over_to: "none" },
  })) as CallToolResult;
  assert.equal(declined.isError, undefined, text(declined));
  const cancelBody = fake.requests
    .filter((request) => request.method === "PATCH" && request.path.startsWith("/api/workspaces/acme/workflows/"))
    .at(-1)?.body as { handoverTo?: string | null };
  assert.equal(cancelBody.handoverTo, null);
  const both = (await client.callTool({
    name: "update_workflow",
    arguments: { workflow: "Nightly digest", take_over: true, hand_over_to: "Grace" },
  })) as CallToolResult;
  assert.equal(both.isError, true);
  assert.match(text(both), /not both/);

  const rotated = (await client.callTool({
    name: "rotate_workflow_webhook",
    arguments: { workflow: "Nightly digest" },
  })) as CallToolResult;
  assert.equal(rotated.isError, undefined, text(rotated));
  assert.match(text(rotated), /\/api\/hooks\/workflows\/[^/]+\/secret-123/);

  const revoked = (await client.callTool({
    name: "revoke_workflow_webhook",
    arguments: { workflow: "Nightly digest" },
  })) as CallToolResult;
  assert.equal(revoked.isError, undefined, text(revoked));
  assert.ok(
    fake.requests.some(
      (request) => request.method === "DELETE" && request.path.endsWith("/webhook")
    )
  );

  const deleted = (await client.callTool({
    name: "delete_workflow",
    arguments: { workflow: "Nightly digest" },
  })) as CallToolResult;
  assert.equal(deleted.isError, undefined, text(deleted));
  assert.ok(
    fake.requests.some(
      (request) =>
        request.method === "DELETE" && request.path.startsWith("/api/workspaces/acme/workflows/")
    )
  );

  await server.close();
});

test("workflow triggers accept task and session event filters, and reject a broken graph", async () => {
  const { client, server } = await connect();

  const created = (await client.callTool({
    name: "create_workflow",
    arguments: {
      name: "Review watcher",
      trigger: { kind: "task_event", on: "status_changed", to: "in_review" },
    },
  })) as CallToolResult;
  assert.equal(created.isError, undefined, text(created));
  const createRequest = fake.requests
    .filter((request) => request.method === "POST" && request.path === "/api/workspaces/acme/workflows")
    .at(-1);
  const config = (createRequest?.body as { graph: { nodes: { config: unknown }[] } }).graph.nodes[0]
    .config;
  assert.deepEqual(config, { kind: "task_event", on: "status_changed", to: "in_review" });

  const updated = (await client.callTool({
    name: "update_workflow",
    arguments: {
      workflow: "Review watcher",
      trigger: { kind: "session_event", on: "run_finished", to: "failed" },
    },
  })) as CallToolResult;
  assert.equal(updated.isError, undefined, text(updated));
  const patch = fake.requests
    .filter((request) => request.method === "PATCH" && request.path.startsWith("/api/workspaces/acme/workflows/"))
    .at(-1);
  assert.deepEqual(
    (patch?.body as { graph: { nodes: { config: unknown }[] } }).graph.nodes[0].config,
    { kind: "session_event", on: "run_finished", to: "failed" }
  );

  const broken = (await client.callTool({
    name: "create_workflow",
    arguments: { name: "Broken", graph: { nodes: [], edges: [] } },
  })) as CallToolResult;
  assert.equal(broken.isError, true);
  assert.match(text(broken), /isn't valid/);

  const both = (await client.callTool({
    name: "update_workflow",
    arguments: {
      workflow: "Review watcher",
      trigger: { kind: "manual" },
      graph: { nodes: [], edges: [] },
    },
  })) as CallToolResult;
  assert.equal(both.isError, true);
  assert.match(text(both), /not both/);

  await server.close();
});

test("server settings: registration invites, accounts and the GitHub App", async () => {
  const { client, server } = await connect();

  const invites = (await client.callTool({
    name: "list_registration_invites",
    arguments: {},
  })) as CallToolResult;
  assert.equal(invites.isError, undefined, text(invites));
  assert.match(text(invites), /closed/);
  assert.match(text(invites), /invite-1/);

  const created = (await client.callTool({
    name: "create_registration_invite",
    arguments: { expires_in_days: 3 },
  })) as CallToolResult;
  assert.equal(created.isError, undefined, text(created));
  assert.match(text(created), /\/invite\/tok_test_abc/);
  const inviteRequest = fake.requests
    .filter((request) => request.method === "POST" && request.path === "/api/registration/invites")
    .at(-1);
  assert.deepEqual(inviteRequest?.body, { expiresInDays: 3 });

  const revoked = (await client.callTool({
    name: "revoke_registration_invite",
    arguments: { invite: "invite-2" },
  })) as CallToolResult;
  assert.equal(revoked.isError, undefined, text(revoked));

  const users = (await client.callTool({ name: "list_server_users", arguments: {} })) as CallToolResult;
  assert.equal(users.isError, undefined, text(users));
  assert.match(text(users), /Ada/);
  assert.match(text(users), /server admin/);

  const promoted = (await client.callTool({
    name: "set_server_admin",
    arguments: { user: "grace@example.com", server_admin: true },
  })) as CallToolResult;
  assert.equal(promoted.isError, undefined, text(promoted));
  assert.match(text(promoted), /is now a server admin/);
  const adminPatch = fake.requests
    .filter((request) => request.method === "PATCH" && request.path === "/api/users/user-2")
    .at(-1);
  assert.deepEqual(adminPatch?.body, { serverAdmin: true });

  const deleted = (await client.callTool({
    name: "delete_server_user",
    arguments: { user: "grace@example.com" },
  })) as CallToolResult;
  assert.equal(deleted.isError, undefined, text(deleted));
  assert.match(text(deleted), /Deleted Grace/);

  const app = (await client.callTool({ name: "get_github_app", arguments: {} })) as CallToolResult;
  assert.equal(app.isError, undefined, text(app));
  assert.match(text(app), /ApexBuild Test/);
  assert.match(text(app), /acme/);
  assert.match(text(app), /2 people connected/);

  const removed = (await client.callTool({
    name: "delete_github_app",
    arguments: {},
  })) as CallToolResult;
  assert.equal(removed.isError, undefined, text(removed));
  assert.match(text(removed), /2 workspace connections/);

  await server.close();
});

test("the inbox marks items read and archives one or all of them", async () => {
  const { client, server } = await connect();

  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = (await client.callTool({ name, arguments: args })) as CallToolResult;
    assert.equal(result.isError, undefined, text(result));
    return text(result);
  };
  const lastPatch = () =>
    fake.requests.filter(({ method, path }) => method === "PATCH" && path.startsWith("/api/inbox")).at(-1);

  // One inbox for every workspace, which `workspace` narrows.
  const listed = await call("list_inbox");
  assert.match(listed, /^Inbox: 2 items, 2 unread/);
  assert.match(listed, /Run failed — failure from Manager agent in acme · .* · id item-1/);
  assert.match(listed, /Triage finished — workflow from Nightly triage in lab · /);
  assert.match(await call("list_inbox", { workspace: "lab" }), /^Inbox, only lab: 1 item, 1 unread\n- .*Triage finished/);
  assert.match(await call("list_inbox", { workspace: "empty" }), /^Inbox, only empty: empty/);

  assert.match(await call("mark_inbox_read"), /Marked 1 item read/);
  assert.deepEqual(lastPatch()?.body, { action: "read-all" });
  await call("mark_inbox_read", { workspace: "lab" });
  assert.deepEqual(lastPatch()?.body, { action: "read-all", workspace: "lab" });
  assert.match(await call("mark_inbox_read", { item_id: "item-1" }), /Marked the item read/);
  assert.equal(lastPatch()?.path, "/api/inbox/item-1");

  // Passing an id archives that one item.
  const one = (await client.callTool({
    name: "archive_inbox_item",
    arguments: { item_id: "item-1" },
  })) as CallToolResult;
  assert.equal(one.isError, undefined, text(one));
  assert.match(text(one), /Archived the inbox item/);
  assert.ok(
    fake.requests.some(
      (request) => request.method === "DELETE" && request.path === "/api/inbox/item-1"
    )
  );

  // Omitting it archives the whole inbox.
  const all = (await client.callTool({
    name: "archive_inbox_item",
    arguments: {},
  })) as CallToolResult;
  assert.equal(all.isError, undefined, text(all));
  assert.match(text(all), /Archived 2 inbox items/);
  const patched = fake.requests.find(
    (request) =>
      request.method === "PATCH" &&
      request.path === "/api/inbox" &&
      (request.body as { action?: string } | undefined)?.action === "archive-all"
  );
  assert.ok(patched, "archive-all reached the app");

  await server.close();
});

test("list_repositories shows the caller's own git access to each repository", async () => {
  const { client, server } = await connect();
  const result = (await client.callTool({ name: "list_repositories", arguments: {} })) as CallToolResult;
  assert.equal(result.isError, undefined);
  const lines = text(result).split("\n");
  assert.equal(lines[0], "Repositories in acme (4):");
  assert.equal(
    lines[1],
    "- web — https://github.com/acme/web (default branch main, your access: GitHub (acme)) · The front end"
  );
  assert.equal(lines[2], "- docs — https://github.com/acme/docs (default branch main, public: read-only for you)");
  assert.match(lines[3], /^- secret — .*no access for you: connect it in Workspace → Repositories\)$/);
  assert.equal(
    lines[4],
    "- handbook — https://github.com/acme/handbook (default branch main, read-only in this workspace: agents clone it and never push, your access: GitHub (acme)) · Team handbook"
  );
  await server.close();
});

test("add_repository, update_repository and delete_repository call the workspace's admin routes", async () => {
  const { client, server } = await connect();

  const added = (await client.callTool({
    name: "add_repository",
    arguments: {
      url: "https://github.com/acme/new-app",
      public: true,
      description: "A new app",
      delete_branch_after_merge: true,
      read_only: true,
    },
  })) as CallToolResult;
  assert.equal(added.isError, undefined, text(added));
  assert.match(text(added), /Added new-app/);
  assert.match(text(added), /deletes merged branches/);
  const createRequest = fake.requests.findLast(
    (request) => request.method === "POST" && request.path === "/api/workspaces/acme/repositories"
  );
  assert.deepEqual(createRequest?.body, {
    url: "https://github.com/acme/new-app",
    description: "A new app",
    credentialId: null,
    deleteBranchAfterMerge: true,
    readOnly: true,
  });

  const refused = (await client.callTool({
    name: "add_repository",
    arguments: { url: "https://github.com/acme/other", public: true, credential_id: "cred-1" },
  })) as CallToolResult;
  assert.equal(refused.isError, true);
  assert.match(text(refused), /either public: true or credential_id/);

  const updated = (await client.callTool({
    name: "update_repository",
    arguments: {
      repository: "web",
      description: "Changed",
      default_branch: "trunk",
      read_only: true,
    },
  })) as CallToolResult;
  assert.equal(updated.isError, undefined, text(updated));
  assert.match(text(updated), /Updated web/);
  const updateRequest = fake.requests.findLast(
    (request) => request.method === "PATCH" && request.path.startsWith("/api/workspaces/acme/repositories/")
  );
  assert.equal(updateRequest?.path, "/api/workspaces/acme/repositories/repo-web");
  assert.deepEqual(updateRequest?.body, {
    description: "Changed",
    defaultBranch: "trunk",
    readOnly: true,
  });

  const nothing = (await client.callTool({
    name: "update_repository",
    arguments: { repository: "web" },
  })) as CallToolResult;
  assert.equal(nothing.isError, true);
  assert.match(text(nothing), /Nothing to change/);

  const removed = (await client.callTool({
    name: "delete_repository",
    arguments: { repository: "web" },
  })) as CallToolResult;
  assert.equal(removed.isError, undefined, text(removed));
  assert.match(text(removed), /Removed web from acme/);
  assert.ok(
    fake.requests.some(
      (request) => request.method === "DELETE" && request.path === "/api/workspaces/acme/repositories/repo-web"
    )
  );

  const missing = (await client.callTool({
    name: "delete_repository",
    arguments: { repository: "nope" },
  })) as CallToolResult;
  assert.equal(missing.isError, true);
  assert.match(text(missing), /No repository matches "nope"/);

  await server.close();
});
