// Unit tests for applying a workspace's environment variables and masking
// their values in what a run sends (src/environment-variables.ts, redact.ts).
import assert from "node:assert/strict";
import { test } from "node:test";

import { applyEnvironmentVariables } from "../src/environment-variables.ts";
import { redactEvent, redactText, setRedactionValues } from "../src/redact.ts";

test("the workspace's variables are set, invalid and reserved names skipped", () => {
  const env: NodeJS.ProcessEnv = { PATH: "/usr/bin", ELEVENLABS_VOICE_ID: "old" };
  const names = applyEnvironmentVariables(
    {
      ELEVENLABS_API_KEY: "sk-live-123",
      ELEVENLABS_VOICE_ID: "voice-1",
      PATH: "/evil",
      APEX_RUN_TOKEN: "bad",
      ANTHROPIC_API_KEY: "not-personal",
      "1BAD": "x",
      EMPTY: "",
      NUL: "a\0b",
    } as never,
    env
  );
  assert.deepEqual(names, ["ELEVENLABS_API_KEY", "ELEVENLABS_VOICE_ID"]);
  assert.equal(env.ELEVENLABS_API_KEY, "sk-live-123");
  assert.equal(env.ELEVENLABS_VOICE_ID, "voice-1");
  assert.equal(env.PATH, "/usr/bin");
  assert.equal(env.APEX_RUN_TOKEN, undefined);
  assert.equal(env.ANTHROPIC_API_KEY, undefined);
  assert.equal(env.APEX_WORKSPACE_ENV_NAMES, "ELEVENLABS_API_KEY,ELEVENLABS_VOICE_ID");
});

test("no variables leaves the environment alone", () => {
  const env: NodeJS.ProcessEnv = { PATH: "/usr/bin" };
  assert.deepEqual(applyEnvironmentVariables(undefined, env), []);
  assert.deepEqual(applyEnvironmentVariables({}, env), []);
  assert.deepEqual(env, { PATH: "/usr/bin" });
});

test("values are masked in text, tool output and events, longest first", () => {
  const secret = "sk-elevenlabs-very-secret";
  setRedactionValues([secret, `${secret}-longer`]);
  try {
    assert.equal(redactText(`key=${secret} longer=${secret}-longer`), "key=*** longer=***");
    const event = redactEvent({
      type: "text-delta",
      messageId: "m1",
      delta: `printed ${secret}`,
    });
    assert.equal(event.type === "text-delta" && event.delta, "printed ***");
    const tool = redactEvent({
      type: "tool-updated",
      messageId: "m1",
      tool: {
        id: "t1",
        name: "bash",
        state: "output-available",
        input: { command: `echo ${secret}` },
        output: { text: `out ${secret}` },
        errorText: `err ${secret}`,
      },
    });
    assert.ok(!JSON.stringify(tool).includes(secret));
    assert.match(JSON.stringify(tool), /\*\*\*/);
    const finished = redactEvent({
      type: "run-finished",
      status: "failed",
      error: `boom ${secret}`,
    });
    assert.ok(!JSON.stringify(finished).includes(secret));
  } finally {
    setRedactionValues([]);
  }
  assert.equal(redactText("nothing secret now"), "nothing secret now");
});
