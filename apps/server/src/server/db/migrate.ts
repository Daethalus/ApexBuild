// Applies the migrations drizzle-kit wrote to `drizzle/`, in order, each once.
// Like Drizzle's own migrator, but synchronous, and with foreign keys off
// while a migration rebuilds a table: SQLite ignores that pragma inside a
// transaction, where Drizzle would set it.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";

import type { Connection } from "./connection.ts";

type Journal = { entries: { tag: string; when: number }[] };

/** A migration failed and was undone. The message is what the log and the desktop app show. */
class MigrationError extends Error {
  constructor(tag: string, cause: unknown) {
    super(
      `The database couldn't be upgraded to this version (migration ${tag}). Nothing in it was changed, ` +
        `so the version used before still opens it. Reason: ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause }
    );
    this.name = "MigrationError";
  }
}

/** Bring the database up to date. Everything pending is one transaction: all of it applies, or none. */
export function migrate(connection: Connection, folder: string): void {
  const journal = JSON.parse(readFileSync(path.join(folder, "meta", "_journal.json"), "utf8")) as Journal;
  connection.exec("pragma foreign_keys = off");
  let current: string | undefined;
  try {
    connection.exec("begin immediate");
    try {
      connection.exec(
        "create table if not exists `__drizzle_migrations` (`id` integer primary key, `hash` text not null, `created_at` integer)"
      );
      const [last] = connection.values("select max(`created_at`) from `__drizzle_migrations`");
      const applied = Number(last?.[0] ?? 0);
      const known = journal.entries.at(-1)?.when ?? 0;
      if (applied > known) {
        throw new Error("This database was written by a newer version of ApexBuild. Update the server to open it.");
      }
      const pending = journal.entries.filter((entry) => entry.when > applied);
      for (const entry of pending) {
        current = entry.tag;
        const text = readFileSync(path.join(folder, `${entry.tag}.sql`), "utf8");
        for (const statement of text.split("--> statement-breakpoint")) {
          if (statement.trim()) connection.exec(statement);
        }
        connection.run("insert into `__drizzle_migrations` (`hash`, `created_at`) values (?, ?)", [
          createHash("sha256").update(text).digest("hex"),
          entry.when,
        ]);
      }
      if (pending.length) {
        const broken = connection.all("pragma foreign_key_check");
        if (broken.length) throw new Error(`A migration left ${broken.length} rows without the row they refer to.`);
      }
      connection.exec("commit");
    } catch (err) {
      if (connection.raw.isTransaction) connection.exec("rollback");
      throw current ? new MigrationError(current, err) : err;
    }
  } finally {
    connection.exec("pragma foreign_keys = on");
  }
}
