import assert from "node:assert/strict";
import { test } from "node:test";

import { dropElectronRunAsNode, isElectron, nodeEnv } from "../src/node.ts";

test("only Electron's binary needs the variable to act as Node", () => {
  assert.equal(isElectron(), false);
  assert.equal(isElectron({ node: "24.0.0", electron: "40.0.0" }), true);
  assert.deepEqual(nodeEnv(), {});
  assert.deepEqual(nodeEnv(true), { ELECTRON_RUN_AS_NODE: "1" });
});

test("the variable is dropped however it is spelled, and nothing else is", () => {
  const env = { PATH: "/bin", ELECTRON_RUN_AS_NODE: "1", electron_run_as_node: "1" };
  dropElectronRunAsNode(env);
  assert.deepEqual(env, { PATH: "/bin" });
});
