// What a failed query was, without the driver's codes in the callers.

/** SQLite's extended result codes (https://sqlite.org/rescode.html). */
const UNIQUE = new Set([
  1555, // SQLITE_CONSTRAINT_PRIMARYKEY
  2067, // SQLITE_CONSTRAINT_UNIQUE
  2579, // SQLITE_CONSTRAINT_ROWID
]);
const FOREIGN_KEY = 787;

/** The extended result code of a failed query, if `err` (or its cause) is one. */
export function sqliteErrorCode(err: unknown): number | undefined {
  for (let e = err; e instanceof Error; e = e.cause) {
    const { code, errcode } = e as { code?: unknown; errcode?: unknown };
    if (code === "ERR_SQLITE_ERROR" && typeof errcode === "number") return errcode;
  }
  return undefined;
}

/** A unique index or primary key already has the row. */
export function isUniqueViolation(err: unknown): boolean {
  const code = sqliteErrorCode(err);
  return code !== undefined && UNIQUE.has(code);
}

/** The row a foreign key names is gone, or a row that is still referenced was deleted. */
export function isForeignKeyViolation(err: unknown): boolean {
  return sqliteErrorCode(err) === FOREIGN_KEY;
}

/**
 * A failed query. The message has SQLite's reason and the statement, never
 * the parameters: they can hold what people wrote.
 */
export class QueryError extends Error {
  readonly sql: string;

  constructor(sql: string, cause: unknown) {
    super(`${cause instanceof Error ? cause.message : String(cause)} (query: ${sql.slice(0, 500)})`, { cause });
    this.name = "QueryError";
    this.sql = sql;
  }
}

/**
 * `db()` was used to write (or to open a transaction) inside a transaction.
 * It would wait for the transaction's own lock forever.
 */
export class NestedWriteError extends Error {
  constructor(sql: string) {
    super(
      "db() was used to write inside a transaction, which would wait for itself. " +
        `Use the transaction's \`tx\` instead (query: ${sql.slice(0, 200)})`
    );
    this.name = "NestedWriteError";
  }
}
