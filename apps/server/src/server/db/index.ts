// The server's database: one SQLite file in the data directory, opened on
// first use, and created or brought up to date then (`create.ts`). How it behaves is in
// `driver.ts`; in short:
//
// - Inside `db().transaction(async (tx) => …)`, write through `tx`. Writing
//   through `db()` there throws instead of waiting forever.
// - Reading through `db()` inside a transaction sees only what was committed
//   before it.
// - Write transactions run one at a time, so a row a transaction read can't
//   change before it writes: there is no `FOR UPDATE`. Never wait for the
//   network, a process or a timer inside one: nothing else can write meanwhile.
import { mkdirSync } from "node:fs";
import path from "node:path";

import { sql, type SQL, type SQLWrapper } from "drizzle-orm";

import { assetDirectory } from "../assets.ts";
import { dataDirectory } from "../config.ts";
import { keepCopy } from "./copy.ts";
import { prepareDatabase, readScripts } from "./create.ts";
import { Database, type Transaction } from "./driver.ts";

export { afterCommit } from "./driver.ts";
export { isForeignKeyViolation, isUniqueViolation } from "./errors.ts";

export type Db = Database;
export type Tx = Transaction;

let current: Database | null = null;

/** The database; opens it on the first call. */
export function db(): Db {
  return (current ??= openDatabase(path.join(dataDirectory(), "apex.db")));
}

/** Open the database in `file`: created when there is none, migrated when it is an older version's. */
export function openDatabase(file: string): Database {
  mkdirSync(path.dirname(file), { recursive: true });
  const scripts = readScripts(assetDirectory("database"));
  return new Database(file, (writer) => prepareDatabase(writer, file, scripts, (version) => keepCopy(writer, file, version)));
}

/** Close the database, after the write in progress. A later `db()` opens it again. */
export async function closeDb(): Promise<void> {
  const open = current;
  current = null;
  await open?.close();
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Row ids are UUIDs. Anything else can't exist. */
export const isUuid = (id: unknown): id is string => typeof id === "string" && UUID.test(id);

/** The time `ms` milliseconds ago, to compare a timestamp column with. */
export const ago = (ms: number): Date => new Date(Date.now() - ms);

/** The time `ms` milliseconds from now. */
export const fromNow = (ms: number): Date => new Date(Date.now() + ms);

/**
 * Case-insensitive match against a LIKE pattern whose escape character is `\`,
 * like Postgres' `ilike`. Use it instead of Drizzle's `like` and `ilike`:
 * SQLite has no `ilike`, and its LIKE has no escape character of its own.
 */
export const ilike = (value: SQLWrapper, pattern: string): SQL =>
  // SQLite's LIKE ignores case for ASCII only; it is also much the faster one.
  /^[\x00-\x7f]*$/.test(pattern)
    ? sql`${value} like ${pattern} escape '\\'`
    : sql`unicode_ilike(${value}, ${pattern})`;

/** Whether the JSON list in `column` holds `value`. */
export const jsonIncludes = (column: SQLWrapper, value: string): SQL =>
  sql`exists (select 1 from json_each(${column}) as item where item.value = ${value})`;

/** Whether a text in the JSON list in `column` matches the LIKE pattern (`ilike`). */
export const jsonSomeIlike = (column: SQLWrapper, pattern: string): SQL =>
  sql`exists (select 1 from json_each(${column}) as item where ${ilike(sql`item.value`, pattern)})`;
