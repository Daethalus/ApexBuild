// Raw SQL for tests, as a template tag: `await sql`select …`` gives the rows,
// `await sql.begin(async (tx) => …)` runs a transaction. On top of the plain
// statement it does what the schema does for Drizzle's own queries:
//
// - `insert … (columns) values (…)` gets the application's defaults (ids,
//   times) for the columns it leaves out, and a workspace an organization.
// - Result columns that come straight from a table are decoded: dates,
//   booleans, JSON. The result of an expression comes back as SQLite has it.
// - `sql(list)` is a list for `in`, `sql.json(value)` a JSON parameter, and a
//   query inside another one is a fragment of it.
import "./env.ts";

import { randomUUID } from "node:crypto";

import { getTableColumns, getTableName, is } from "drizzle-orm";
import { SQLiteTable } from "drizzle-orm/sqlite-core";

/** Loaded on first use, so a test can still set its environment. */
const load = async () => {
  const [{ db }, schema] = await Promise.all([
    import("../../src/server/db/index.ts"),
    import("../../src/server/db/schema.ts"),
  ]);
  tables ??= new Map(
    Object.values(schema)
      .filter((value) => is(value, SQLiteTable))
      .map((table) => [
        getTableName(table),
        new Map(Object.values(getTableColumns(table)).map((column) => [column.name, column])),
      ])
  );
  return db();
};
let tables;

class List {
  constructor(values) {
    this.values = values;
  }
}

const bindable = (value) => {
  if (value === undefined || value === null) return null;
  if (value instanceof Date) return value.getTime();
  if (typeof value === "boolean") return Number(value);
  if (typeof value === "object" && !ArrayBuffer.isView(value)) return JSON.stringify(value);
  return value;
};

/** The statement's text with numbered parameters, and their values. */
function render(query, params = []) {
  const bind = (value) => `?${params.push(bindable(value))}`;
  const text = query.strings.reduce((out, part, i) => {
    const value = query.values[i - 1];
    if (value instanceof Query) return out + render(value, params).text + part;
    if (value instanceof List) return `${out}(${value.values.map(bind).join(", ")})${part}`;
    return out + bind(value) + part;
  });
  return { text, params, bind };
}

/** `workspaces.organization_id`, which every workspace needs. */
const isOwner = (column) => column.name === "organization_id" && getTableName(column.table) === "workspaces";

function newOrganization(connection) {
  const id = randomUUID();
  connection.raw
    .prepare("insert into organizations (id, name, created_at, updated_at) values (?, 'Test', ?, ?)")
    .run(id, Date.now(), Date.now());
  return id;
}

/** Adds the application's defaults to an `insert … values` or an `insert … select` of one row. */
function withDefaults({ text, params, bind }, connection) {
  const head = /^\s*insert\s+into\s+"?(\w+)"?\s*\(([^)]*)\)\s*(?:values|select)\s*/i.exec(text);
  const columns = head && tables.get(head[1]);
  if (!columns) return { text, params };
  const given = new Set(head[2].split(",").map((name) => name.trim().replaceAll('"', "")));
  const missing = [...columns.values()].filter(
    (column) => (column.defaultFn || isOwner(column)) && !given.has(column.name)
  );
  if (!missing.length) return { text, params };
  const value = (column) =>
    bind(isOwner(column) ? newOrganization(connection) : column.mapToDriverValue(column.defaultFn()));
  if (/select\s*$/i.test(head[0])) {
    const start = head[0].replace("(", `(${missing.map((c) => c.name).join(", ")}, `);
    return { text: `${start}${missing.map(value).join(", ")}, ${text.slice(head[0].length)}`, params };
  }
  let out = text.slice(0, head[0].length).replace(/\)(\s*values\s*)$/i, `, ${missing.map((c) => c.name).join(", ")})$1`);
  let depth = 0;
  let quoted = false;
  let done = false;
  for (const char of text.slice(head[0].length)) {
    if (char === "'") quoted = !quoted;
    if (!quoted && !done) {
      if (char === "(") depth++;
      else if (char === ")" && --depth === 0) {
        out += missing.map((c) => `, ${value(c)}`).join("");
      } else if (depth === 0 && /[a-z]/i.test(char)) done = true;
    }
    out += char;
  }
  return { text: out, params };
}

function execute(connection, query) {
  const { text, params } = withDefaults(render(query), connection);
  let statement;
  try {
    statement = connection.raw.prepare(text);
    const decoders = statement.columns().map(({ table, column }) => (table && tables.get(table)?.get(column)) || null);
    const names = statement.columns().map(({ name }) => name);
    if (!names.length) {
      const { changes } = statement.run(...params);
      return Object.assign([], { count: Number(changes) });
    }
    statement.setReturnArrays(true);
    const rows = statement.all(...params).map((values) =>
      Object.fromEntries(
        values.map((value, i) => [
          names[i],
          value === null || !decoders[i] ? value : decoders[i].mapFromDriverValue(value),
        ])
      )
    );
    return Object.assign(rows, { count: rows.length });
  } catch (err) {
    throw new Error(`${err.message}\n${text}`, { cause: err });
  }
}

class Query {
  constructor(run, strings, values) {
    this.run = run;
    this.strings = strings;
    this.values = values;
  }
  // Runs when it is awaited; until then it can be part of another query.
  then(resolve, reject) {
    return (this.result ??= this.run(this)).then(resolve, reject);
  }
  catch(reject) {
    return this.then(undefined, reject);
  }
  finally(work) {
    return this.then().finally(work);
  }
}

const tag = (run) =>
  Object.assign(
    (first, ...values) => (Array.isArray(first) && first.raw ? new Query(run, first, values) : new List(first)),
    { json: (value) => JSON.stringify(value) }
  );

export const sql = Object.assign(
  tag(async (query) => {
    const database = await load();
    if (/^\s*select\b/i.test(query.strings[0])) return execute(database.$reader, query);
    return database.transaction(async () => execute(database.$writer, query));
  }),
  {
    begin: async (work) => {
      const database = await load();
      return database.transaction(() => work(tag(async (query) => execute(database.$writer, query))));
    },
  }
);
