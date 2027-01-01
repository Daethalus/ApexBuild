// A run at one of the user's own OpenAI-compatible endpoints: the real Codex
// binary against a server on localhost. Skipped where the binary isn't
// installed for the platform.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import "../../../scripts/test-env.ts";

import type { AgentOutcome, RequestEndpoint } from "@apex/agent";

import { codexInstalled } from "../src/catalog.ts";
import { createAgent } from "../src/index.ts";
import { fakeResponses, type Scenario } from "./fake-responses.ts";

const options = { skip: !codexInstalled() && "The Codex binary isn't installed for this platform.", timeout: 90_000 };

let workdir: string;
before(async () => {
  workdir = await mkdtemp(path.join(tmpdir(), "apex-codex-endpoint-"));
  // The user's other keys, which this run has no business with.
  process.env.OPENAI_API_KEY = "canary-openai";
  process.env.OPENCODE_API_KEY = "canary-opencode";
});
after(() => rm(workdir, { recursive: true, force: true }));

const at = (baseUrl: string, more: Partial<RequestEndpoint> = {}): RequestEndpoint => ({
  baseUrl,
  api: "responses",
  apiKey: "canary-endpoint-key",
  model: "org/some-model",
  ...more,
});
// An id OpenAI has too: the endpoint decides, not the catalog.
const model = (endpoint: RequestEndpoint) => ({ id: `${endpoint.baseUrl}#${endpoint.model}`, name: "Some model" });

async function run(endpoint: RequestEndpoint, thinking?: string): Promise<{ outcome: AgentOutcome; text: string; outputs: string[] }> {
  let text = "";
  const outputs: string[] = [];
  const outcome = await createAgent().run(
    {
      prompt: "Go",
      history: [],
      instructions: "You are a test agent.",
      environment: "",
      model: model(endpoint),
      credential: "OPENAI_COMPATIBLE_API_KEY",
      endpoint,
      ...(thinking && { thinking }),
      tools: [],
      builtinSubagents: false,
      confinement: "sandbox",
    },
    {
      reply: {
        beginThinking() {},
        thinking() {},
        beginText() {},
        text: (delta) => void (text += delta),
        tool() {},
        toolResult: (_id, output) => void outputs.push(output),
      },
      progress() {},
      workdir,
      signal: AbortSignal.timeout(80_000),
      log() {},
    }
  );
  return { outcome, text, outputs };
}

async function withFake<T>(scenario: Scenario, use: (fake: Awaited<ReturnType<typeof fakeResponses>>) => Promise<T>) {
  const fake = await fakeResponses(scenario);
  try {
    return await use(fake);
  } finally {
    await fake.close();
  }
}

test("requests go to the endpoint, for its own model and with its key", options, () =>
  withFake({ kind: "text", text: "Hello from the endpoint." }, async (fake) => {
    const endpoint = at(fake.baseUrl, { model: "gpt-6-sol", contextWindow: 64_000 });
    const { outcome, text } = await run(endpoint);
    assert.deepEqual(outcome, { status: "completed" });
    assert.equal(text, "Hello from the endpoint.");
    assert.equal(fake.requests.length, 1);
    assert.equal(fake.requests[0].body.model, "gpt-6-sol");
    assert.equal(fake.requests[0].authorization, "Bearer canary-endpoint-key");
  })
);

test("a chosen effort is asked for, and nothing without one", options, async () => {
  const efforts: RequestEndpoint["efforts"] = ["none", "low", "max"];
  await Promise.all(
    ([["low", "low"], ["max", "max"], ["none", "none"], [undefined, undefined], ["high", undefined]] as const).map(([level, sent]) =>
      withFake({ kind: "text", text: "Hello." }, async (fake) => {
        assert.deepEqual((await run(at(fake.baseUrl, { efforts }), level)).outcome, { status: "completed" });
        assert.equal((fake.requests[0].body.reasoning as { effort?: string } | null | undefined)?.effort, sent, `${level}`);
      })
    )
  );
});

test("a service without keys gets none, not another provider's", options, () =>
  withFake({ kind: "text", text: "Hello." }, async (fake) => {
    assert.deepEqual((await run(at(fake.baseUrl, { apiKey: "" }))).outcome, { status: "completed" });
    assert.equal(fake.requests[0].authorization, undefined);
  })
);

test("a service's own headers go with every request", options, () =>
  withFake({ kind: "tool", command: "echo one", answer: "Done." }, async (fake) => {
    const headers = { "X-Some-Session": "session-1" };
    assert.deepEqual((await run(at(fake.baseUrl, { service: "Some Service", headers }))).outcome, { status: "completed" });
    assert.deepEqual(fake.requests.map(({ headers }) => headers["x-some-session"]), ["session-1", "session-1"]);
  })
);

test("commands don't see the key", { ...options, skip: options.skip || process.platform === "win32" }, () =>
  withFake({ kind: "tool", command: "env; echo checked", answer: "Done." }, async (fake) => {
    const { outcome, outputs } = await run(at(fake.baseUrl));
    assert.deepEqual(outcome, { status: "completed" });
    assert.match(outputs.join("\n"), /checked/);
    assert.doesNotMatch(outputs.join("\n"), /canary|OPENAI_COMPATIBLE/);
  })
);

test("a title is asked for at the same endpoint", options, () =>
  withFake({ kind: "text", text: "A good title" }, async (fake) => {
    const endpoint = at(fake.baseUrl);
    const title = await createAgent().complete!(
      { instructions: "Name it.", prompt: "Go", model: model(endpoint), maxTokens: 100, endpoint },
      { signal: AbortSignal.timeout(80_000), log() {} }
    );
    assert.equal(title, "A good title");
    assert.equal(fake.requests[0].body.model, "org/some-model");
  })
);

test("an endpoint that refuses says where to look", options, async () => {
  for (const [status, advice, service] of [
    [401, /Check the key for http:\/\/127\.0\.0\.1:\d+\/v1 in Settings/],
    [404, /doesn't speak the Responses API.*choose Chat Completions.*with Pi/],
    [403, /Check your Some Service plan, and its key in Settings/, "Some Service"],
    [404, /Some Service may no longer have "org\/some-model"/, "Some Service"],
  ] as const) {
    const server = createServer((_req, res) => void res.writeHead(status, { "content-type": "application/json" }).end('{"error":{"message":"No."}}'));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { outcome } = await run(at(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, { service }));
      assert.equal(outcome.status, "failed");
      assert.match(outcome.status === "failed" ? outcome.error : "", advice);
    } finally {
      server.close();
    }
  }
});
