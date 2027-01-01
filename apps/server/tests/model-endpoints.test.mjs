// A user's own OpenAI-compatible endpoints (docs/architecture.md §5.8), from the
// settings API to a reply: a service on localhost stands in for the user's, the
// server's own worker reads its models and runs an agent on one, all of it in
// real runner processes.
import "./helpers/env.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { after, before, test } from "node:test";

import { MODEL_SERVICES } from "@apex/protocol/model-endpoints";

import { startTestServer } from "./helpers/server.mjs";
import { sql } from "./helpers/sql.mjs";

// The checkout's runner, so the built-in worker starts.
delete process.env.APEX_RUNNER_ENTRY;
const { baseUrl } = await startTestServer();

const KEY = "sk-own-service-key-0001";
const requests = [];
/** The models of a service ApexBuild knows, as Command Code lists them. */
const NAMED_MODELS = [
  { id: "claude", supported_endpoints: ["/messages"] },
  { id: "zai/glm-5.3", name: "GLM 5.3", supported_endpoints: ["/chat/completions", "/responses"], reasoning_options: [{ type: "effort", values: ["none", "high"] }] },
  { id: "chat-only", name: "Chat only", supported_endpoints: ["/chat/completions"] },
];
/**
 * Speaks both APIs at `/v1`, for `KEY`; at `/open/v1` it wants none, and at
 * `/named/v1` it wants the session's id too and has each model on its own APIs.
 */
const service = createServer((req, res) => {
  let raw = "";
  req.on("data", (chunk) => (raw += chunk));
  req.on("end", () => {
    const { authorization, "commandcode-session-id": session } = req.headers;
    const body = raw ? JSON.parse(raw) : undefined;
    requests.push({ url: req.url, authorization, session, body });
    const json = (status, value) =>
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
    if (!req.url.startsWith("/open/") && authorization !== `Bearer ${KEY}`) return json(401, { error: { message: "Bad key" } });
    if (req.url === "/named/v1/models") return json(200, { data: NAMED_MODELS });
    if (req.url.startsWith("/named/")) {
      const api = req.url.slice("/named/v1".length);
      if (!session) return json(400, { error: { message: "session_id_required" } });
      if (!NAMED_MODELS.find(({ id }) => id === body.model)?.supported_endpoints.includes(api)) {
        return json(400, { error: { message: `${body.model} isn't on ${api}` } });
      }
    }
    if (req.url.endsWith("/v1/models")) {
      return json(200, {
        data: [{ id: "org/small", name: "Small", context_length: 32_000 }, { id: "org/large" }, { id: "embed", type: "embedding" }],
      });
    }
    if (req.url.endsWith("/v1/responses")) {
      const text = `Response from ${body.model}. ${KEY}`;
      const item = { id: "m", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] };
      const usage = { input_tokens: 10, input_tokens_details: { cached_tokens: 0 }, output_tokens: 5, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 15 };
      const response = { id: "r", object: "response", status: "completed", model: body.model, output: [item], usage };
      const at = { item_id: "m", output_index: 0, content_index: 0 };
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const event of [
        { type: "response.created", response: { ...response, status: "in_progress", output: [], usage: null } },
        { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
        { type: "response.content_part.added", ...at, part: { type: "output_text", text: "", annotations: [] } },
        { type: "response.output_text.delta", ...at, delta: text },
        { type: "response.output_item.done", output_index: 0, item },
        { type: "response.completed", response },
      ]) {
        res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      }
      return res.end();
    }
    if (!req.url.endsWith("/v1/chat/completions")) return json(404, { error: { message: "No such API" } });
    const chunk = (delta, finish_reason = null) => ({ id: "c", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason }] });
    res.writeHead(200, { "content-type": "text/event-stream" });
    // What an agent repeats of the key is masked.
    for (const part of [chunk({ role: "assistant", content: `Hello from ${body.model}. ${KEY}` }), chunk({}, "stop")]) {
      res.write(`data: ${JSON.stringify(part)}\n\n`);
    }
    res.end("data: [DONE]\n\n");
  });
});
let origin;
before(async () => {
  await new Promise((resolve) => service.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${service.address().port}`;
});
after(() => service.close());

/** An account, and requests as it. */
async function signUp() {
  let cookie = "";
  const api = async (path, { method = "GET", body, status = 200 } = {}) => {
    const response = await fetch(`${baseUrl}/api${path}`, {
      method,
      headers: { "Content-Type": "application/json", Cookie: cookie },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    assert.equal(response.status, status, `${method} ${path}: ${text.slice(0, 500)}`);
    if (path === "/auth/register") cookie = response.headers.getSetCookie()[0].split(";")[0];
    return text ? JSON.parse(text) : undefined;
  };
  const email = `endpoints-${randomUUID()}@example.com`;
  await api("/auth/register", { method: "POST", body: { email, password: "test-password-123", name: "Ada" }, status: 201 });
  const add = async (baseUrl, { api: speaks = "chat-completions", value = KEY, label, status = 201 } = {}) =>
    api("/account/model-secrets", {
      method: "POST",
      body: { name: "OPENAI_COMPATIBLE_API_KEY", value, label, endpoint: { baseUrl, api: speaks } },
      status,
    });
  const secrets = async () => (await api("/account/model-secrets")).secrets;
  /** The ids of the models at endpoints, by runtime. */
  const offered = async () =>
    Object.fromEntries(
      (await api("/runtimes")).runtimes.map(({ id, models }) => [id, models.filter((m) => m.provider?.startsWith("http")).map((m) => m.id)])
    );
  return { api, add, secrets, offered };
}

async function waitFor(label, fn, timeout = 60_000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/** The endpoint of secret `id` once `done` holds for it. */
const endpointWhen = (label, { secrets }, id, done) =>
  waitFor(label, async () => {
    const { endpoint } = (await secrets()).find((secret) => secret.id === id);
    return done(endpoint) && endpoint;
  });

/** The ended run of an agent of `ada`'s on `runtime` and `model`, and its session as JSON. */
async function runAgent(ada, workspace, runtime, model, thinking) {
  const { agent } = await ada.api(`/workspaces/${workspace.slug}/agents`, {
    method: "POST",
    body: { name: `Own ${runtime} ${model.split("#")[1]}`, role: "manager", isDefault: true, instructions: "Be brief.", runtimes: [{ runtime, model, thinking }] },
    status: 201,
  });
  assert.deepEqual(agent.issues, []);
  const { session } = await ada.api("/sessions", { method: "POST", body: { workspace: workspace.slug, title: "Own" }, status: 201 });
  await ada.api(`/sessions/${session.id}/runs`, { method: "POST", body: { message: "Hello" }, status: 202 });
  const run = await waitFor("the reply", async () => {
    const [run] = await sql`select status, error, model_secret_id, assignment from runs where session_id = ${session.id}`;
    return ["completed", "failed"].includes(run?.status) && run;
  });
  return { run, sessionId: session.id, reply: JSON.stringify((await ada.api(`/sessions/${session.id}`)).session) };
}

test("an endpoint's models are read, offered to its owner and run by Pi", { timeout: 180_000 }, async () => {
  const ada = await signUp();
  const { secret } = await ada.add(`${origin}/v1/`);
  assert.equal(secret.label, new URL(origin).host);
  assert.equal(secret.hint, KEY.slice(-4));
  assert.deepEqual(secret.endpoint, { baseUrl: `${origin}/v1`, api: "chat-completions", models: null, error: null });

  const read = await endpointWhen("the models", ada, secret.id, ({ models }) => models !== null);
  assert.deepEqual(read, { baseUrl: `${origin}/v1`, api: "chat-completions", models: 2, error: null });
  // Codex can't speak Chat Completions.
  const ids = [`${origin}/v1#org/small`, `${origin}/v1#org/large`];
  assert.deepEqual(await ada.offered(), { "claude-agent-sdk": [], "codex-sdk": [], "pi-coding-agent": ids, scripted: [] });
  const bob = await signUp();
  assert.deepEqual((await bob.offered())["pi-coding-agent"], [], "nobody else sees them");

  const { workspace } = await ada.api("/workspaces", { method: "POST", body: { name: "Endpoints" }, status: 201 });
  const { run: ended, reply } = await runAgent(ada, workspace, "pi-coding-agent", ids[0]);
  assert.equal(ended.status, "completed", ended.error);
  assert.equal(ended.model_secret_id, secret.id);
  assert.ok(!JSON.stringify(ended.assignment).includes(KEY));
  assert.match(reply, /Hello from org\/small\. \*\*\*/);
  const sent = requests.find(({ url, body }) => url === "/v1/chat/completions" && body.messages.some(({ role }) => role === "system"));
  assert.equal(sent.authorization, `Bearer ${KEY}`);

  // Gone with the secret, for the agent too.
  await ada.api(`/account/model-secrets/${secret.id}`, { method: "DELETE", status: 204 });
  assert.deepEqual((await ada.offered())["pi-coding-agent"], []);
  const [{ issues }] = (await ada.api(`/workspaces/${workspace.slug}/agents`)).agents;
  assert.match(issues[0].message, /no longer offers model/);
});

test("Codex and Pi run on an endpoint with the Responses API", { timeout: 180_000 }, async (t) => {
  const ada = await signUp();
  const { secret } = await ada.add(`${origin}/v1`, { api: "responses" });
  await endpointWhen("the models", ada, secret.id, ({ models }) => models === 2);
  const { workspace } = await ada.api("/workspaces", { method: "POST", body: { name: "Responses" }, status: 201 });
  for (const runtime of ["codex-sdk", "pi-coding-agent"]) {
    const before = requests.length;
    const { run, reply } = await runAgent(ada, workspace, runtime, `${origin}/v1#org/large`);
    // Directly on this machine Codex needs its own sandbox, which not every machine allows.
    if (runtime === "codex-sdk" && run.status === "failed" && /sandbox/.test(run.error)) {
      t.diagnostic(`Codex wasn't tried: ${run.error}`);
      continue;
    }
    assert.equal(run.status, "completed", `${runtime}: ${run.error}`);
    assert.equal(run.model_secret_id, secret.id);
    assert.match(reply, /Response from org\/large\. \*\*\*/);
    assert.ok(!reply.includes(KEY));
    const asked = requests.slice(before).filter(({ url }) => url === "/v1/responses");
    assert.ok(asked.length > 0 && asked.every(({ authorization }) => authorization === `Bearer ${KEY}`), runtime);
  }
});

test("why models can't be read is told, and changing the endpoint reads them anew", { timeout: 180_000 }, async () => {
  const ada = await signUp();
  const path = async (id) => `/account/model-secrets/${id}`;
  const { secret } = await ada.add(`${origin}/v1`, { value: "sk-wrong-key", api: "responses" });
  const failed = await endpointWhen("the refusal", ada, secret.id, ({ error }) => error);
  assert.match(failed.error, /refused the key \(401\)/);

  const patch = async (body, status = 200) => ada.api(await path(secret.id), { method: "PATCH", body, status });
  const changed = await patch({ value: KEY });
  assert.deepEqual([changed.secret.endpoint.models, changed.secret.endpoint.error], [null, null]);
  await endpointWhen("the models", ada, secret.id, ({ models }) => models === 2);
  assert.equal((await ada.offered())["codex-sdk"].length, 2, "Codex speaks the Responses API");

  // The other API: the same models, for Pi only.
  await patch({ endpoint: { baseUrl: `${origin}/v1`, api: "chat-completions" } });
  assert.deepEqual(Object.values(await ada.offered()).map(({ length }) => length), [0, 0, 2, 0]);

  // A stored key can't be read back by sending it somewhere else.
  const elsewhere = { baseUrl: `${origin}/open/v1`, api: "chat-completions" };
  assert.match((await patch({ endpoint: elsewhere }, 400)).error, /Enter the key again/);
  assert.equal((await ada.secrets())[0].endpoint.baseUrl, `${origin}/v1`);
  assert.equal((await patch({ endpoint: elsewhere, value: "" })).secret.hint, "");
  await endpointWhen("the models", ada, secret.id, ({ models }) => models === 2);
  assert.equal(requests.findLast(({ url }) => url === "/open/v1/models").authorization, undefined);
  // Without a key there is nothing to protect.
  await patch({ endpoint: { baseUrl: `${origin}/open/v1/other`, api: "chat-completions" } });
});

test("what isn't an endpoint is refused, and one key may be for two", async () => {
  const ada = await signUp();
  for (const url of ["example.com/v1", "https://example.com/v1/chat/completions", "https://a:b@example.com/v1", undefined]) {
    await ada.add(url, { status: 400 });
  }
  await ada.add("https://example.com/v1", { api: "soap", status: 400 });
  const post = (body) => ada.api("/account/model-secrets", { method: "POST", body, status: 400 });
  await post({ name: "OPENAI_COMPATIBLE_API_KEY", value: KEY });
  await post({ name: "OPENAI_API_KEY", value: KEY, endpoint: { baseUrl: "https://example.com/v1", api: "responses" } });
  await post({ name: "OPENAI_API_KEY", value: "" });

  await ada.add("https://one.example.com/v1");
  await ada.add("https://two.example.com/v1");
  await ada.add("https://one.example.com/v1", { value: "sk-another-key" });
  assert.match((await ada.add("https://one.example.com/v1/", { status: 409 })).error, /already added this one/);
  assert.deepEqual((await ada.secrets()).map(({ label }) => label), ["one.example.com", "two.example.com", "one.example.com 2"]);
});

test("a known service needs only a key, and is a provider by name", { timeout: 240_000 }, async (t) => {
  // The services' real addresses, here on localhost.
  const addresses = Object.values(MODEL_SERVICES).map((service) => [service, service.baseUrl]);
  for (const [service] of addresses) service.baseUrl = `${origin}/named/v1`;
  t.after(() => addresses.forEach(([service, address]) => (service.baseUrl = address)));

  const ada = await signUp();
  const add = (body, status = 201) => ada.api("/account/model-secrets", { method: "POST", body: { value: KEY, ...body }, status });
  const { secret } = await add({ name: "COMMAND_CODE_API_KEY" });
  assert.equal(secret.label, "API key");
  assert.deepEqual([secret.endpoint.models, secret.endpoint.error], [null, null]);
  await add({ name: "COMMAND_CODE_API_KEY" }, 409);
  await add({ name: "COMMAND_CODE_API_KEY", value: "" }, 400);
  await add({ name: "COMMAND_CODE_API_KEY", value: "other", endpoint: { baseUrl: "https://example.com/v1", api: "responses" } }, 400);
  const { secret: pass } = await add({ name: "VERCEL_TOKEN_PASS_API_KEY" });

  await endpointWhen("Command Code's models", ada, secret.id, ({ models }) => models === 2);
  await endpointWhen("the pass's models only", ada, pass.id, ({ models }) => models === 1);
  const offered = Object.fromEntries(
    (await ada.api("/runtimes")).runtimes.map(({ id, models }) => [
      id,
      models.filter(({ provider }) => Object.hasOwn(MODEL_SERVICES, provider ?? "")).map((model) => model.id),
    ])
  );
  assert.deepEqual(offered, {
    "claude-agent-sdk": [],
    "codex-sdk": ["command-code#zai/glm-5.3", "vercel-token-pass#zai/glm-5.3"],
    "pi-coding-agent": ["command-code#zai/glm-5.3", "command-code#chat-only", "vercel-token-pass#zai/glm-5.3"],
    scripted: [],
  });

  const { runtimes } = await ada.api("/runtimes");
  const thinking = (runtime, model) => runtimes.find(({ id }) => id === runtime).models.find(({ id }) => id === `command-code#${model}`).thinking;
  assert.deepEqual(thinking("codex-sdk", "zai/glm-5.3"), { kind: "effort", levels: ["none", "high"] });
  assert.deepEqual(thinking("pi-coding-agent", "zai/glm-5.3"), { kind: "thinking", levels: ["off", "high"] });
  assert.equal(thinking("pi-coding-agent", "chat-only"), undefined);

  const { workspace } = await ada.api("/workspaces", { method: "POST", body: { name: "Named" }, status: 201 });
  for (const [runtime, model, api, answer] of [
    ["pi-coding-agent", "zai/glm-5.3", "/responses", /Response from zai\/glm-5\.3\. \*\*\*/],
    ["pi-coding-agent", "chat-only", "/chat/completions", /Hello from chat-only\. \*\*\*/],
    ["codex-sdk", "zai/glm-5.3", "/responses", /Response from zai\/glm-5\.3\. \*\*\*/],
  ]) {
    const before = requests.length;
    const { run, sessionId, reply } = await runAgent(ada, workspace, runtime, `command-code#${model}`, model === "chat-only" ? undefined : "high");
    if (runtime === "codex-sdk" && run.status === "failed" && /sandbox/.test(run.error)) {
      t.diagnostic(`Codex wasn't tried: ${run.error}`);
      continue;
    }
    assert.equal(run.status, "completed", `${runtime} ${model}: ${run.error}`);
    assert.equal(run.model_secret_id, secret.id);
    assert.match(reply, answer);
    const efforts = requests.slice(before).map(({ body }) => body?.reasoning?.effort ?? body?.reasoning_effort);
    assert.equal(efforts.includes("high"), model !== "chat-only", `${runtime} ${model}: ${efforts}`);
    const asked = requests.slice(before).filter(({ url }) => url !== "/named/v1/models");
    assert.ok(asked.length > 0);
    for (const { url, session, authorization } of asked) {
      assert.deepEqual([url, session, authorization], [`/named/v1${api}`, sessionId, `Bearer ${KEY}`]);
    }
  }
});
