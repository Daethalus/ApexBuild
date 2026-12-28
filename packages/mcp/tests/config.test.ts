import assert from "node:assert/strict";
import { test } from "node:test";

import { ConfigError, loadConfig } from "../src/config.ts";

test("the command needs a URL and an API key", () => {
  assert.throws(() => loadConfig({}), ConfigError);
  assert.throws(() => loadConfig({ APEX_URL: "https://apex.example.com" }), /APEX_API_KEY/);
  assert.throws(() => loadConfig({ APEX_API_KEY: "apex_x" }), /APEX_URL is required/);
  const config = loadConfig({
    APEX_URL: "https://apex.example.com/",
    APEX_API_KEY: "apex_abcdefghijklmnop",
  });
  assert.deepEqual(config, { baseUrl: "https://apex.example.com", apiKey: "apex_abcdefghijklmnop" });
  assert.equal(
    loadConfig({ APEX_URL: "https://apex.example.com", APEX_API_KEY: "apex_x", APEX_WORKSPACE: " acme " }).workspace,
    "acme"
  );
});

test("the URL is validated", () => {
  assert.throws(() => loadConfig({ APEX_URL: "not a url", APEX_API_KEY: "apex_x" }), ConfigError);
  assert.throws(() => loadConfig({ APEX_URL: "ftp://apex.example.com", APEX_API_KEY: "apex_x" }), ConfigError);
});
