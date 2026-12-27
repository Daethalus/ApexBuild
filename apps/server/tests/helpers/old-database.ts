// Databases as earlier versions left them: at the state after any migration,
// filled with rows. For the tests that an upgrade keeps everything.
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { getTableColumns, getTableName, is } from "drizzle-orm";
import { SQLiteTable } from "drizzle-orm/sqlite-core";

import { assetDirectory } from "../../src/server/assets.ts";
import { Connection } from "../../src/server/db/connection.ts";
import { migrate } from "../../src/server/db/migrate.ts";
import * as schema from "../../src/server/db/schema.ts";

type Row = Record<string, unknown>;
type Column = { name: string; type: string; notnull: number; dflt_value: string | null; pk: number };
type ForeignKey = { table: string; from: string; to: string | null };

const JOURNAL = path.join("meta", "_journal.json");

/** The migrations' names, oldest first. */
export const migrations = (
  JSON.parse(readFileSync(path.join(assetDirectory("drizzle"), JOURNAL), "utf8")) as { entries: { tag: string }[] }
).entries.map((entry) => entry.tag);

/** An empty database in `file` as the version whose newest migration is `last` made it. */
export function databaseAt(file: string, last: string): Connection {
  const folder = mkdtempSync(path.join(tmpdir(), "apexbuild-migrations-"));
  try {
    cpSync(assetDirectory("drizzle"), folder, { recursive: true });
    const journal = JSON.parse(readFileSync(path.join(folder, JOURNAL), "utf8"));
    journal.entries = journal.entries.slice(0, migrations.indexOf(last) + 1);
    if (!journal.entries.length) throw new Error(`No migration ${last}`);
    writeFileSync(path.join(folder, JOURNAL), JSON.stringify(journal));
    const connection = new Connection(file);
    migrate(connection, folder);
    return connection;
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

/** The tables with rows of their own, without the full-text index and the migrations' own. */
export const tablesOf = (connection: Connection): string[] =>
  connection
    .all("select name from pragma_table_list where schema = 'main' and type = 'table' order by name")
    .map((row) => String(row.name))
    .filter((name) => !/^(sqlite_|__drizzle)/.test(name));

export const insert = (connection: Connection, table: string, row: Row): void => {
  const names = Object.keys(row);
  connection.run(
    `insert into "${table}" (${names.map((name) => `"${name}"`).join(", ")}) values (${names.map(() => "?").join(", ")})`,
    names.map((name) => {
      const value = row[name];
      return value !== null && typeof value === "object" ? JSON.stringify(value) : value;
    })
  );
};
/** Values that mean something to a migration: every workspace has an admin, and 0004 would make one. */
const VALUES: Record<string, unknown> = { "workspace_members.role": "admin" };

/** What the newest schema knows of a column: which values it takes, or that it holds JSON. */
const known = new Map<string, { enumValues?: readonly string[]; dataType: string }>();
for (const table of Object.values(schema)) {
  if (!is(table, SQLiteTable)) continue;
  for (const column of Object.values(getTableColumns(table))) {
    known.set(`${getTableName(table)}.${column.name}`, column);
  }
}

/** Tables whose CHECK allows only the row with id 1. */
const ONE_ROW = new Set(["control_plane", "github_app", "server_settings"]);
/** Tables whose CHECK wants a value in a column that may be null. */
const NEEDS_MORE = new Set(["git_credentials"]);

/**
 * Put rows in every table there is, whichever tables that are: row 0 and 1
 * with a value in every column, row 2 with only the required ones. A row
 * refers to the rows of the same number, or, in its own table, to the one before.
 */
export function fill(connection: Connection): void {
  const columnsOf = (table: string) => connection.all(`pragma table_info("${table}")`) as unknown as Column[];
  const keysOf = (table: string) => connection.all(`pragma foreign_key_list("${table}")`) as unknown as ForeignKey[];
  const value = (table: string, column: Column, n: number): unknown => {
    const key = keysOf(table).find((candidate) => candidate.from === column.name);
    if (key) {
      const target = columnsOf(key.table).find((other) => (key.to ? other.name === key.to : other.pk === 1))!;
      if (key.table !== table) return value(key.table, target, n);
      return n ? value(table, target, n - 1) : null;
    }
    const { name, type } = column;
    if (`${table}.${name}` in VALUES) return VALUES[`${table}.${name}`];
    if (/int/i.test(type) && name === "id") return n + 1;
    if (/int/i.test(type)) return name.endsWith("_at") ? 1_790_000_000_000 + n : n;
    const { enumValues, dataType } = known.get(`${table}.${name}`) ?? {};
    if (enumValues?.length) return enumValues[0];
    if (dataType === "json") return "[]";
    // A value the column may have, e.g. a kind.
    const byDefault = /^'(.+)'$/.exec(column.dflt_value ?? "");
    if (byDefault) return byDefault[1];
    if (name === "id") {
      const hex = Buffer.from(table).toString("hex").padEnd(20, "0").slice(0, 20);
      return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(12, 15)}-8${hex.slice(15, 18)}-${String(n).padStart(12, "0")}`;
    }
    return `${table}.${name}-${n}`;
  };
  // A row may come before the one it refers to.
  connection.exec("pragma foreign_keys = off");
  for (const table of tablesOf(connection)) {
    const columns = columnsOf(table);
    const add = (n: number, some: Column[]) =>
      insert(connection, table, Object.fromEntries(some.map((column) => [column.name, value(table, column, n)])));
    add(0, columns);
    if (ONE_ROW.has(table)) continue;
    add(1, columns);
    add(2, NEEDS_MORE.has(table) ? columns : columns.filter((column) => column.pk || column.notnull));
  }
  connection.exec("pragma foreign_keys = on");
  const broken = connection.all("pragma foreign_key_check");
  if (broken.length) throw new Error(`The filled rows don't fit together: ${JSON.stringify(broken[0])}`);
}

/** Every row of every table, to compare. `columns` picks the ones an earlier dump had. */
export function dump(connection: Connection, columns?: Map<string, string[]>): Map<string, Row[]> {
  const tables = columns ? [...columns.keys()] : tablesOf(connection);
  return new Map(
    tables.map((table) => {
      const names = columns?.get(table)?.map((name) => `"${name}"`).join(", ") ?? "*";
      const rows = connection.all(`select ${names} from "${table}"`);
      return [table, rows.sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1))];
    })
  );
}
