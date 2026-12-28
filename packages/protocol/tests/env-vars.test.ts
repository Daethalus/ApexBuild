import assert from "node:assert/strict";
import { test } from "node:test";

import { ENV_VAR_LIMITS, envVarNameProblem, envVarValueProblem } from "../src/env-vars.ts";

test("environment variable names are checked and platform or model names reserved", () => {
  for (const name of ["ELEVENLABS_API_KEY", "ELEVENLABS_VOICE_ID", "_internal", "S3_BUCKET_2"]) {
    assert.equal(envVarNameProblem(name), null, name);
  }
  assert.match(envVarNameProblem("")!, /Enter a name/);
  assert.match(envVarNameProblem("1BAD")!, /letters, digits and underscores/);
  assert.match(envVarNameProblem("BAD-NAME")!, /letters, digits and underscores/);
  assert.match(envVarNameProblem("HAS SPACE")!, /letters, digits and underscores/);
  assert.match(envVarNameProblem("PATH")!, /set by the system/);
  assert.match(envVarNameProblem("NODE_OPTIONS")!, /set by the system/);
  assert.match(envVarNameProblem("APEX_BACKEND_URL")!, /APEX_/);
  assert.match(envVarNameProblem("ANTHROPIC_API_KEY")!, /Model secrets/);
  assert.match(envVarNameProblem("x".repeat(ENV_VAR_LIMITS.nameMax + 1))!, /at most/);
});

test("environment variable values are single-line and non-empty", () => {
  assert.equal(envVarValueProblem("sk-live-123"), null);
  assert.equal(envVarValueProblem("  sk-live-123  "), null);
  for (const value of [undefined, "", "   ", 42, "two\nlines", "nul\0byte"]) {
    assert.ok(envVarValueProblem(value), JSON.stringify(value));
  }
  assert.match(envVarValueProblem("x".repeat(ENV_VAR_LIMITS.valueMax + 1))!, /longer than/);
});
