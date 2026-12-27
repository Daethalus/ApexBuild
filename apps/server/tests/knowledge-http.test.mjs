import "./helpers/env.ts";
import { startTestServer } from "./helpers/server.mjs";
import { sql } from "./helpers/sql.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";


// The knowledge base's API (docs/knowledge-base.md §6.1), over HTTP: members
// write, read, edit and delete the workspace's articles; ApexBuild's can be
// read but not changed; edits name their version; the limits answer 400; and
// nobody outside the workspace sees anything. Runs against the test server:
//
//   npm run db:test -w app
//   npm run dev:test -w app
//   APEX_TEST_URL=http://localhost:3001 npm run test:knowledge-http -w app
//
// Each test workspace is removed in finally; nothing else is edited.
const { baseUrl } = await startTestServer();

test("knowledge base API", { timeout: 120_000 }, async () => {
  const cookies = new Map();
  const workspaces = [];

  async function call(path, { user = "alice", workspace, method = "GET", body, headers = {} } = {}) {
    const response = await fetch(new URL(`/api/workspaces/${workspace}${path}`, baseUrl), {
      method,
      headers: { "Content-Type": "application/json", Cookie: cookies.get(user), ...headers },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const data = response.status === 204 ? undefined : await response.json().catch(() => undefined);
    return { status: response.status, data };
  }

  async function expect(status, path, options) {
    const result = await call(path, options);
    assert.equal(result.status, status, `${options?.method ?? "GET"} ${path}: ${JSON.stringify(result.data)}`);
    return result.data;
  }

  async function signUp(user, name) {
    const response = await fetch(new URL("/api/auth/register", baseUrl), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: `test-${randomUUID()}@example.com`, password: "test-password-123", name }),
    });
    assert.equal(response.status, 201, await response.text());
    cookies.set(user, (response.headers.getSetCookie?.()[0] ?? response.headers.get("set-cookie")).split(";")[0]);
  }

  async function createWorkspace(user, name) {
    const response = await fetch(new URL("/api/workspaces", baseUrl), {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookies.get(user) },
      body: JSON.stringify({ name }),
    });
    const data = await response.json();
    assert.equal(response.status, 201, JSON.stringify(data));
    workspaces.push({ user, id: data.workspace.id, slug: data.workspace.slug });
    return data.workspace.slug;
  }

  try {
    await signUp("alice", "Alice Liddell");
    await signUp("bob", "Bob Outsider");
    const ws = await createWorkspace("alice", `Knowledge ${randomUUID().slice(0, 8)}`);
    const other = await createWorkspace("bob", `Other ${randomUUID().slice(0, 8)}`);

    // Built-ins are there from the start, the workspace's list is empty.
    const initial = await expect(200, "/knowledge", { workspace: ws });
    assert.deepEqual(initial.workspace, []);
    assert.ok(initial.apex.some((item) => item.slug === "apex-connectors" && item.source === "apex"));
    assert.ok(!("body" in initial.apex[0]));

    // Create, with a slug from the title; a clash gets -2; "apex-" is reserved.
    const { article } = await expect(201, "/knowledge", {
      workspace: ws,
      method: "POST",
      body: { title: "Release checklist", summary: "Before every release.", body: "1. Tag.\n2. Deploy to staging." },
    });
    assert.equal(article.slug, "release-checklist");
    assert.equal(article.updatedBy, "Alice Liddell");
    const second = await expect(201, "/knowledge", { workspace: ws, method: "POST", body: { title: "Release checklist" } });
    assert.equal(second.article.slug, "release-checklist-2");
    const prefixed = await expect(201, "/knowledge", { workspace: ws, method: "POST", body: { title: "apex deploy notes" } });
    assert.equal(prefixed.article.slug, "workspace-apex-deploy-notes");

    // Limits.
    for (const body of [
      { title: "" },
      { title: "x".repeat(201) },
      { title: "T", summary: "s".repeat(301) },
      { title: "T", body: "b".repeat(50_001) },
      [],
    ]) {
      await expect(400, "/knowledge", { workspace: ws, method: "POST", body });
    }

    // Read, list and search.
    const read = await expect(200, "/knowledge/release-checklist", { workspace: ws });
    assert.equal(read.article.body, "1. Tag.\n2. Deploy to staging.");
    const builtin = await expect(200, "/knowledge/apex-connectors", { workspace: ws });
    assert.equal(builtin.article.source, "apex");
    await expect(404, "/knowledge/nope", { workspace: ws });
    await expect(404, "/knowledge/apex-nope", { workspace: ws });
    const listed = await expect(200, "/knowledge", { workspace: ws });
    assert.deepEqual(
      listed.workspace.map((item) => item.slug),
      ["workspace-apex-deploy-notes", "release-checklist-2", "release-checklist"]
    );
    // A director-level article is admin-written and stays out of the manager /
    // worker list of the dashboard.
    const directorOnly = await expect(201, "/knowledge", {
      workspace: ws,
      method: "POST",
      body: { title: "Director notes", body: "For the director only.", level: "director" },
    });
    assert.equal(directorOnly.article.level, "director");
    const found = await expect(200, "/knowledge?query=release%20staging&limit=1", { workspace: ws });
    assert.equal(found.results[0].slug, "release-checklist");
    assert.equal(found.more, true);
    assert.match(found.results[0].excerpt, /staging/);
    await expect(400, "/knowledge?query=%21%21", { workspace: ws });
    await expect(400, `/knowledge?query=${"a".repeat(201)}`, { workspace: ws });
    await expect(400, "/knowledge?query=deploy&limit=21", { workspace: ws });
    await expect(400, "/knowledge?query=deploy&limit=x", { workspace: ws });

    // Edit with the version it started from; a stale one is a 409 with the article as it is.
    const edited = await expect(200, "/knowledge/release-checklist", {
      workspace: ws,
      method: "PATCH",
      body: { body: "1. Tag.\n2. Deploy.", updatedAt: read.article.updatedAt },
    });
    assert.equal(edited.article.body, "1. Tag.\n2. Deploy.");
    const conflict = await expect(409, "/knowledge/release-checklist", {
      workspace: ws,
      method: "PATCH",
      body: { body: "Mine", updatedAt: read.article.updatedAt },
    });
    assert.equal(conflict.article.body, "1. Tag.\n2. Deploy.");
    assert.match(conflict.error, /changed by Alice Liddell/);
    await expect(400, "/knowledge/release-checklist", { workspace: ws, method: "PATCH", body: { body: "No version" } });
    await expect(404, "/knowledge/nope", {
      workspace: ws,
      method: "PATCH",
      body: { body: "x", updatedAt: edited.article.updatedAt },
    });

    // ApexBuild's articles are read-only.
    const refused = await expect(403, "/knowledge/apex-connectors", {
      workspace: ws,
      method: "PATCH",
      body: { body: "x", updatedAt: builtin.article.updatedAt },
    });
    assert.match(refused.error, /part of the app/);
    await expect(403, "/knowledge/apex-connectors", { workspace: ws, method: "DELETE" });

    // Nobody outside the workspace reads or writes it, and its articles stay out of other workspaces.
    await expect(403, "/knowledge", { user: "bob", workspace: ws });
    await expect(403, "/knowledge/release-checklist", { user: "bob", workspace: ws });
    await expect(403, "/knowledge", { user: "bob", workspace: ws, method: "POST", body: { title: "Mine" } });
    await expect(403, "/knowledge/release-checklist", { user: "bob", workspace: ws, method: "DELETE" });
    await expect(404, "/knowledge/release-checklist", { user: "bob", workspace: other });
    const otherSearch = await expect(200, "/knowledge?query=release", { user: "bob", workspace: other });
    assert.ok(otherSearch.results.every((result) => result.source === "apex"));

    // A cross-site write is refused before it reaches the route (proxy.ts).
    await expect(403, "/knowledge", {
      workspace: ws,
      method: "POST",
      body: { title: "Cross-site" },
      headers: { "Sec-Fetch-Site": "cross-site" },
    });
    const after = await expect(200, "/knowledge", { workspace: ws });
    assert.ok(!after.workspace.some((item) => item.title === "Cross-site"));

    // Delete for good.
    await expect(204, "/knowledge/release-checklist-2", { workspace: ws, method: "DELETE" });
    await expect(404, "/knowledge/release-checklist-2", { workspace: ws });
    await expect(404, "/knowledge/release-checklist-2", { workspace: ws, method: "DELETE" });

    // The account dashboard's directory separates director knowledge from
    // manager / worker knowledge and only names the caller's workspaces.
    const directoryResponse = await fetch(new URL("/api/knowledge", baseUrl), {
      headers: { Cookie: cookies.get("alice") },
    });
    assert.equal(directoryResponse.status, 200);
    const directory = await directoryResponse.json();
    assert.ok(
      directory.director.some(
        (item) => item.slug === "apex-agents" && item.level === "director" && item.workspace === null
      ),
      "ApexBuild's director article is e.g. apex-agents"
    );
    assert.ok(!directory.workspace.some((item) => item.slug === "apex-agents"));
    const workspaceApex = directory.workspace.find((item) => item.slug === "apex-connectors");
    assert.equal(workspaceApex.workspace, null);
    assert.equal(workspaceApex.level, "workspace");
    const directorNotes = directory.director.find((item) => item.slug === "director-notes");
    assert.equal(directorNotes.level, "director");
    assert.equal(directorNotes.workspace.slug, ws);
    assert.ok(!directory.workspace.some((item) => item.slug === "director-notes"));
    const checklist = directory.workspace.find((item) => item.slug === "release-checklist");
    assert.equal(checklist.workspace.slug, ws);
    assert.equal(checklist.updatedBy, "Alice Liddell");

    const bobResponse = await fetch(new URL("/api/knowledge", baseUrl), {
      headers: { Cookie: cookies.get("bob") },
    });
    assert.equal(bobResponse.status, 200);
    const bobDirectory = await bobResponse.json();
    assert.ok(!JSON.stringify(bobDirectory).includes("release-checklist"));
    assert.ok(!JSON.stringify(bobDirectory).includes("director-notes"));
    assert.ok(bobDirectory.workspace.some((item) => item.slug === "apex-connectors"));

    const anonymous = await fetch(new URL("/api/knowledge", baseUrl));
    assert.equal(anonymous.status, 401);
  } finally {
    const ids = workspaces.map((workspace) => workspace.id);
    if (ids.length) {
      await sql
        .begin(async (tx) => {
          await tx`delete from sessions where workspace_id in ${tx(ids)}`;
          await tx`delete from tasks where workspace_id in ${tx(ids)}`;
          await tx`delete from agents where workspace_id in ${tx(ids)}`;
          // Their articles go with them (on delete cascade).
          await tx`delete from workspaces where id in ${tx(ids)}`;
        })
        .catch(() => {});
    }
  }
});
