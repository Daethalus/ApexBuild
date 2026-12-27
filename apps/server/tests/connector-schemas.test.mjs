// Connector tools' names and schemas (docs/connectors.md §6.1–6.2): every
// tool gets a stable, provider-safe name, and a schema only when it is one
// every runtime takes. No database.
//
//   npm run test:connector-schemas -w app
import "./helpers/env.ts";
import assert from "node:assert/strict";
import { test } from "node:test";

import { z } from "zod";

import { FAKE_TOOLS } from "./helpers/fake-mcp-server.mjs";

const { portableInputSchema } = await import("../src/server/connector-schemas.ts");
const { connectorSlugFrom, connectorToolNames, connectorSlugOf, isConnectorToolName, MAX_CONNECTOR_TOOL_NAME } = await import(
  "../../protocol/src/connectors.ts"
);

const PROVIDER_NAME = /^[a-z][a-z0-9_]*$/;

test("tool names are <slug>__<tool>, lowercase, short and stable", () => {
  const names = connectorToolNames("linear", ["create_issue", "Create-Issue", "list.issues", "ÜBER tool", "", "x".repeat(80), "x".repeat(81)]);
  assert.equal(names.get("create_issue"), "linear__create_issue");
  // Clashes with an earlier name: a hash tells them apart.
  assert.match(names.get("Create-Issue"), /^linear__create_issue_[0-9a-f]{6}$/);
  assert.equal(names.get("list.issues"), "linear__list_issues");
  assert.equal(names.get("ÜBER tool"), "linear__uber_tool");
  assert.equal(names.get(""), "linear__tool");
  const long = [names.get("x".repeat(80)), names.get("x".repeat(81))];
  assert.notEqual(long[0], long[1]);
  for (const name of names.values()) {
    assert.ok(name.length <= MAX_CONNECTOR_TOOL_NAME, name);
    assert.match(name, PROVIDER_NAME);
    assert.equal(isConnectorToolName(name), true);
    assert.equal(connectorSlugOf(name), "linear");
  }
  // Same input, same names.
  assert.deepEqual([...connectorToolNames("linear", ["create_issue", "Create-Issue"])], [...names].slice(0, 2));
  assert.equal(connectorSlugOf("list_tasks"), null);
});

test("slugs come from names", () => {
  assert.equal(connectorSlugFrom("Linear"), "linear");
  assert.equal(connectorSlugFrom("Linear (prod) — EU"), "linear_prod_eu");
  assert.equal(connectorSlugFrom("1Password"), "mcp_1password");
  assert.equal(connectorSlugFrom("!!!"), "mcp");
  assert.ok(connectorSlugFrom("A very long connector name indeed").length <= 20);
});

test("plain schemas pass, cleaned up, and Zod builds them", () => {
  const echo = portableInputSchema(FAKE_TOOLS[0].inputSchema);
  assert.deepEqual(echo, { type: "object", properties: { text: { type: "string", description: "What to say" } }, required: ["text"] });

  const issue = portableInputSchema(FAKE_TOOLS[1].inputSchema);
  assert.ok(issue);
  assert.equal(issue.$schema, undefined);
  assert.equal(issue.definitions, undefined);
  // `$ref` inlined, the null variant gone, format and default said in words.
  assert.deepEqual(issue.properties.labels, { type: "array", items: { type: "string", enum: ["bug", "feature"] } });
  assert.deepEqual(issue.properties.priority, { type: "integer", description: "(default: null)" });
  assert.deepEqual(issue.properties.due, { type: "string", description: "(format: date-time)" });
  assert.deepEqual(issue.required, ["title"]);
  assert.ok(z.fromJSONSchema(issue) instanceof z.ZodObject);

  assert.deepEqual(portableInputSchema(FAKE_TOOLS[2].inputSchema).properties.confirm, { enum: [true] });
  assert.deepEqual(portableInputSchema({ type: "object", properties: {} }), { type: "object", properties: {} });
  assert.deepEqual(portableInputSchema({ type: "object" }), { type: "object", properties: {} });
});

test("schemas no runtime takes as they are get none", () => {
  // `if`/`then` is dropped, but a Python regex isn't JavaScript: dropped too, and the rest passes.
  const conditional = portableInputSchema(FAKE_TOOLS[3].inputSchema);
  assert.deepEqual(conditional, { type: "object", properties: { mode: { type: "string" }, value: { type: "string" } } });
  // Free-form input, a union at the top, input that isn't an object.
  assert.equal(portableInputSchema(FAKE_TOOLS[4].inputSchema), null);
  assert.equal(portableInputSchema({ oneOf: [{ type: "object", properties: { a: { type: "string" } } }, { type: "object", properties: { b: { type: "string" } } }] }), null);
  assert.equal(portableInputSchema({ type: "string" }), null);
  assert.equal(portableInputSchema(null), null);
  // Too big to send with every run.
  const huge = { type: "object", properties: Object.fromEntries(Array.from({ length: 400 }, (_, i) => [`field_${i}`, { type: "string", description: "x".repeat(80) }])) };
  assert.equal(portableInputSchema(huge), null);
});

test("recursion, unknown refs, nullable types, allOf and tuples become something every runtime takes", () => {
  const schema = portableInputSchema({
    type: "object",
    properties: {
      tree: { $ref: "#/$defs/Node" },
      remote: { $ref: "https://example.com/schema.json", description: "Elsewhere" },
      maybe: { type: ["string", "null"] },
      either: { type: ["string", "number"] },
      merged: { allOf: [{ type: "object", properties: { a: { type: "string" } }, required: ["a"] }, { properties: { b: { type: "number" } } }] },
      pair: { type: "array", prefixItems: [{ type: "string" }, { type: "number" }] },
      odd: { type: "string", "x-vendor": true, nullable: true, deprecated: true, examples: ["a"], minLength: 1 },
    },
    $defs: { Node: { type: "object", properties: { value: { type: "string" }, child: { $ref: "#/$defs/Node" } } } },
  });
  assert.ok(schema);
  assert.deepEqual(schema.properties.tree, { type: "object", properties: { value: { type: "string" }, child: {} } });
  assert.deepEqual(schema.properties.remote, { description: "Elsewhere" });
  assert.deepEqual(schema.properties.maybe, { type: "string" });
  assert.deepEqual(schema.properties.either, { type: ["string", "number"] });
  assert.deepEqual(schema.properties.merged, { type: "object", properties: { a: { type: "string" }, b: { type: "number" } }, required: ["a"] });
  assert.deepEqual(schema.properties.pair, { type: "array", items: { type: "string" } });
  assert.deepEqual(schema.properties.odd, { type: "string", minLength: 1 });
  assert.ok(z.fromJSONSchema(schema) instanceof z.ZodObject);
});
