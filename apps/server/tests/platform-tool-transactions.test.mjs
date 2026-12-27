// A tool call runs inside one write transaction, where opening another one
// throws. A handler that doesn't take the call's `tx` must say so in the
// registry, or it would fail in a run while every direct test passes.
import "./helpers/env.ts";
import assert from "node:assert/strict";
import { test } from "node:test";

import { PLATFORM_TOOLS } from "@apex/protocol/tools";

import { toolFor } from "../src/server/platform-tools/registry.ts";

test("handlers without the call's transaction are registered as such", () => {
  const names = Array.isArray(PLATFORM_TOOLS) ? PLATFORM_TOOLS : Object.keys(PLATFORM_TOOLS);
  const tools = names.flatMap((name) =>
    ["manager", "worker", "director"].map((role) => toolFor(name, role)).filter(Boolean)
  );
  assert.ok(tools.length > 50);
  for (const tool of tools) {
    if (tool.handler.length < 3) assert.ok(tool.ownTransactions || tool.remote, tool.name);
  }
});
