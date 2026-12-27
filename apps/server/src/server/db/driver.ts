// Drizzle over `node:sqlite`, with the rules of docs/architecture.md §5.5:
//
// - One connection writes. Whoever uses it holds the write lock: a single
//   statement for its own duration, a transaction (`BEGIN IMMEDIATE`) until it
//   commits or rolls back. So write transactions run one after another, and
//   what a transaction read can't change before it writes.
// - Reads outside a transaction use a second, read-only connection. They never
//   wait for a transaction and never see what it hasn't committed.
// - A `read only` transaction gets a connection of its own, so its queries see
//   one snapshot. It doesn't take the write lock.
// - A write through the root database inside a transaction would wait for the
//   transaction's own lock: it throws `NestedWriteError` instead.
// - Nested transactions are savepoints. Siblings started together take turns.
// - `afterCommit(tx, fn)` runs `fn` once the outermost transaction committed,
//   in commit order, and never when it (or the savepoint) rolled back.
import { AsyncLocalStorage } from "node:async_hooks";

import { type ExtractTablesWithRelations, type Query, fillPlaceholders } from "drizzle-orm";
import {
  BaseSQLiteDatabase,
  SQLiteAsyncDialect,
  SQLitePreparedQuery,
  SQLiteSession,
  SQLiteTransaction,
  type SQLiteTransactionConfig,
} from "drizzle-orm/sqlite-core";
// Drizzle's own drivers use it; it is left out of the published types.
// @ts-expect-error No declaration.
import { mapResultRow } from "drizzle-orm/utils";

import { Connection, type RunResult } from "./connection.ts";
import { NestedWriteError, QueryError } from "./errors.ts";

type NoSchema = Record<string, never>;
type NoTables = ExtractTablesWithRelations<NoSchema>;

/** Warn when a transaction keeps the write lock this long: it probably waits for something outside the database. */
const SLOW_TRANSACTION_MS = 10_000;

export type TransactionConfig = {
  /** `read only`: one consistent snapshot, without taking the write lock. */
  accessMode?: "read only" | "read write";
};

/** Runs callers one at a time, in the order they asked. */
class Mutex {
  private tail: Promise<void> = Promise.resolve();

  async acquire(): Promise<() => void> {
    const before = this.tail;
    let release!: () => void;
    this.tail = new Promise((resolve) => (release = resolve));
    await before;
    return release;
  }
}

/** One transaction or savepoint while it is open. */
class Scope {
  open = true;
  readonly parent: Scope | undefined;

  constructor(parent?: Scope) {
    this.parent = parent;
  }

  /** It, or a transaction around it, still holds the write lock. */
  get locked(): boolean {
    return this.open || (this.parent?.locked ?? false);
  }

  readonly children = new Mutex();
  /** Run after the outermost commit. Keyed, so identical signals go out once. */
  readonly hooks = new Map<unknown, () => void>();
}

/** The write transaction the current async context runs in, if any. */
const current = new AsyncLocalStorage<Scope>();

type Runner = <T>(sql: string, work: (connection: Connection) => T) => Promise<T>;

/** Statements that can't change anything, by their first word. */
const readCache = new Map<string, boolean>();

export function isReadQuery(sql: string): boolean {
  const known = readCache.get(sql);
  if (known !== undefined) return known;
  // Text, quoted names and comments can contain anything.
  const bare = sql
    .replace(/'(?:[^']|'')*'|"(?:[^"]|"")*"|--[^\n]*|\/\*[\s\S]*?\*\//g, " ")
    .trimStart()
    .replace(/^\(+\s*/, "")
    .toLowerCase();
  const read =
    /^(select|values|explain)\b/.test(bare) || (/^with\b/.test(bare) && !/\b(insert|update|delete|replace)\b/.test(bare));
  if (readCache.size > 5_000) readCache.clear();
  readCache.set(sql, read);
  return read;
}

class PreparedQuery extends SQLitePreparedQuery<any> {
  private readonly runner: Runner;
  private readonly statement: Query;
  private readonly fields: any;
  private readonly arrayMode: boolean;
  private readonly customMapper: ((rows: unknown[][]) => unknown) | undefined;

  constructor(
    runner: Runner,
    query: Query,
    fields: any,
    executeMethod: any,
    arrayMode: boolean,
    customMapper?: (rows: unknown[][]) => unknown
  ) {
    super("async", executeMethod, query);
    this.runner = runner;
    this.statement = query;
    this.fields = fields;
    this.arrayMode = arrayMode;
    this.customMapper = customMapper;
  }

  private onConnection<T>(placeholders: Record<string, unknown> | undefined, work: (c: Connection, params: unknown[]) => T) {
    const { sql } = this.statement;
    const params = fillPlaceholders(this.statement.params, placeholders ?? {});
    return this.runner(sql, (connection) => {
      try {
        return work(connection, params);
      } catch (err) {
        throw new QueryError(sql, err);
      }
    });
  }

  run(placeholders?: Record<string, unknown>): Promise<RunResult> {
    return this.onConnection(placeholders, (c, params) => c.run(this.statement.sql, params));
  }

  async all(placeholders?: Record<string, unknown>): Promise<any> {
    if (!this.fields && !this.customMapper) {
      return this.onConnection(placeholders, (c, params) => c.all(this.statement.sql, params));
    }
    const rows = await this.values(placeholders);
    if (this.customMapper) return this.customMapper(rows);
    const { joinsNotNullableMap } = this as unknown as { joinsNotNullableMap?: Record<string, boolean> };
    return rows.map((row) => mapResultRow(this.fields, row, joinsNotNullableMap));
  }

  async get(placeholders?: Record<string, unknown>): Promise<any> {
    return (await this.all(placeholders))[0];
  }

  values(placeholders?: Record<string, unknown>): Promise<unknown[][]> {
    return this.onConnection(placeholders, (c, params) => c.values(this.statement.sql, params));
  }

  /** @internal */
  isResponseInArrayMode(): boolean {
    return this.arrayMode;
  }
}

class Session extends SQLiteSession<"async", RunResult, NoSchema, NoTables> {
  private readonly runner: Runner;

  constructor(dialect: SQLiteAsyncDialect, runner: Runner) {
    super(dialect);
    this.runner = runner;
  }

  prepareQuery(query: Query, fields: any, executeMethod: any, arrayMode: boolean, customMapper?: any): any {
    return new PreparedQuery(this.runner, query, fields, executeMethod, arrayMode, customMapper);
  }

  transaction(): never {
    throw new Error("Transactions are opened by Database.transaction or Transaction.transaction.");
  }
}

/** A write transaction, a savepoint in one, or a read-only snapshot. */
export class Transaction extends SQLiteTransaction<"async", RunResult, NoSchema, NoTables> {
  /** @internal */
  readonly scope: Scope;
  private readonly connection: Connection;
  private readonly asyncDialect: SQLiteAsyncDialect;
  private readonly depth: number;

  constructor(dialect: SQLiteAsyncDialect, connection: Connection, scope: Scope, depth = 0) {
    const runner: Runner = async (sql, work) => {
      if (!scope.open) throw new QueryError(sql, new Error("The transaction has already ended"));
      return work(connection);
    };
    super("async", dialect, new Session(dialect, runner), undefined, depth);
    this.scope = scope;
    this.connection = connection;
    this.asyncDialect = dialect;
    this.depth = depth;
  }

  /** A savepoint: rolls back on its own when `work` throws. */
  override async transaction<T>(
    work: (tx: Transaction) => Promise<T>,
    _config?: SQLiteTransactionConfig | TransactionConfig
  ): Promise<T> {
    const release = await this.scope.children.acquire();
    try {
      if (!this.scope.open) throw new QueryError("savepoint", new Error("The transaction has already ended"));
      const name = `sp${this.depth}`;
      const scope = new Scope(this.scope);
      const tx = new Transaction(this.asyncDialect, this.connection, scope, this.depth + 1);
      this.connection.exec(`savepoint ${name}`);
      try {
        const result = await (current.getStore() ? current.run(scope, () => work(tx)) : work(tx));
        scope.open = false;
        this.connection.exec(`release savepoint ${name}`);
        for (const [key, hook] of scope.hooks) if (!this.scope.hooks.has(key)) this.scope.hooks.set(key, hook);
        return result;
      } catch (err) {
        scope.open = false;
        if (this.connection.raw.isTransaction) {
          this.connection.exec(`rollback to savepoint ${name}; release savepoint ${name}`);
        }
        throw err;
      }
    } finally {
      release();
    }
  }
}

export class Database extends BaseSQLiteDatabase<"async", RunResult, NoSchema, NoTables> {
  /** The connection that writes. Only for creating the database and the tests. */
  readonly $writer: Connection;
  private readonly $reader: Connection;
  private readonly $file: string;
  private readonly $lock: Mutex;
  private readonly $dialect: SQLiteAsyncDialect;
  private readonly $snapshots: Connection[] = [];
  private $closed = false;

  constructor(file: string, prepare?: (writer: Connection) => void) {
    const dialect = new SQLiteAsyncDialect();
    const writer = new Connection(file);
    let reader: Connection;
    try {
      // Before the reader opens: it needs the file to exist.
      prepare?.(writer);
      reader = new Connection(file, { readOnly: true });
    } catch (err) {
      writer.close();
      throw err;
    }
    const lock = new Mutex();
    const runner: Runner = async (sql, work) => {
      if (isReadQuery(sql)) return work(reader);
      if (current.getStore()?.locked) throw new NestedWriteError(sql);
      const release = await lock.acquire();
      try {
        return work(writer);
      } finally {
        release();
      }
    };
    super("async", dialect, new Session(dialect, runner), undefined);
    this.$file = file;
    this.$writer = writer;
    this.$reader = reader;
    this.$lock = lock;
    this.$dialect = dialect;
  }

  override async transaction<T>(
    work: (tx: Transaction) => Promise<T>,
    config?: SQLiteTransactionConfig | TransactionConfig
  ): Promise<T> {
    if (config && "accessMode" in config && config.accessMode === "read only") return this.snapshot(work);
    if (current.getStore()?.locked) throw new NestedWriteError("begin immediate");

    // Points at the caller if the transaction turns out to be slow.
    const origin = new Error("The transaction started");
    const release = await this.$lock.acquire();
    const slow = setTimeout(() => {
      console.warn(
        `[db] A transaction has held the write lock for ${SLOW_TRANSACTION_MS / 1000} s; nothing else can write.`,
        origin.stack
      );
    }, SLOW_TRANSACTION_MS);
    slow.unref();
    try {
      const scope = new Scope();
      const tx = new Transaction(this.$dialect, this.$writer, scope);
      let result: T;
      this.$writer.exec("begin immediate");
      try {
        result = await current.run(scope, () => work(tx));
        scope.open = false;
        this.$writer.exec("commit");
      } catch (err) {
        scope.open = false;
        // SQLite may have rolled back by itself (e.g. a full disk).
        if (this.$writer.raw.isTransaction) this.$writer.exec("rollback");
        throw err;
      }
      // Still under the lock, so hooks run in commit order.
      for (const hook of scope.hooks.values()) runHook(hook);
      return result;
    } finally {
      clearTimeout(slow);
      release();
    }
  }

  /** `work` on one consistent snapshot, on a connection of its own. */
  private async snapshot<T>(work: (tx: Transaction) => Promise<T>): Promise<T> {
    if (this.$closed) throw new Error("The database is closed");
    const connection = this.$snapshots.pop() ?? new Connection(this.$file, { readOnly: true });
    const scope = new Scope();
    try {
      connection.exec("begin");
      return await work(new Transaction(this.$dialect, connection, scope));
    } finally {
      scope.open = false;
      if (connection.raw.isTransaction) connection.exec("rollback");
      if (this.$closed || this.$snapshots.length >= 4) connection.close();
      else this.$snapshots.push(connection);
    }
  }

  /** Wait for the write in progress, then close every connection. */
  async close(timeoutMs = 2_000): Promise<void> {
    if (this.$closed) return;
    this.$closed = true;
    let timer: NodeJS.Timeout | undefined;
    const lock = this.$lock.acquire();
    await Promise.race([
      lock,
      new Promise<void>((resolve) => (timer = setTimeout(resolve, timeoutMs))),
    ]);
    clearTimeout(timer);
    this.$reader.close();
    for (const connection of this.$snapshots.splice(0)) connection.close();
    // Last, so it is the one that folds the WAL back into the file.
    this.$writer.close();
    // Whoever still waits to write gets an error instead of waiting forever.
    void lock.then((release) => release());
  }
}

/**
 * Run `hook` when the transaction has committed; at once for the root
 * database, whose statements commit on their own. `key` deduplicates.
 */
export function afterCommit(conn: Database | Transaction, hook: () => void, key: unknown = hook): void {
  if (conn instanceof Transaction) conn.scope.hooks.set(key, hook);
  else runHook(hook);
}

function runHook(hook: () => void) {
  try {
    hook();
  } catch (err) {
    console.error("[db] An after-commit hook failed:", err);
  }
}
