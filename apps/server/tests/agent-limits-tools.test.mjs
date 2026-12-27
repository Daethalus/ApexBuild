// `list_agents` reports the plan limits behind each worker agent
// (`app/lib/server/agent-limits.ts`): a manager asked to delegate can see that
// Claude's 5-hour window is used up before it hands work to a Claude agent.
// Runs against the test database (`npm run db:test -w app`) with the provider
// reads answered by a fake `fetch`; nothing reaches the network.
//
//   npm run test:list-agents-limits -w app
import "./helpers/env.ts";
import { sql } from "./helpers/sql.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";

const registry = await import("../src/server/platform-tools/registry.ts");
const dbModule = await import("../src/server/db/index.ts");
const secrets = await import("../src/server/model-secrets-store.ts");

const workspaceIds = [];
const userIds = [];

/**
 * A workspace with a member who has two worker agents and nothing else.
 * Agents and model secrets are the member's (docs/user-ownership.md).
 */
async function workspaceWithAgents() {
  const [workspace] = await sql`
    insert into workspaces (name, slug)
    values ('Limits', ${`limits-${randomUUID().slice(0, 8)}`})
    returning id, slug`;
  workspaceIds.push(workspace.id);
  const [user] = await sql`
    insert into users (email, name) values (${`limits-${randomUUID()}@example.com`}, 'Limits')
    returning id`;
  userIds.push(user.id);
  await sql`
    insert into workspace_members (workspace_id, user_id, role)
    values (${workspace.id}, ${user.id}, 'admin')`;
  await sql`
    insert into agents (workspace_id, user_id, name, description, role, instructions, runtimes)
    values
      (${workspace.id}, ${user.id}, 'Claude worker', 'Claude Code', 'worker', 'Do the work.',
       ${sql.json([{ runtime: "claude-agent-sdk", model: "claude-sonnet-5-5" }])}),
      (${workspace.id}, ${user.id}, 'Codex worker', 'Codex', 'worker', 'Do the work.',
       ${sql.json([{ runtime: "codex-sdk", model: "gpt-6.3-astra" }])})`;
  return { ...workspace, userId: user.id };
}

/** The tool's answer, as the member's manager reads it. */
async function listAgents(workspace) {
  const tool = registry.toolFor("list_agents", "manager");
  assert.ok(tool.ownTransactions, "reading the limits may take seconds, never inside a transaction");
  const content = await tool.handler(
      { workspaceId: workspace.id, workspaceSlug: workspace.slug, userId: workspace.userId },
      {},
      dbModule.db(),
      randomUUID()
  );
  return JSON.parse(content);
}

test("list_agents reports the plan limits behind each worker agent", async (t) => {
  const workspace = await workspaceWithAgents();
  // A Claude subscription: the member's OAuth token makes the usage endpoint answer.
  await secrets.setUserModelSecret(workspace.userId, "CLAUDE_CODE_OAUTH_TOKEN", {
    value: `sk-ant-oat01-${randomUUID()}`,
  });

  const realFetch = globalThis.fetch;
  const requested = [];
  globalThis.fetch = async (input) => {
    const url = String(input instanceof Request ? input.url : input);
    requested.push(url);
    assert.equal(url, "https://api.anthropic.com/api/oauth/usage");
    return Response.json({
      five_hour: { utilization: 100, resets_at: "2026-11-18T17:00:00.000Z" },
      seven_day: { utilization: 42, resets_at: "2026-11-21T00:00:00.000Z" },
    });
  };
  t.after(async () => {
    globalThis.fetch = realFetch;
  });

  const listed = await listAgents(workspace);
  const claude = listed.agents.find((agent) => agent.name === "Claude worker");
  const codex = listed.agents.find((agent) => agent.name === "Codex worker");

  // The Claude agent's window is used up: its runs are refused until it resets.
  assert.equal(claude.model, "claude-sonnet-5-5");
  assert.equal(claude.limits.provider, "anthropic");
  assert.equal(claude.limits.name, "Claude");
  assert.equal(claude.limits.plan, "Claude subscription");
  assert.equal(claude.limits.state, "ok");
  assert.equal(claude.limits.limited, true);
  assert.deepEqual(
    claude.limits.windows.map((entry) => [entry.label, entry.percent]),
    [
      ["5-hour", 100],
      ["Weekly", 42],
    ]
  );
  assert.match(claude.limits.note, /^Claude's 5-hour limit is used up until 2026-11-18T17:00:00\.000Z/);

  // The member has no OpenAI secret: nothing is known about Codex's plan.
  assert.equal(codex.limits.provider, "openai");
  assert.equal(codex.limits.state, "not-configured");
  assert.equal(codex.limits.limited, false);
  assert.deepEqual(codex.limits.windows, []);
  assert.match(codex.limits.note, /ChatGPT sign-in/);

  // The usage is cached for the next call: one read, not one per agent.
  assert.equal(requested.length, 1);
  const again = await listAgents(workspace);
  assert.equal(requested.length, 1);
  assert.equal(again.agents.find((agent) => agent.name === "Claude worker").limits.limited, true);
});

after(async () => {
  if (workspaceIds.length) {
    await sql`delete from agents where workspace_id in ${sql(workspaceIds)}`;
    await sql`delete from workspaces where id in ${sql(workspaceIds)}`;
  }
  if (userIds.length) await sql`delete from users where id in ${sql(userIds)}`;
  await dbModule.closeDb();
});
