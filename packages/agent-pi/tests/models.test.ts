// Which models Pi offers and runs with, given the credentials a runner has.
// `OPENCODE_API_KEY` is the OpenCode Go key here, though Pi also reads it for
// OpenCode Zen, which bills pay-as-you-go credits.
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { ModelRuntime } from "@earendil-works/pi-coding-agent";

import "./offline.ts";
import { createAgent, selectModel } from "../src/index.ts";

/** An empty Pi home, so the machine's own Pi login can't change the answer. */
async function piHome(auth?: object) {
  const dir = await mkdtemp(path.join(tmpdir(), "apex-pi-models-"));
  if (auth) await writeFile(path.join(dir, "auth.json"), JSON.stringify(auth));
  process.env.PI_CODING_AGENT_DIR = dir;
}

test("the OpenCode key offers OpenCode Go's models, not Zen's", async () => {
  await piHome();
  process.env.OPENCODE_API_KEY = "sk-go";
  try {
    const models = await createAgent().listModels();
    assert.equal(models.find((m) => m.id === "deepseek-v4.1-flash")?.provider, "opencode-go");
    const ids = models.map((model) => model.id);
    assert.ok(ids.includes("deepseek-v4.1-flash"));
    assert.ok(!ids.includes("claude-fable-5-2"), "Zen-only models are left out");

    const runtime = await ModelRuntime.create({ modelsPath: null });
    assert.equal(selectModel(runtime, "deepseek-v4.1-flash")?.provider, "opencode-go");
    assert.notEqual(selectModel(runtime, "claude-fable-5-2")?.provider, "opencode");
  } finally {
    delete process.env.OPENCODE_API_KEY;
  }
});

test("a Pi login to OpenCode Zen still offers Zen's models", async () => {
  await piHome({ opencode: { type: "api_key", key: "sk-zen" } });
  const ids = (await createAgent().listModels()).map((model) => model.id);
  assert.ok(ids.includes("claude-fable-5-2"));
});
