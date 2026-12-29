// Writes `database/schema.sql`, the script that creates the database: the
// tables and indexes of `schema.ts`, then what Drizzle can't describe
// (`database/search.sql`) and the row a new database starts with
// (`database/installation.sql`). Run it after changing any of them:
// `npm run db:generate -w apps/server`. A database people already have needs a
// migration as well (`database/migrations/`, docs/architecture.md §5.5).
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

import * as schema from "../src/server/db/schema.ts";

// Its ES module build doesn't run in Node.
const { generateSQLiteDrizzleJson, generateSQLiteMigration } = createRequire(import.meta.url)(
  "drizzle-kit/api"
) as typeof import("drizzle-kit/api");

const folder = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "database");

export const SCHEMA_SCRIPT = path.join(folder, "schema.sql");

export async function databaseScript(): Promise<string> {
  const statements = await generateSQLiteMigration(
    await generateSQLiteDrizzleJson({}),
    await generateSQLiteDrizzleJson(schema)
  );
  return [
    "-- Generated from src/server/db/schema.ts, database/search.sql and database/installation.sql by\n-- `npm run db:generate -w apps/server`. Don't edit it.\n",
    ...statements.map((statement) => `${statement.trim()}\n`),
    readFileSync(path.join(folder, "search.sql"), "utf8"),
    readFileSync(path.join(folder, "installation.sql"), "utf8"),
  ].join("\n");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  writeFileSync(SCHEMA_SCRIPT, await databaseScript());
}
