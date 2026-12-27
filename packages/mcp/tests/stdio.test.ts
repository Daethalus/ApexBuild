// The stdio command, as a local client starts it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import { startFakeApex, TEST_KEY } from "./fake-apex.ts";

test("the command serves the tools over stdio", { timeout: 30_000 }, async () => {
  const fake = await startFakeApex();
  const client = new Client({ name: "stdio-test", version: "1.0.0" });
  try {
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [fileURLToPath(new URL("../src/index.ts", import.meta.url))],
        env: { APEX_URL: fake.url, APEX_API_KEY: TEST_KEY },
        stderr: "ignore",
      })
    );
    const result = await client.callTool({ name: "whoami", arguments: {} });
    assert.match(JSON.stringify(result.content), /ada@example\.com/);
  } finally {
    await client.close();
    await fake.close();
  }
});
