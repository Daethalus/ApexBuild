// The script that creates the database (docs/architecture.md §5.5): it matches
// `schema.ts`, applies completely or not at all, and a database from another
// version of it is refused and left as it is.
import { dataDir } from "./helpers/env.ts";
import { startOn } from "./helpers/process.ts";

import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { databaseScript, SCHEMA_SCRIPT } from "../scripts/generate-database.ts";
import { Connection } from "../src/server/db/connection.ts";
import { createDatabase } from "../src/server/db/create.ts";

const script = readFileSync(SCHEMA_SCRIPT, "utf8");

const contents = (connection: Connection) => ({
  version: connection.all("pragma user_version")[0].user_version,
  schema: connection.all("select * from sqlite_master order by name"),
});

test("database/schema.sql matches schema.ts and database/search.sql", async () => {
  assert.equal(script, await databaseScript(), "Run `npm run db:generate -w apps/server`.");
});

test("a new database is created completely or not at all", () => {
  const file = path.join(dataDir, "new.db");
  const connection = new Connection(file);
  assert.throws(() => createDatabase(connection, file, `${script}\nnot sql;`), /syntax error/);
  assert.deepEqual(contents(connection), { version: 0, schema: [] });

  createDatabase(connection, file, script);
  const created = contents(connection);
  assert.ok(created.schema.some((entry) => entry.name === "knowledge_search_insert"));
  // Opening it again changes nothing.
  createDatabase(connection, file, script);
  assert.deepEqual(contents(connection), created);
  connection.close();
});

const others = {
  "made by another script": (connection: Connection) => createDatabase(connection, "-", `${script}\n-- changed`),
  "with tables but no version": (connection: Connection) => connection.exec("create table users (id text)"),
};

for (const [name, make] of Object.entries(others)) {
  test(`a database ${name} stops the start, says why and stays as it was`, async () => {
    const directory = path.join(dataDir, name.replaceAll(" ", "-"));
    mkdirSync(directory);
    const file = path.join(directory, "apex.db");
    const connection = new Connection(file);
    make(connection);
    const before = contents(connection);
    connection.close();

    const server = await startOn(directory);
    assert.equal(await server.exited, 1);
    assert.equal(
      server.errors().trim(),
      "ApexBuild couldn't start: This database was made by another development version of ApexBuild, " +
        "so this one can't open it. Nothing in it was changed. To start fresh, quit ApexBuild and delete " +
        `the folder ${directory} (all data in it is lost).`
    );
    const after = new Connection(file);
    assert.deepEqual(contents(after), before);
    after.close();
  });
}
