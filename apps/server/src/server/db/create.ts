// Creates a new database from `database/schema.sql`. Until the first release
// there are no migrations (docs/architecture.md §5.5): a database is opened
// only by a version with the same script, told by its `user_version`.
import { createHash } from "node:crypto";
import path from "node:path";

import type { Connection } from "./connection.ts";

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

/**
 * Create the database with `script` if the file is new: all of it in one
 * transaction, or nothing. Refuses one that another script made.
 */
export function createDatabase(connection: Connection, file: string, script: string): void {
  // A positive 31-bit number that stands for the script.
  const version = createHash("sha256").update(script).digest().readUInt32BE(0) >>> 1;
  connection.exec("begin immediate");
  try {
    const found = connection.all("pragma user_version")[0].user_version;
    if (found !== version) {
      if (found !== 0 || connection.all("select 1 from sqlite_master limit 1").length) {
        throw new OtherVersionError(path.resolve(path.dirname(file)));
      }
      connection.exec(script);
      connection.exec(`pragma user_version = ${version}`);
    }
    connection.exec("commit");
  } catch (err) {
    if (connection.raw.isTransaction) connection.exec("rollback");
    throw err;
  }
}
