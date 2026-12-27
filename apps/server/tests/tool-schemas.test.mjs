import "./helpers/env.ts";
import assert from "node:assert/strict";
import { test } from "node:test";

import { Type } from "typebox";
import { z } from "zod";

import { toolJsonSchema, toolSchemas } from "../src/server/platform-tools/schemas.ts";

test("every platform tool schema round-trips through JSON Schema", () => {
  for (const [name, schema] of Object.entries(toolSchemas)) {
    const json = toolJsonSchema(schema);
    assert.equal(json.type, "object", `${name}: input must be an object`);
    assert.ok(!JSON.stringify(json).includes('"$ref"'), `${name}: no $ref`);
    const roundTripped = z.fromJSONSchema(json);
    assert.ok(roundTripped instanceof z.ZodObject, `${name}: Claude can rebuild the schema`);
    // Pi wraps the same JSON Schema with Type.Unsafe.
    const parameter = Type.Unsafe(json);
    assert.equal(parameter.type, "object", `${name}: Pi accepts the schema`);
  }
});

test("tool schemas stay in the portable subset providers accept", () => {
  for (const [name, schema] of Object.entries(toolSchemas)) {
    const text = JSON.stringify(toolJsonSchema(schema));
    assert.ok(!text.includes('"$schema"'), `${name}: no $schema`);
    assert.ok(!text.includes("exclusiveM"), `${name}: no exclusive bounds`);
    assert.ok(!text.includes(String(Number.MAX_SAFE_INTEGER)), `${name}: no implicit integer bounds`);
    assert.ok(!/"type":\[/.test(text), `${name}: no type unions (nullable)`);
  }
  const task = toolJsonSchema(toolSchemas.get_task).properties.task.anyOf[0];
  assert.deepEqual(task, { type: "integer", minimum: 1 });
});
