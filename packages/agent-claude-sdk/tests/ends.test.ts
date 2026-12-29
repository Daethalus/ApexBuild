// The real Claude Code, asked for its models: it has ended when the answer is
// there. It keeps a file and a key per running process in ~/.claude/sessions,
// which stay for good when the caller exits first and it is killed.
import "../../../scripts/test-env.ts";

import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { createAgent } from "../src/index.ts";

const require = createRequire(import.meta.url);
const installed = ["", "-musl"].some((suffix) => {
  try {
    require.resolve(`@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}${suffix}/package.json`);
    return true;
  } catch {
    return false;
  }
});

test("listing the models leaves no session file behind", { skip: !installed && "Claude Code isn't installed for this platform", timeout: 60_000 }, async () => {
  process.env.ANTHROPIC_API_KEY = "sk-ant-made-up";
  process.env.ANTHROPIC_BASE_URL = "http://127.0.0.1:9";
  assert.ok((await createAgent().listModels!()).length);
  // The folder itself shows that Claude Code still keeps them there.
  assert.deepEqual(readdirSync(path.join(homedir(), ".claude/sessions")), []);
});
