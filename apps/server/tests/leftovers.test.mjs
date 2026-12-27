// What agents and people read names nothing ApexBuild doesn't have.
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import test from "node:test";

const root = new URL("../", import.meta.url);
const gone = /ApexAgent|\.apex\/|sandbox (image|setting)|Runs in a sandbox|list_deployed|executor_|Settings → Executor|build artifacts/i;

test("the built-in articles and the tool descriptions name no removed feature", async () => {
  const files = [new URL("src/server/platform-tools/registry.ts", root), new URL("src/server/agent-environment.ts", root)];
  for (const name of await readdir(new URL("knowledge/", root))) files.push(new URL(`knowledge/${name}`, root));
  const tools = new URL("../../packages/mcp/src/tools/", root);
  for (const name of await readdir(tools)) files.push(new URL(name, tools));
  for (const file of files) {
    assert.doesNotMatch(await readFile(file, "utf8"), gone, file.pathname);
  }
});
