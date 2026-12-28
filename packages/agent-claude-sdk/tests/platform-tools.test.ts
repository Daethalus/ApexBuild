// Platform tool schemas as Claude's runtime builds them: a schema Zod can't
// build (a workspace connector's, written by a third party)
// leaves that tool out instead of failing the run.
import assert from "node:assert/strict";
import { test } from "node:test";

import { platformToolShape } from "../src/index.ts";

test("object schemas become a Zod shape", () => {
  const shape = platformToolShape({
    type: "object",
    properties: { title: { type: "string" }, labels: { type: "array", items: { type: "string" } } },
    required: ["title"],
  });
  assert.ok(shape);
  assert.deepEqual(Object.keys(shape).sort(), ["labels", "title"]);
});

test("schemas Zod can't build, or that aren't objects, give no shape", () => {
  assert.equal(platformToolShape({ type: "object", properties: { a: { type: "string", pattern: "(?P<x>a)" } } }), null);
  assert.equal(platformToolShape({ type: "object", properties: { a: { not: { type: "string" } } } }), null);
  assert.equal(platformToolShape({ type: "string" }), null);
  assert.equal(platformToolShape({}), null);
});
