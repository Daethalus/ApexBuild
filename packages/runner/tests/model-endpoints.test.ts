// The user's own endpoints (src/model-endpoints.ts): reading their models, and
// what a runtime is given to call one.
import assert from "node:assert/strict";
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";

import { ENDPOINT_READER, MODEL_SERVICES } from "@apex/protocol/model-endpoints";
import type { ModelSecretChoice } from "@apex/protocol/model-secrets";

import { endpointReader, parseEndpointModels, requestEndpoint } from "../src/model-endpoints.ts";

test("each service's own names for a model's name and sizes are understood", () => {
  assert.deepEqual(
    parseEndpointModels({
      object: "list",
      data: [
        { id: "plain", object: "model" },
        { id: "or", name: "OpenRouter's", context_length: 200_000, top_provider: { max_completion_tokens: 32_000 } },
        { id: "groq", context_window: 131_072, max_completion_tokens: 8_192 },
        { id: "vllm", max_model_len: 32_768 },
        { id: "mistral", max_context_length: 256_000 },
        { id: "deepinfra", metadata: { context_length: 163_840, max_tokens: 163_840 } },
        { id: "bare", metadata: null },
        { id: "odd", name: 5, context_length: "many", max_completion_tokens: null },
        { id: "plain", name: "Twice" },
        { id: "" },
        "nothing",
      ],
    }),
    [
      { id: "plain", name: "plain" },
      { id: "or", name: "OpenRouter's", contextWindow: 200_000, maxOutputTokens: 32_000 },
      { id: "groq", name: "groq", contextWindow: 131_072, maxOutputTokens: 8_192 },
      { id: "vllm", name: "vllm", contextWindow: 32_768 },
      { id: "mistral", name: "mistral", contextWindow: 256_000 },
      { id: "deepinfra", name: "deepinfra", contextWindow: 163_840 },
      { id: "bare", name: "bare" },
      { id: "odd", name: "odd" },
    ]
  );
});

test("a bare list counts, and models that can't chat are left out", () => {
  const list = [
    { id: "chat", type: "chat", display_name: "Chat" },
    { id: "code", type: "language" },
    { id: "embed", type: "embedding" },
    { id: "draw", architecture: { output_modalities: ["image"] } },
    { id: "see", architecture: { output_modalities: ["text"] } },
  ];
  assert.deepEqual(parseEndpointModels(list)?.map(({ name }) => name), ["Chat", "code", "see"]);
  for (const body of [undefined, null, "<html>", { error: "no" }, { data: {} }]) assert.equal(parseEndpointModels(body), null);
});

test("a model's efforts are read where the service lists them", () => {
  const efforts = (reasoning_options: unknown) => parseEndpointModels([{ id: "m", reasoning_options }])?.[0].efforts;
  // As Vercel's AI Gateway says it.
  assert.deepEqual(efforts([{ type: "toggle" }, { type: "effort", values: ["max", "none", "low", "low", "turbo"] }]), ["none", "low", "max"]);
  for (const none of [undefined, "high", [], [{ type: "toggle" }], [{ type: "effort" }], [{ type: "effort", values: ["turbo", 3] }], [null]]) {
    assert.equal(efforts(none), undefined);
  }
});

test("a model is listed with the APIs it is on, and not at all when an agent has none of them", () => {
  // As Command Code says it.
  const on = (id: string, supported_endpoints: unknown) => ({ id, supported_endpoints });
  assert.deepEqual(
    parseEndpointModels([
      on("both", ["/chat/completions", "/responses", "/messages"]),
      on("chat", ["/chat/completions"]),
      on("responses", ["/v1/responses"]),
      on("claude", ["/messages"]),
      on("decisions", ["/systemone"]),
      // Another service's words for something else say nothing.
      on("words", ["openai", "anthropic"]),
      on("none", []),
    ]),
    [
      { id: "both", name: "both" },
      { id: "chat", name: "chat", apis: ["chat-completions"] },
      { id: "responses", name: "responses", apis: ["responses"] },
      { id: "words", name: "words" },
      { id: "none", name: "none" },
    ]
  );
});

/** Read one endpoint, twice, at a server that answers with `listener`. */
async function read(listener: RequestListener, apiKey = "sk-own-key", path = "/v1") {
  const seen: { url?: string; authorization?: string }[] = [];
  const server = createServer((req, res) => {
    seen.push({ url: req.url, authorization: req.headers.authorization });
    listener(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`;
  try {
    const reader = endpointReader([{ id: "secret-1", baseUrl, apiKey }]);
    const [report] = await reader();
    assert.deepEqual(await reader(), [report]);
    assert.deepEqual([report.id, report.baseUrl, report.reader], ["secret-1", baseUrl, ENDPOINT_READER]);
    return { report, seen };
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

const json = (status: number, body: unknown): RequestListener => (_req, res) =>
  void res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));

test("models are read with the key, and kept for the next minutes' reports", async () => {
  const { report, seen } = await read(json(200, { data: [{ id: "m" }] }));
  assert.deepEqual("models" in report && report.models, [{ id: "m", name: "m" }]);
  assert.deepEqual(seen, [{ url: "/v1/models", authorization: "Bearer sk-own-key" }]);
  assert.deepEqual((await read(json(200, [{ id: "m" }]), "")).seen, [{ url: "/v1/models", authorization: undefined }]);
});

test("why there are no models is told, and asked again the next time", async () => {
  const errorOf = async (...args: Parameters<typeof read>) => {
    const { report, seen } = await read(...args);
    assert.equal(seen.length, 2);
    return "error" in report ? report.error : "";
  };
  assert.equal(await errorOf(json(401, {})), "The service refused the key (401).");
  assert.equal(await errorOf(json(401, {}), ""), "The service wants a key (401).");
  assert.match(await errorOf(json(404, {}), "k", ""), /^http:\S+\/models answered 404\. Check the base URL\.$/);
  assert.match(await errorOf((_req, res) => void res.end("<html>Welcome</html>")), /didn't answer with a list of models/);
  assert.match(await errorOf(json(200, { data: [] })), /lists no models/);

  const [unreachable] = await endpointReader([{ id: "a", baseUrl: "http://127.0.0.1:9/v1", apiKey: "" }])();
  assert.match("error" in unreachable ? unreachable.error : "", /Couldn't reach http:\/\/127\.0\.0\.1:9\/v1\/models.*In a container/);
});

test("a runtime gets the endpoint with the secret it is tried with", () => {
  const runtime = { model: { id: "https://example.com/v1#org/m", name: "M" } };
  const secret: ModelSecretChoice = {
    id: "a",
    name: "OPENAI_COMPATIBLE_API_KEY",
    label: "Example",
    value: "sk-own",
    endpoint: { baseUrl: "https://example.com/v1", api: "responses", contextWindow: 1_000 },
  };
  assert.deepEqual(requestEndpoint(runtime, secret, "session-1"), {
    baseUrl: "https://example.com/v1",
    api: "responses",
    contextWindow: 1_000,
    apiKey: "sk-own",
    model: "org/m",
  });
  // Without one, another provider's credential must not be tried.
  const missing = requestEndpoint(runtime, undefined, "session-1");
  assert.match(missing && "error" in missing ? missing.error : "", /no secret this runtime can use for example\.com\/v1/);
  assert.equal(requestEndpoint({ model: { id: "gpt-6-sol", name: "GPT" } }, undefined, "session-1"), undefined);
});

test("Command Code gets the conversation's id, also at an address the user entered", () => {
  const { baseUrl } = MODEL_SERVICES["command-code"];
  for (const [provider, name] of [["command-code", "COMMAND_CODE_API_KEY"], [baseUrl, "OPENAI_COMPATIBLE_API_KEY"]] as const) {
    const secret: ModelSecretChoice = { id: "a", name, label: "API key", value: "key", endpoint: { baseUrl, api: "responses" } };
    assert.deepEqual(requestEndpoint({ model: { id: `${provider}#zai-org/GLM-5.3`, name: "GLM" } }, secret, "session-1"), {
      baseUrl,
      api: "responses",
      apiKey: "key",
      model: "zai-org/GLM-5.3",
      service: "Command Code",
      headers: { "CommandCode-Session-Id": "session-1" },
    });
  }
  const missing = requestEndpoint({ model: { id: "command-code#m", name: "M" } }, undefined, "session-1");
  assert.match(missing && "error" in missing ? missing.error : "", /no secret this runtime can use for Command Code/);
});

/** A server at Vercel's address, here on localhost, and what is read from it with a key. */
async function atVercel(t: TestContext, listener: RequestListener) {
  const server = createServer(listener);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const service = MODEL_SERVICES["vercel-token-pass"] as { baseUrl: string };
  const { baseUrl } = service;
  service.baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  t.after(() => {
    service.baseUrl = baseUrl;
    server.close();
    server.closeAllConnections();
  });
  const [report] = await endpointReader([{ id: "a", baseUrl: service.baseUrl, apiKey: "vck_key" }])();
  return "models" in report ? { ids: report.models.map(({ id }) => id), planOnly: report.planOnly } : report;
}

test("a key that is listed only the plan's models is told from one that is listed all", async (t) => {
  const list = (ids: string[]) => ({ data: ids.map((id) => ({ id })) });
  const all = ["zai/glm-5.3", "zai/new-fast", "a/1", "a/2", "a/3", "a/4"];
  const plan = ["zai/glm-5.3", "zai/new-fast"];
  const answers = (own: string[], open: RequestListener): RequestListener => (req, res) =>
    req.headers.authorization ? json(200, list(own))(req, res) : open(req, res);
  assert.deepEqual(await atVercel(t, answers(plan, json(200, list(all)))), { ids: plan, planOnly: true });
  assert.deepEqual(await atVercel(t, answers([...all, "team/private"], json(200, list(all)))), { ids: [...all, "team/private"], planOnly: undefined });
  // A model that one of the lists doesn't have yet says nothing.
  assert.deepEqual(await atVercel(t, answers(all.slice(1), json(200, list(all)))), { ids: all.slice(1), planOnly: undefined });
  assert.deepEqual(await atVercel(t, answers(plan, json(500, {}))), { ids: plan, planOnly: undefined }, "not known");
});

test("a key for a plan's models only, which can't list them all, still gets the list", async (t) => {
  const keyed: RequestListener = (req, res) =>
    json(req.headers.authorization ? 403 : 200, { data: [{ id: "zai/glm-5.3" }] })(req, res);
  assert.match(JSON.stringify((await read(keyed)).report), /refused the key \(403\)/, "but at no other service");

  const server = createServer(keyed);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const service = MODEL_SERVICES["vercel-token-pass"] as { baseUrl: string };
  const { baseUrl } = service;
  service.baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  t.after(() => {
    service.baseUrl = baseUrl;
    server.close();
    server.closeAllConnections();
  });
  const [report] = await endpointReader([{ id: "a", baseUrl: service.baseUrl, apiKey: "vck_scoped" }])();
  assert.deepEqual("models" in report && report.models, [{ id: "zai/glm-5.3", name: "zai/glm-5.3" }]);
});
