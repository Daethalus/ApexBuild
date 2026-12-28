// pi.dev's catalog reaches the models Pi lists and runs (src/model-runtime.ts):
// the first runtime in a process asks for it, the others reuse the answer. A
// local server stands in for pi.dev.
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import "../../../scripts/test-env.ts";

import { OPENCODE_GO_MODELS } from "@earendil-works/pi-ai/providers/opencode-go.models";

import { createAgent, selectModel } from "../src/index.ts";
import { createModelRuntime } from "../src/model-runtime.ts";

test("a model pi.dev adds is listed and runs, and each provider is asked once", async () => {
  process.env.PI_CODING_AGENT_DIR = await mkdtemp(path.join(tmpdir(), "apex-pi-catalog-"));
  process.env.OPENCODE_API_KEY = "sk-go";
  const builtIn = Object.values(OPENCODE_GO_MODELS).find((model) => model.id === "deepseek-v4-pro");
  assert.ok(builtIn);

  const requests: string[] = [];
  const server = createServer((req, res) => {
    const provider = new URL(req.url ?? "/", "http://catalog").pathname.split("/").pop() ?? "";
    requests.push(provider);
    if (provider !== "opencode-go") {
      res.writeHead(404).end();
      return;
    }
    // Newer than the model data shipped with Pi, or Pi ignores it.
    res.writeHead(200, { "content-type": "application/json", "last-modified": new Date().toUTCString() });
    res.end(JSON.stringify([{ ...builtIn, id: "apex-new-model", name: "Apex New Model" }]));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const catalogBaseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    // A run's runtime and the model report start together: the report waits
    // for the first runtime's answer instead of asking again.
    const [runtime, models] = await Promise.all([
      createModelRuntime({ catalogBaseUrl }),
      createAgent().listModels(),
    ]);
    assert.equal(selectModel(runtime, "apex-new-model")?.provider, "opencode-go");
    assert.equal(models.find((model) => model.id === "apex-new-model")?.name, "Apex New Model");
    assert.ok(models.some((model) => model.id === "deepseek-v4-pro"), "Pi's own models stay");

    const later = await createModelRuntime();
    assert.equal(selectModel(later, "apex-new-model")?.provider, "opencode-go");
    assert.ok(requests.includes("opencode-go"));
    assert.equal(new Set(requests).size, requests.length, `one request per provider: ${requests.join(", ")}`);
  } finally {
    server.close();
    delete process.env.OPENCODE_API_KEY;
  }
});
