// A connector tool's input schema in the subset every runtime and provider
// accepts. MCP servers write JSON Schema freely:
// `$ref`s, `oneOf`, nullable types, `if`/`then`, regexes in other dialects.
// Claude's runtime turns each platform tool's schema into Zod and fails the
// whole run when one doesn't convert, and providers refuse some keywords, so
// a tool only becomes a tool of its own with a schema rebuilt from a short
// list of keywords and checked the way that runtime converts it. Every other
// tool stays reachable through `call_connector_tool`, which passes the
// arguments as they are. No database here.
import { z } from "zod";

type Json = Record<string, unknown>;

/** Most characters of a portable schema: a bigger one costs every run too much context. */
export const MAX_PORTABLE_SCHEMA_CHARS = 24_000;
/** Most characters of one property's description. */
const MAX_PROPERTY_DESCRIPTION = 1_000;
const MAX_DEPTH = 12;
const TYPES = new Set(["string", "number", "integer", "boolean", "object", "array"]);
const NUMERIC = ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "minLength", "maxLength", "minItems", "maxItems"];

const isRecord = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const isPrimitive = (value: unknown) => typeof value === "string" || typeof value === "number" || typeof value === "boolean";

type Context = { defs: Json; stack: string[] };

/**
 * The schema a connector tool can be its own platform tool with, or null
 * when it can't: its input isn't an object, it takes free-form keys (Claude's
 * runtime keeps declared keys only), it is too big, or the result still
 * doesn't convert.
 */
export function portableInputSchema(raw: unknown): Json | null {
  if (!isRecord(raw)) return null;
  const defs = {
    ...(isRecord(raw.definitions) ? raw.definitions : {}),
    ...(isRecord(raw.$defs) ? raw.$defs : {}),
  };
  let root: Json;
  try {
    root = clean(raw, { defs, stack: [] }, 0);
  } catch {
    return null;
  }
  if (root.type !== undefined && root.type !== "object") return null;
  // A union at the top is no object: its keys depend on the variant.
  if (root.anyOf) return null;
  const properties = isRecord(root.properties) ? root.properties : {};
  const open = root.additionalProperties !== undefined && root.additionalProperties !== false;
  if (!Object.keys(properties).length && open) return null;
  const schema: Json = { ...root, type: "object", properties };
  if (schema.additionalProperties === undefined) delete schema.additionalProperties;
  if (JSON.stringify(schema).length > MAX_PORTABLE_SCHEMA_CHARS) return null;
  try {
    // What Claude's runtime does with every platform tool's schema.
    if (!(z.fromJSONSchema(schema) instanceof z.ZodObject)) return null;
  } catch {
    return null;
  }
  return schema;
}

/** One schema rebuilt from the keywords that survive everywhere. */
function clean(node: unknown, ctx: Context, depth: number): Json {
  if (!isRecord(node) || depth > MAX_DEPTH) return {};
  if (typeof node.$ref === "string") {
    const ref = node.$ref;
    const name = /^#\/(?:\$defs|definitions)\/(.+)$/.exec(ref)?.[1];
    const target = name ? ctx.defs[decodeURIComponent(name).replace(/~1/g, "/").replace(/~0/g, "~")] : undefined;
    // Unknown, remote or recursive: any value. The server checks it.
    if (!isRecord(target) || ctx.stack.includes(ref)) return describedOnly(node);
    const { $ref: _ref, ...siblings } = node;
    return clean({ ...target, ...siblings }, { ...ctx, stack: [...ctx.stack, ref] }, depth + 1);
  }

  const out: Json = {};
  const notes: string[] = [];

  if (Array.isArray(node.type)) {
    const types = node.type.filter((type): type is string => typeof type === "string" && TYPES.has(type));
    if (types.length === 1) out.type = types[0];
    else if (types.length > 1) out.type = types;
  } else if (typeof node.type === "string" && TYPES.has(node.type)) {
    out.type = node.type;
  }

  if (isRecord(node.properties)) {
    const properties: Json = {};
    for (const [key, child] of Object.entries(node.properties)) properties[key] = clean(child, ctx, depth + 1);
    out.properties = properties;
  }
  if (Array.isArray(node.required)) {
    const required = node.required.filter((key): key is string => typeof key === "string");
    if (required.length) out.required = [...new Set(required)];
  }
  if (typeof node.additionalProperties === "boolean") out.additionalProperties = node.additionalProperties;
  else if (isRecord(node.additionalProperties)) out.additionalProperties = clean(node.additionalProperties, ctx, depth + 1);

  if (isRecord(node.items)) out.items = clean(node.items, ctx, depth + 1);
  // A tuple (draft 7's array `items`, 2020-12's `prefixItems`): its first type stands for all.
  else if (Array.isArray(node.items) && node.items.length) out.items = clean(node.items[0], ctx, depth + 1);
  else if (Array.isArray(node.prefixItems) && node.prefixItems.length) out.items = clean(node.prefixItems[0], ctx, depth + 1);

  const variants = Array.isArray(node.anyOf) ? node.anyOf : Array.isArray(node.oneOf) ? node.oneOf : null;
  if (variants) {
    const kept = variants
      // `null` is what a model sends for an optional field it leaves out: the field being optional says enough.
      .filter((variant) => !(isRecord(variant) && variant.type === "null"))
      .map((variant) => clean(variant, ctx, depth + 1));
    if (kept.some((variant) => !Object.keys(variant).length)) {
      // One variant is anything: so is the union.
    } else if (kept.length === 1) {
      for (const [key, value] of Object.entries(kept[0]!)) if (!(key in out)) out[key] = value;
    } else if (kept.length > 1) {
      out.anyOf = kept;
    }
  }
  if (Array.isArray(node.allOf)) {
    for (const part of node.allOf.map((variant) => clean(variant, ctx, depth + 1))) merge(out, part);
  }

  if (Array.isArray(node.enum)) {
    const values = node.enum.filter(isPrimitive);
    if (values.length) out.enum = [...new Set(values)];
  } else if (isPrimitive(node.const)) {
    out.enum = [node.const];
  }
  if (typeof node.pattern === "string" && compiles(node.pattern)) out.pattern = node.pattern;
  for (const key of NUMERIC) {
    if (typeof node[key] === "number" && Number.isFinite(node[key])) out[key] = node[key];
  }

  // Said in words instead of enforced, so the runtime never refuses what the server would take.
  if (typeof node.format === "string" && node.format.length <= 40) notes.push(`format: ${node.format}`);
  if (node.default !== undefined) {
    const text = JSON.stringify(node.default);
    if (text && text.length <= 100) notes.push(`default: ${text}`);
  }
  if (typeof node.title === "string" && node.title.trim()) out.title = node.title.trim().slice(0, 200);
  const description = [typeof node.description === "string" ? node.description.trim() : "", notes.length ? `(${notes.join("; ")})` : ""]
    .filter(Boolean)
    .join(" ");
  if (description) out.description = description.slice(0, MAX_PROPERTY_DESCRIPTION);

  if (isRecord(out.properties) && Array.isArray(out.required)) {
    const declared = out.properties;
    const required = (out.required as string[]).filter((key) => key in declared);
    if (required.length) out.required = required;
    else delete out.required;
  }
  return out;
}

/** An unresolvable schema: any value, with its description kept. */
function describedOnly(node: Json): Json {
  return typeof node.description === "string" && node.description.trim()
    ? { description: node.description.trim().slice(0, MAX_PROPERTY_DESCRIPTION) }
    : {};
}

/** `allOf`: the parts' properties and requirements together. */
function merge(into: Json, part: Json) {
  for (const [key, value] of Object.entries(part)) {
    if (key === "properties" && isRecord(value)) {
      into.properties = { ...(isRecord(into.properties) ? into.properties : {}), ...value };
    } else if (key === "required" && Array.isArray(value)) {
      into.required = [...new Set([...(Array.isArray(into.required) ? into.required : []), ...value])];
    } else if (!(key in into)) {
      into[key] = value;
    }
  }
}

/** Whether a pattern is a JavaScript regular expression, with and without the `u` flag. */
function compiles(pattern: string) {
  if (pattern.length > 1_000) return false;
  try {
    new RegExp(pattern);
    new RegExp(pattern, "u");
    return true;
  } catch {
    return false;
  }
}
