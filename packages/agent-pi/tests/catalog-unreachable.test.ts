// A pi.dev that doesn't answer (src/model-runtime.ts): the first runtime waits
// CATALOG_TIMEOUT_MS and goes on with Pi's built-in catalog; the rest don't
// wait again. Its own file, because the first runtime is once per process.
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import "../../../scripts/test-env.ts";

import { createAgent, selectModel } from "../src/index.ts";
import { CATALOG_TIMEOUT_MS, createModelRuntime } from "../src/model-runtime.ts";

test("an unreachable catalog costs one wait, and Pi's own models stay", async () => {
  process.env.PI_CODING_AGENT_DIR = await mkdtemp(path.join(tmpdir(), "apex-pi-catalog-"));
  process.env.OPENCODE_API_KEY = "sk-go";
  // Accepts the request and never answers.
  const server = createServer(() => {});
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const catalogBaseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    let started = Date.now();
    const first = await createModelRuntime({ catalogBaseUrl });
    const waited = Date.now() - started;
    assert.ok(waited >= CATALOG_TIMEOUT_MS - 250, `gave up after ${waited} ms`);
    assert.ok(waited < CATALOG_TIMEOUT_MS + 2_000, `gave up after ${waited} ms`);
    assert.equal(selectModel(first, "deepseek-v4-pro")?.provider, "opencode-go");

    started = Date.now();
    const models = await createAgent().listModels();
    assert.ok(Date.now() - started < 1_000, `the model report waited ${Date.now() - started} ms`);
    assert.ok(models.some((model) => model.id === "deepseek-v4-pro"));
  } finally {
    server.closeAllConnections();
    server.close();
    delete process.env.OPENCODE_API_KEY;
  }
});
