import assert from "node:assert/strict";
import { test } from "node:test";

import { describeError } from "../src/index.ts";
import { codexInstalled, listModels, parseGoModels, selectProvider } from "../src/catalog.ts";

const cleanEnv = () => {
  delete process.env.OPENAI_API_KEY;
  delete process.env.CODEX_API_KEY;
  delete process.env.CODEX_AUTH_JSON;
  delete process.env.CODEX_ACCESS_TOKEN;
  delete process.env.OPENCODE_API_KEY;
  delete process.env.APEX_CODEX_GO_MODELS_URL;
  process.env.CODEX_HOME = "/nonexistent-codex-home-for-tests";
};

test("parses Go's model list: chat models, reasoning levels and context windows", () => {
  const models = parseGoModels({
    object: "list",
    data: [
      {
        id: "kimi-k3",
        name: "Kimi K3",
        type: "chat",
        limit: { context: 262144 },
        capabilities: { reasoning: { supported: true, effort: ["low", "medium", "high"] } },
      },
      { id: "glm-5.3", type: "chat", capabilities: { reasoning: { supported: false } } },
      { id: "embed-x", type: "embedding" },
      { id: "deepseek-v4.1-flash-free", type: "chat" },
      { name: "no id", type: "chat" },
    ],
  });
  assert.deepEqual(
    models.map((model) => [model.id, model.levels, model.context]),
    [
      ["kimi-k3", ["low", "medium", "high"], 262144],
      ["glm-5.3", [], undefined],
    ]
  );
});

test("sends a model to OpenAI when it can, and to Go for the models only Go lists", async () => {
  cleanEnv();
  assert.equal(await selectProvider("gpt-6.3-astra"), undefined, "no credentials at all");

  process.env.OPENAI_API_KEY = "sk-test";
  assert.deepEqual(await selectProvider("gpt-6.3-astra"), { id: "openai" });

  process.env.OPENCODE_API_KEY = "sk-go";
  // The fake models endpoint lists the Go catalog; a shared id stays on OpenAI.
  assert.deepEqual(await selectProvider("gpt-6.3-astra"), { id: "openai" });
  // A model only Go lists goes to Go, with the context window it reports.
  process.env.APEX_CODEX_GO_MODELS_URL = "http://127.0.0.1:1/v1/models";
  assert.deepEqual(await selectProvider("kimi-k3"), { id: "opencode-go" });

  // Go alone serves an OpenAI id too: Console translates it.
  delete process.env.OPENAI_API_KEY;
  assert.deepEqual(await selectProvider("gpt-6.3-astra"), { id: "opencode-go" });
  cleanEnv();
});

test("points a missing credential and a rate limit at what to do", () => {
  assert.match(
    describeError("Not logged in. Run `codex login` or set CODEX_API_KEY."),
    /Settings → Model secrets/
  );
  assert.match(describeError("HTTP 429 Too Many Requests"), /rate limiting or out of quota/);
  assert.match(
    describeError('{"type":"error","error":{"type":"EntitlementError","message":"OpenCode Go subscription required."}}'),
    /no Go subscription/
  );
  assert.equal(describeError("Something else broke."), "Something else broke.");
});

test("lists each model under the provider that runs it", async () => {
  cleanEnv();
  process.env.OPENAI_API_KEY = "sk-test";
  process.env.OPENCODE_API_KEY = "sk-go";
  // An unreachable endpoint: Go's fallback list stands in for its catalog.
  process.env.APEX_CODEX_GO_MODELS_URL = "http://127.0.0.1:1/v1/models";
  try {
    const models = await listModels();
    if (!models.length) return; // Codex isn't installed for this platform.
    const providerOf = (id: string) => models.find((model) => model.id === id)?.provider;
    assert.equal(providerOf("gpt-6.3-astra"), "openai");
    assert.equal(providerOf("kimi-k3"), "opencode-go");
    for (const model of models) {
      assert.equal(model.provider, (await selectProvider(model.id))?.id, model.id);
    }
  } finally {
    cleanEnv();
  }
});

test("APEX_CODEX_PATH replaces the binary in node_modules", (t) => {
  t.after(() => delete process.env.APEX_CODEX_PATH);
  process.env.APEX_CODEX_PATH = process.execPath;
  assert.equal(codexInstalled(), true);
  process.env.APEX_CODEX_PATH = "/nonexistent/codex";
  assert.equal(codexInstalled(), false);
});
