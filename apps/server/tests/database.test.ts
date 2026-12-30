// The scripts that make the database (docs/architecture.md §5.5): `schema.sql`
// matches `schema.ts`, and the migrations lead to the same schema. A database is
// created or updated completely or not at all, and one this version doesn't know is
// refused and left as it is. A data directory the server can't
// write to is named, with the user and what to do.
import { dataDir } from "./helpers/env.ts";
import { startOn } from "./helpers/process.ts";

import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { databaseScript } from "../scripts/generate-database.ts";
import { assetDirectory } from "../src/server/assets.ts";
import { Connection } from "../src/server/db/connection.ts";
import { copiesFolder, keepCopy } from "../src/server/db/copy.ts";
import { type DatabaseScripts, type Migration, prepareDatabase, readScripts } from "../src/server/db/create.ts";
import { unwritableMessage } from "../src/server/data-directory.ts";

const scripts = readScripts(assetDirectory("database"));
const newest = scripts.migrations.length;

/** `user_version` of the databases the baseline's script made before there were migrations. */
const BASELINE_HASH = 973_225_947;

let files = 0;
const newFile = () => path.join(dataDir, `test-${++files}.db`);

const contents = (connection: Connection) => ({
  version: connection.all("pragma user_version")[0].user_version,
  schema: connection.all("select * from sqlite_master order by name"),
});

/** `CHECK(…)` of a table's SQL, up to the matching parenthesis. */
function checks(sql: string): string[] {
  const found: string[] = [];
  for (const match of sql.matchAll(/\bcheck\s*\(/gi)) {
    let depth = 1;
    let end = match.index + match[0].length;
    for (const start = end; depth && end < sql.length; end++) {
      if (sql[end] === "(") depth++;
      else if (sql[end] === ")") depth--;
      if (!depth) found.push(sql.slice(start, end).replace(/["`\s]/g, ""));
    }
  }
  return found.sort();
}

/**
 * What the database can hold, however it was made: a column that was added is the
 * last one, and SQLite keeps the text of the statement that made each thing.
 */
function structure(connection: Connection) {
  const plain = (sql: unknown) => String(sql).replace(/["`]/g, "").replace(/\s+/g, " ").trim();
  const things = connection.all("select type, name, tbl_name, sql from sqlite_master where name not like 'sqlite_%'");
  return Object.fromEntries(
    things
      .map(({ type, name, sql }): [string, unknown] => {
        if (type !== "table" || /^create virtual/i.test(String(sql))) return [`${type} ${name}`, plain(sql)];
        const columns = connection.all(`select name, type, "notnull", dflt_value, pk from pragma_table_xinfo('${name}')`);
        const references = connection
          .all(`select "from", "table", "to", on_update, on_delete from pragma_foreign_key_list('${name}')`)
          .map((row) => JSON.stringify(row));
        return [
          `table ${name}`,
          {
            columns: Object.fromEntries(columns.map(({ name: column, ...rest }) => [column, rest])),
            references: references.sort(),
            checks: checks(String(sql)),
          },
        ];
      })
      .sort(([a], [b]) => (a < b ? -1 : 1))
  );
}

test("database/schema.sql matches schema.ts and database/search.sql", async () => {
  assert.equal(scripts.schema, await databaseScript(), "Run `npm run db:generate -w apps/server`.");
});

test("the migrations lead to the schema of schema.sql", () => {
  const created = new Connection(newFile());
  prepareDatabase(created, "-", scripts);
  const migrated = new Connection(newFile());
  prepareDatabase(migrated, "-", { schema: scripts.migrations[0].sql, migrations: scripts.migrations.slice(0, 1) });
  prepareDatabase(migrated, "-", scripts);
  assert.deepEqual(contents(migrated).version, newest);
  assert.deepEqual(
    structure(migrated),
    structure(created),
    "The schema changed: add database/migrations/<next number>_<name>.sql, which changes a database people already have " +
      "(docs/architecture.md §5.5). Never edit a migration that is on main."
  );
  created.close();
  migrated.close();
});

test("a new database is created completely or not at all", () => {
  const file = newFile();
  const connection = new Connection(file);
  assert.throws(
    () => prepareDatabase(connection, file, { ...scripts, schema: `${scripts.schema}\nnot sql;` }),
    /syntax error/
  );
  assert.deepEqual(contents(connection), { version: 0, schema: [] });

  prepareDatabase(connection, file, scripts);
  const created = contents(connection);
  assert.equal(created.version, newest);
  assert.ok(created.schema.some((entry) => entry.name === "knowledge_search_insert"));
  // Opening it again changes nothing.
  prepareDatabase(connection, file, scripts);
  assert.deepEqual(contents(connection), created);
  connection.close();
});

const PARENTS = "create table parents (id text primary key, name text);";
const CHILDREN = "create table children (id text primary key, parent text not null references parents (id) on delete cascade);";

/** Scripts of a small schema: its baseline, then `steps`. */
const small = (...steps: string[]): DatabaseScripts => ({
  schema: "",
  migrations: [`${PARENTS}\n${CHILDREN}`, ...steps].map(
    (sql, index): Migration => ({ version: index + 1, name: `step_${index + 1}`, sql })
  ),
});

/** A database of the small schema's first version, with a row in each table. */
function filled(): Connection {
  const connection = new Connection(newFile());
  prepareDatabase(connection, "-", { schema: `${PARENTS}\n${CHILDREN}`, migrations: small().migrations });
  connection.exec("insert into parents values ('p', 'Ada'); insert into children values ('c', 'p');");
  return connection;
}

const REBUILD =
  "create table new_parents (id text primary key, name text not null, age integer);" +
  "insert into new_parents select id, name, null from parents;" +
  "drop table parents;" +
  "alter table new_parents rename to parents;";

test("a database gets the migrations it lacks, in order, and keeps its rows", () => {
  const connection = filled();
  // The second step needs the first. A table that is made anew keeps the rows that refer to it.
  prepareDatabase(connection, "-", small(REBUILD, "update parents set age = 36;"));
  assert.equal(contents(connection).version, 3);
  assert.deepEqual(connection.all("select * from parents"), [{ id: "p", name: "Ada", age: 36 }]);
  assert.deepEqual(connection.all("select * from children"), [{ id: "c", parent: "p" }]);
  // Foreign keys count again afterwards.
  assert.throws(() => connection.exec("insert into children values ('d', 'nobody')"), /FOREIGN KEY/);
  connection.exec("delete from parents");
  assert.deepEqual(connection.all("select * from children"), []);
  connection.close();
});

test("before an older database is changed it is copied, and only then", () => {
  const file = path.join(mkdtempSync(path.join(dataDir, "copy-")), "apex.db");
  const folder = copiesFolder(file);
  const open = (steps: string[], now: string) => {
    const connection = new Connection(file);
    prepareDatabase(connection, file, { ...small(...steps), schema: `${PARENTS}\n${CHILDREN}` }, (version) => keepCopy(connection, file, version, new Date(now)));
    return connection;
  };
  const first = open([], "2030-01-01T00:00:00.000Z");
  // Still in the WAL: SQLite has to make the copy.
  first.exec("insert into parents values ('p', 'Ada'); insert into children values ('c', 'p');");
  first.close();
  open([], "2030-01-02T00:00:00.000Z").close();
  assert.ok(!existsSync(folder), "a new one and one that is up to date aren't copied");

  mkdirSync(folder);
  for (const name of ["apex-20290101T000000Z-v1.db", "apex-20290102T000000Z-sha-0.db", "mine.db", "apex-x.db.part"]) writeFileSync(path.join(folder, name), "");
  const changed = open([REBUILD], "2030-01-03T00:00:00.000Z");
  assert.equal(contents(changed).version, 2);
  changed.close();
  assert.deepEqual(readdirSync(folder).sort(), ["apex-20290102T000000Z-sha-0.db", "apex-20300103T000000Z-v1.db", "mine.db"]);
  const copy = new Connection(path.join(folder, "apex-20300103T000000Z-v1.db"), { readOnly: true });
  assert.equal(contents(copy).version, 1);
  assert.deepEqual(copy.all("select * from parents"), [{ id: "p", name: "Ada" }]);
  copy.close();
});

test("a copy that can't be made doesn't keep the server from starting", () => {
  const file = path.join(mkdtempSync(path.join(dataDir, "copy-")), "apex.db");
  const connection = new Connection(file);
  prepareDatabase(connection, file, { ...small(), schema: `${PARENTS}\n${CHILDREN}` });
  // A file where the folder should be.
  writeFileSync(copiesFolder(file), "");
  prepareDatabase(connection, file, small(REBUILD), (version) => keepCopy(connection, file, version));
  assert.equal(contents(connection).version, 2);
  connection.close();
});

for (const [name, last, message] of [
  ["fails", "not sql;", /updated to version 3 \(step_3\)\. Nothing in it was changed\. .*syntax error/],
  ["leaves a row without what it refers to", "delete from parents;", /a row of children refers to one of parents that isn't there/],
] as const) {
  test(`a migration that ${name} changes nothing, nor do the ones before it`, () => {
    const connection = filled();
    const before = contents(connection);
    assert.throws(() => prepareDatabase(connection, "-", small(REBUILD, last)), message);
    assert.deepEqual(contents(connection), before);
    assert.deepEqual(connection.all("select * from children"), [{ id: "c", parent: "p" }]);
    assert.throws(() => connection.exec("insert into children values ('d', 'nobody')"), /FOREIGN KEY/);
    connection.close();
  });
}

test("a database from before there were migrations is one of the baseline's version", () => {
  const connection = filled();
  // `user_version` was a number from the hash of the script that made the database.
  connection.exec("pragma user_version = 1476321297");
  assert.throws(() => prepareDatabase(connection, "-", small(REBUILD)), /another development version/);

  const real = new Connection(newFile());
  prepareDatabase(real, "-", scripts);
  real.exec(`pragma user_version = ${BASELINE_HASH}`);
  // Only its number is looked at, and only the baseline's counts as version 1.
  prepareDatabase(real, "-", { ...scripts, migrations: scripts.migrations.slice(0, 1) });
  assert.equal(contents(real).version, 1);
  connection.close();
  real.close();
});

test("the migrations are numbered without a gap, each number once", () => {
  for (const [names, wrong] of [
    [["0001_baseline.sql", "0003_later.sql"], "0003_later.sql"],
    [["0001_baseline.sql", "0002_one.sql", "0002_two.sql"], "0002_two.sql"],
  ] as const) {
    const folder = mkdtempSync(path.join(dataDir, "scripts-"));
    mkdirSync(path.join(folder, "migrations"));
    writeFileSync(path.join(folder, "schema.sql"), "");
    for (const name of names) writeFileSync(path.join(folder, "migrations", name), "");
    assert.throws(() => readScripts(folder), new RegExp(`${wrong} should be number`));
  }
});

const DEVELOPMENT = (directory: string) =>
  "This database was made by another development version of ApexBuild, " +
  "so this one can't open it. Nothing in it was changed. To start fresh, quit ApexBuild and delete " +
  `the folder ${directory} (all data in it is lost).`;
const NEWER = () =>
  "This database was last used by a newer version of ApexBuild, so this one can't open it. " +
  "Nothing in it was changed. Update ApexBuild, or restore a backup made with this version.";

const others = {
  "made by another script": [(c: Connection) => c.exec("create table users (id text); pragma user_version = 1476321297"), DEVELOPMENT],
  "with tables but no version": [(c: Connection) => c.exec("create table users (id text)"), DEVELOPMENT],
  "of a newer version": [(c: Connection) => c.exec(`create table users (id text); pragma user_version = ${newest + 1}`), NEWER],
} as const;

for (const [name, [make, message]] of Object.entries(others)) {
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
    assert.equal(server.errors().trim(), `ApexBuild couldn't start: ${message(directory)}`);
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
