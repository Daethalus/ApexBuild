// One SQLite connection (`node:sqlite`) with a statement cache, the SQL
// functions the queries use, and the parameter types Drizzle's raw fragments
// may carry.
import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";

/** What `run()` returns. */
export type RunResult = { changes: number; lastInsertRowid: number };

const MAX_CACHED_STATEMENTS = 1_000;

/** Turns a parameter into something SQLite can bind. */
function bindable(value: unknown): SQLInputValue {
  if (value === undefined || value === null) return null;
  // Timestamps are integer milliseconds and booleans integers, also when they
  // are bound into a raw `sql` fragment, where no column encodes them.
  if (value instanceof Date) return value.getTime();
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "object" && !ArrayBuffer.isView(value)) {
    throw new TypeError(
      "A raw SQL fragment got an object or an array as a parameter. Bind JSON.stringify(value), or use inArray()."
    );
  }
  return value as SQLInputValue;
}

/** Case-insensitive LIKE with `\` as the escape character, for any alphabet. */
function unicodeIlike(value: unknown, pattern: unknown): number | null {
  if (value === null || pattern === null) return null;
  const source = String(pattern).replace(/\\([\s\S])|([%_])|([.*+?^${}()|[\]\\/])/g, (_, escaped, wild, special) => {
    if (escaped !== undefined) return escaped.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
    if (wild) return wild === "%" ? "[\\s\\S]*" : "[\\s\\S]";
    return `\\${special}`;
  });
  return new RegExp(`^${source}$`, "iu").test(String(value)) ? 1 : 0;
}

export class Connection {
  readonly raw: DatabaseSync;
  private readonly statements = new Map<string, StatementSync>();

  constructor(file: string, options: { readOnly?: boolean } = {}) {
    this.raw = new DatabaseSync(file, {
      readOnly: options.readOnly ?? false,
      enableForeignKeyConstraints: true,
      timeout: 5_000,
    });
    if (!options.readOnly) {
      // WAL survives a crash of the process with NORMAL; only a power cut can
      // lose the last commits, never corrupt the file.
      this.raw.exec("pragma journal_mode = wal; pragma synchronous = normal;");
    }
    this.raw.exec("pragma temp_store = memory; pragma cache_size = -16000;");
    // `now()` is the current time in milliseconds, like every timestamp
    // column. Deterministic, so SQLite evaluates it once per statement.
    this.raw.function("now", { deterministic: true }, () => Date.now());
    this.raw.function("unicode_ilike", { deterministic: true }, unicodeIlike);
  }

  private prepare(sql: string): StatementSync {
    let statement = this.statements.get(sql);
    if (statement) {
      // Move it to the end: the map is kept in order of last use.
      this.statements.delete(sql);
    } else {
      statement = this.raw.prepare(sql);
      if (this.statements.size >= MAX_CACHED_STATEMENTS) {
        this.statements.delete(this.statements.keys().next().value!);
      }
    }
    this.statements.set(sql, statement);
    return statement;
  }

  run(sql: string, params: unknown[] = []): RunResult {
    const result = this.prepare(sql).run(...params.map(bindable));
    return { changes: Number(result.changes), lastInsertRowid: Number(result.lastInsertRowid) };
  }

  /** Rows as objects by column name. */
  all(sql: string, params: unknown[] = []): Record<string, unknown>[] {
    const statement = this.prepare(sql);
    statement.setReturnArrays(false);
    // Plain objects: node:sqlite returns them without a prototype.
    return statement.all(...params.map(bindable)).map((row) => ({ ...row }));
  }

  /** Rows as arrays, for Drizzle's own mapping (a join may repeat a name). */
  values(sql: string, params: unknown[] = []): unknown[][] {
    const statement = this.prepare(sql);
    statement.setReturnArrays(true);
    return statement.all(...params.map(bindable)) as unknown as unknown[][];
  }

  exec(sql: string): void {
    this.raw.exec(sql);
  }

  close(): void {
    this.statements.clear();
    if (this.raw.isOpen) this.raw.close();
  }
}
