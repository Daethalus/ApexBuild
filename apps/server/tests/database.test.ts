// The script that creates the database (docs/architecture.md §5.5): it matches
// `schema.ts`, applies completely or not at all, and a database from another
// version of it is refused and left as it is. A data directory the server can't
// write to is named, with the user and what to do.
import { dataDir } from "./helpers/env.ts";
import { startOn } from "./helpers/process.ts";

import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { databaseScript, SCHEMA_SCRIPT } from "../scripts/generate-database.ts";
import { Connection } from "../src/server/db/connection.ts";
import { createDatabase } from "../src/server/db/create.ts";
import { unwritableMessage } from "../src/server/data-directory.ts";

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

// Root ignores permissions, so as root the server runs as "nobody" instead.
const root = process.getuid?.() === 0;
const serverUser = root ? { uid: 65534, gid: 65534 } : {};
const noPermissions = process.platform === "win32" && "Windows folders have no permission bits";

for (const [name, locked] of [["data folder", "."], ["database file", "apex.db"]]) {
  test(`a ${name} the server can't write to stops the start and says what to do`, { skip: noPermissions }, async (t) => {
    const directory = path.join(dataDir, `locked-${name.replace(" ", "-")}`);
    mkdirSync(directory);
    // "nobody" must get through to it.
    if (root) chmodSync(dataDir, 0o755);
    if (locked === "apex.db") {
      writeFileSync(path.join(directory, locked), "");
      chmodSync(path.join(directory, locked), 0o444);
      // The folder itself is the server's to write.
      chmodSync(directory, root ? 0o777 : 0o700);
    } else {
      chmodSync(directory, root ? 0o755 : 0o500);
    }
    t.after(() => chmodSync(directory, 0o700));

    const server = await startOn(directory, {}, serverUser);
    assert.equal(await server.exited, 1);
    const uid = serverUser.uid ?? process.getuid!();
    const gid = serverUser.gid ?? process.getgid!();
    assert.equal(
      server.errors().trim(),
      `ApexBuild couldn't start: The server, which runs as user ${uid}, can't write to its data folder ${directory}. ` +
        `Run \`sudo chown -R ${uid}:${gid} "${directory}"\` (in Docker: on the host's folder mounted there), then start again.`
    );
  });
}

test("without user ids (Windows) and on a read-only disk the message still says what to do", () => {
  assert.equal(
    unwritableMessage("C:\\data", "EPERM", undefined),
    "The server can't write to its data folder C:\\data. " +
      "Give its account write access to the folder and everything in it, then start again."
  );
  assert.equal(
    unwritableMessage("/data", "EROFS", { uid: 1000, gid: 1000 }),
    "The server, which runs as user 1000, can't write to its data folder /data: it is read-only. " +
      "Make it writable, then start again."
  );
});

const broken = {
  "is not one": [(file: string) => writeFileSync(file, "not a database, ".repeat(100)), "file is not a database"],
  "can't be opened for another reason": [(file: string) => mkdirSync(file), "unable to open database file"],
} as const;

for (const [name, [make, message]] of Object.entries(broken)) {
  test(`a database file that ${name} keeps SQLite's own message`, async () => {
    const directory = path.join(dataDir, name.replaceAll(/[ ']/g, "-"));
    mkdirSync(directory);
    make(path.join(directory, "apex.db"));
    const server = await startOn(directory);
    assert.equal(await server.exited, 1);
    assert.equal(server.errors().trim(), `ApexBuild couldn't start: ${message}`);
  });
}
