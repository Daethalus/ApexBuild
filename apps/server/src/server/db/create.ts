// Brings the database file to this version of the schema (docs/architecture.md §5.5).
// A new one is created from `database/schema.sql`; an older one gets the
// migrations it lacks. `user_version` is the number of the last one it has.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import type { Connection } from "./connection.ts";

/** `database/migrations/<version>_<name>.sql`: brings a database from the version before to `version`. */
export type Migration = { version: number; name: string; sql: string };

export type DatabaseScripts = {
  /** Creates a database of the newest version. */
  schema: string;
  /** By version, without a gap. The first is the baseline: the whole schema of version 1. */
  migrations: Migration[];
};

/** Read the scripts in `folder` (`database/`). Throws when the migrations aren't numbered 1, 2, 3, … */
export function readScripts(folder: string): DatabaseScripts {
  const directory = path.join(folder, "migrations");
  const migrations = readdirSync(directory)
    .filter((file) => file.endsWith(".sql"))
    .sort()
    .map((file, index) => {
      const match = /^(\d{4})_([a-z0-9_]+)\.sql$/.exec(file);
      if (!match || Number(match[1]) !== index + 1) {
        throw new Error(
          `database/migrations/${file} should be number ${String(index + 1).padStart(4, "0")}: ` +
            "the migrations are numbered without a gap, each number once."
        );
      }
      return { version: index + 1, name: match[2], sql: readFileSync(path.join(directory, file), "utf8") };
    });
  if (!migrations.length) throw new Error("database/migrations/ has no baseline.");
  return { schema: readFileSync(path.join(folder, "schema.sql"), "utf8"), migrations };
}

/** The message is what the log and the desktop app show. */
class OtherVersionError extends Error {
  constructor(directory: string) {
    super(
      "This database was made by another development version of ApexBuild, so this one can't open it. " +
        `Nothing in it was changed. To start fresh, quit ApexBuild and delete the folder ${directory} ` +
        "(all data in it is lost)."
    );
    this.name = "OtherVersionError";
  }
}

/** The message is what the log and the desktop app show. */
class NewerVersionError extends Error {
  constructor() {
    super(
      "This database was last used by a newer version of ApexBuild, so this one can't open it. " +
        "Nothing in it was changed. Update ApexBuild, or restore a backup made with this version."
    );
    this.name = "NewerVersionError";
  }
}

/**
 * Before there were migrations, `user_version` stood for the script that made
 * the database: a positive 31-bit number from its hash.
 */
const scriptVersion = (script: string) => createHash("sha256").update(script).digest().readUInt32BE(0) >>> 1;

const userVersion = (connection: Connection) => Number(connection.all("pragma user_version")[0].user_version);

/** The version the database has, 0 for a new file. Throws when this ApexBuild can't use it. */
function currentVersion(connection: Connection, file: string, { migrations }: DatabaseScripts): number {
  const found = userVersion(connection);
  if (found === 0) {
    if (connection.all("select 1 from sqlite_master limit 1").length) {
      throw new OtherVersionError(path.resolve(path.dirname(file)));
    }
    return 0;
  }
  if (found <= migrations.length) return found;
  if (found === scriptVersion(migrations[0].sql)) return 1;
  // A script's number is a random one below 2^31. One this small is a migration's.
  if (found < 100_000) throw new NewerVersionError();
  throw new OtherVersionError(path.resolve(path.dirname(file)));
}

/**
 * Create the database if the file is new, or bring it up to date: all of it in
 * one transaction, or nothing. Refuses one it doesn't know.
 */
export function prepareDatabase(
  connection: Connection,
  file: string,
  scripts: DatabaseScripts,
  /** Called before an older database is changed, with its version. */
  beforeUpdate?: (version: number) => void
): void {
  const { schema, migrations } = scripts;
  const newest = migrations.length;
  if (userVersion(connection) === newest) return;
  if (beforeUpdate) {
    const version = currentVersion(connection, file, scripts);
    if (version) beforeUpdate(version);
  }

  // A migration that changes a table makes it anew: create, copy, drop, rename.
  // With foreign keys on, dropping it would delete the rows that refer to it.
  // The switch does nothing inside a transaction. They are checked before the end.
  connection.exec("pragma foreign_keys = off");
  try {
    connection.exec("begin immediate");
    const found = currentVersion(connection, file, scripts);
    if (found === 0) {
      connection.exec(schema);
    } else {
      for (const migration of migrations.slice(found)) {
        try {
          connection.exec(migration.sql);
        } catch (err) {
          throw new Error(
            `The database couldn't be updated to version ${migration.version} (${migration.name}). ` +
              `Nothing in it was changed. ${(err as Error).message}`,
            { cause: err }
          );
        }
      }
    }
    const [broken] = connection.all("pragma foreign_key_check");
    if (broken) {
      throw new Error(
        `The database couldn't be updated to version ${newest}: a row of ${broken.table} refers to one of ` +
          `${broken.parent} that isn't there. Nothing in it was changed.`
      );
    }
    connection.exec(`pragma user_version = ${newest}`);
    connection.exec("commit");
  } catch (err) {
    if (connection.raw.isTransaction) connection.exec("rollback");
    throw err;
  } finally {
    connection.exec("pragma foreign_keys = on");
  }
}
