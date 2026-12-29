// The runtime chain with several model secrets (src/chain.ts): each is tried
// before the next runtime, and nothing is tried twice once a reply started.
import assert from "node:assert/strict";
import { test } from "node:test";

import type { Agent, AgentOutcome } from "@apex/agent";
import type { ModelSecretChoice } from "@apex/protocol/model-secrets";
import type { AssignedRuntime } from "@apex/protocol/runner";

import { runChain } from "../src/chain.ts";

const agent: Agent = { listModels: async () => [], run: async () => ({ status: "completed" }) };
const claude: AssignedRuntime = { id: "claude", name: "Claude", model: { id: "opus", name: "Opus" } };
const codex: AssignedRuntime = { id: "codex", name: "Codex", model: { id: "gpt", name: "GPT" } };
const secret = (label: string): ModelSecretChoice => ({ id: label, name: "ANTHROPIC_API_KEY", label, value: `sk-${label}` });

type Attempt = AgentOutcome | { status: "failed"; error: string; started: true };

/** Run Claude, then Codex, with what each attempt gives (`"claude/work"`; completed when missing). */
async function chain(results: Record<string, Attempt>, secrets: ModelSecretChoice[][] = [[secret("work"), secret("home")], []]) {
  const tried: string[] = [];
  const told: string[] = [];
  const outcome = await runChain([claude, codex], {
    load: async () => ({ status: "ok", agent }),
    confinement: "sandbox",
    secrets: (index) => secrets[index],
    run: async (_agent, runtime, secret) => {
      const attempt = [runtime.id, secret?.label].filter(Boolean).join("/");
      tried.push(attempt);
      const outcome = results[attempt] ?? { status: "completed" };
      return { outcome, started: "started" in outcome };
    },
    onAttempt() {},
    onSecretFallback: (_runtime, error, from, to) => void told.push(`${from.label} → ${to.label}: ${error}`),
    onFallback: (from, error, to) => void told.push(`${from.id} → ${to.id}: ${error}`),
    signal: new AbortController().signal,
    log() {},
  });
  return { outcome, tried, told };
}

test("a refused secret hands the runtime to the next one, then to the next runtime", async () => {
  assert.deepEqual(await chain({}), { outcome: { status: "completed" }, tried: ["claude/work"], told: [] });

  const used = await chain({ "claude/work": { status: "failed", error: "Limit reached" } });
  assert.deepEqual(used, {
    outcome: { status: "completed" },
    tried: ["claude/work", "claude/home"],
    told: ["work → home: Limit reached"],
  });

  const both = await chain({
    "claude/work": { status: "failed", error: "Limit reached" },
    "claude/home": { status: "failed", error: "Invalid key" },
  });
  assert.deepEqual(both.tried, ["claude/work", "claude/home", "codex"]);
  assert.deepEqual(both.outcome, { status: "completed" });
  assert.equal(both.told.at(-1), 'claude → codex: With "work": Limit reached With "home": Invalid key');
});

test("a reply that started isn't started again with another secret", async () => {
  const { outcome, tried } = await chain({ "claude/work": { status: "failed", error: "Limit reached", started: true } });
  assert.equal(outcome.status, "failed");
  assert.deepEqual(tried, ["claude/work"]);
});

test("the same error with every secret is said once", async () => {
  const failed: Attempt = { status: "failed", error: "Not installed." };
  const { outcome } = await chain({ "claude/work": failed, "claude/home": failed, codex: { status: "failed", error: "Off." } });
  assert.deepEqual(outcome, {
    status: "failed",
    error: "Primary (Claude · Opus): Not installed. Fallback 1 (Codex · GPT): Off.",
  });
});
