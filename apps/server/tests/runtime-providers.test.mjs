import "./helpers/env.ts";
import assert from "node:assert/strict";
import { test } from "node:test";

// Which provider the catalog gives a model a runner reported without one
// (runners older than `RuntimeModel.provider`). Needs `tsx` for the app's
// `@/` imports; no database:
//
//   node --import tsx --test tests/runtime-providers.test.mjs
import { reportedProvider } from "../src/server/runtimes.ts";

const model = (id, provider) => ({ id, name: id, ...(provider && { provider }) });

test("a reported provider is kept", () => {
  assert.equal(reportedProvider("pi-coding-agent", model("kimi-k3", "moonshotai")), "moonshotai");
  assert.equal(reportedProvider("codex-sdk", model("gpt-6.3-astra", "opencode-go")), "opencode-go");
});

test("a missing provider follows each runtime's rule", () => {
  assert.equal(reportedProvider("claude-agent-sdk", model("claude-opus-5-5")), "anthropic");

  assert.equal(reportedProvider("codex-sdk", model("gpt-6.3-astra")), "openai");
  assert.equal(reportedProvider("codex-sdk", model("kimi-k3")), "opencode-go");

  assert.equal(reportedProvider("pi-coding-agent", model("claude-sonnet-5-5")), "anthropic");
  assert.equal(reportedProvider("pi-coding-agent", model("gpt-5.5")), "openai");
  assert.equal(reportedProvider("pi-coding-agent", model("deepseek-v4.1-flash")), "opencode-go");

  assert.equal(reportedProvider("scripted", model("scripted")), undefined);
});
