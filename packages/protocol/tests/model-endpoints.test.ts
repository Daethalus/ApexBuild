import assert from "node:assert/strict";
import { test } from "node:test";

import { endpointModelId, endpointName, parseBaseUrl, parseEndpointModelId, runtimeTakesEndpoint } from "../src/model-endpoints.ts";

test("a base URL has one form, whatever was typed", () => {
  for (const [typed, baseUrl] of [
    ["https://openrouter.ai/api/v1", "https://openrouter.ai/api/v1"],
    ["  https://OpenRouter.ai:443/api/v1//  ", "https://openrouter.ai/api/v1"],
    ["http://localhost:11434/v1/", "http://localhost:11434/v1"],
    ["https://gateway.example.com", "https://gateway.example.com"],
  ]) {
    assert.deepEqual(parseBaseUrl(typed), { baseUrl }, typed);
  }
});

test("what isn't a base URL is refused, saying why", () => {
  for (const [typed, problem] of [
    [undefined, /whole base URL/],
    ["openrouter.ai/api/v1", /whole base URL/],
    ["localhost:11434/v1", /whole base URL/],
    ["ftp://example.com/v1", /whole base URL/],
    ["https://me:sk-1@example.com/v1", /its own field/],
    ["https://example.com/v1?key=sk-1", /after \? or #/],
    ["https://example.com/v1#x", /after \? or #/],
    ["https://example.com/v1/chat/completions", /"\/chat\/completions"/],
    ["https://example.com/v1/responses/", /"\/responses"/],
    [`https://example.com/${"x".repeat(500)}`, /too long/],
  ] as const) {
    const parsed = parseBaseUrl(typed);
    assert.ok("problem" in parsed, String(typed));
    assert.match(parsed.problem, problem);
  }
});

test("a model's id keeps its endpoint apart from the endpoint's own id", () => {
  const id = endpointModelId("http://localhost:11434/v1", "org/model#tag:7b");
  assert.deepEqual(parseEndpointModelId(id), { baseUrl: "http://localhost:11434/v1", model: "org/model#tag:7b" });
  for (const other of ["gpt-6-sol", "openai/gpt-oss-120b", "https://example.com/v1"]) {
    assert.equal(parseEndpointModelId(other), null);
  }
  assert.equal(endpointName("http://localhost:11434/v1"), "localhost:11434/v1");
  assert.equal(endpointName("openai"), null);
});

test("Codex only speaks the Responses API, Pi both, Claude Code neither", () => {
  const takes = (runtime: string) => [runtimeTakesEndpoint(runtime, "responses"), runtimeTakesEndpoint(runtime, "chat-completions")];
  assert.deepEqual(takes("codex-sdk"), [true, false]);
  assert.deepEqual(takes("pi-coding-agent"), [true, true]);
  assert.deepEqual(takes("claude-agent-sdk"), [false, false]);
});
