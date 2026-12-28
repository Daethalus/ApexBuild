// Unit tests for applying a workspace's model secrets (src/model-secrets.ts).
import assert from "node:assert/strict";
import { test } from "node:test";

import { applyModelSecrets, useModelSecret } from "../src/model-secrets.ts";

test("no secrets leave the runner's environment alone", () => {
  const env: NodeJS.ProcessEnv = { ANTHROPIC_API_KEY: "runner-key", OPENCODE_API_KEY: "runner-oc" };
  assert.deepEqual(applyModelSecrets(undefined, env), []);
  assert.deepEqual(applyModelSecrets({}, env), []);
  assert.deepEqual(env, { ANTHROPIC_API_KEY: "runner-key", OPENCODE_API_KEY: "runner-oc" });
});

test("a workspace's OAuth token replaces every Anthropic credential of the runner", () => {
  const env: NodeJS.ProcessEnv = {
    ANTHROPIC_API_KEY: "runner-key",
    ANTHROPIC_AUTH_TOKEN: "runner-gateway",
    ANTHROPIC_OAUTH_TOKEN: "runner-pi-oauth",
    OPENCODE_API_KEY: "runner-oc",
    PATH: "/usr/bin",
  };
  const set = applyModelSecrets({ CLAUDE_CODE_OAUTH_TOKEN: "ws-token" }, env);
  assert.deepEqual(set, ["CLAUDE_CODE_OAUTH_TOKEN"]);
  // Claude Code would prefer the runner's API key to the workspace's token.
  assert.equal(env.ANTHROPIC_API_KEY, undefined);
  assert.equal(env.ANTHROPIC_AUTH_TOKEN, undefined);
  // Pi would prefer the runner's OAuth token to a workspace's API key.
  assert.equal(env.ANTHROPIC_OAUTH_TOKEN, undefined);
  assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, "ws-token");
  // Other providers keep the runner's credentials.
  assert.equal(env.OPENCODE_API_KEY, "runner-oc");
  assert.equal(env.PATH, "/usr/bin");
});

test("both Claude Code secrets and the OpenCode key are set together", () => {
  const env: NodeJS.ProcessEnv = { CLAUDE_CODE_OAUTH_TOKEN: "runner-token" };
  applyModelSecrets(
    { ANTHROPIC_API_KEY: "ws-key", CLAUDE_CODE_OAUTH_TOKEN: "ws-token", OPENCODE_API_KEY: "ws-oc" },
    env
  );
  assert.deepEqual(env, {
    ANTHROPIC_API_KEY: "ws-key",
    CLAUDE_CODE_OAUTH_TOKEN: "ws-token",
    OPENCODE_API_KEY: "ws-oc",
  });
});

test("names outside the catalog and empty values are ignored", () => {
  const env: NodeJS.ProcessEnv = { ANTHROPIC_API_KEY: "runner-key", NODE_OPTIONS: "" };
  const set = applyModelSecrets(
    { NODE_OPTIONS: "--require /tmp/evil.js", ANTHROPIC_API_KEY: "" } as never,
    env
  );
  assert.deepEqual(set, []);
  assert.deepEqual(env, { ANTHROPIC_API_KEY: "runner-key", NODE_OPTIONS: "" });
});

test("a chosen secret replaces the one of its name, and leaves the provider's others for the model report", () => {
  const env: NodeJS.ProcessEnv = {};
  applyModelSecrets({ CLAUDE_CODE_OAUTH_TOKEN: "first", ANTHROPIC_API_KEY: "key" }, env);
  useModelSecret({ id: "b", name: "CLAUDE_CODE_OAUTH_TOKEN", label: "Home", value: "second" }, env);
  assert.deepEqual(env, { CLAUDE_CODE_OAUTH_TOKEN: "second", ANTHROPIC_API_KEY: "key" });
});
