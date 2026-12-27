// The database layer (docs/architecture.md §5.5): transactions, isolation, the
// guard against waiting for oneself, after-commit signals, errors, migrations.
import "./helpers/env.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, cpSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { and, count, eq, lt, sql } from "drizzle-orm";

import { assetDirectory } from "../src/server/assets.ts";
import {
  ago,
  db,
  fromNow,
  ilike,
  isForeignKeyViolation,
  isUniqueViolation,
  jsonIncludes,
  jsonSomeIlike,
  openDatabase,
  type Tx,
} from "../src/server/db/index.ts";
import { Connection } from "../src/server/db/connection.ts";
import { isReadQuery } from "../src/server/db/driver.ts";
import { migrate } from "../src/server/db/migrate.ts";
import {
  agents,
  knowledgeArticles,
  messages,
  organizations,
  sessions,
  tasks,
  users,
  workspaceMembers,
  workspaces,
} from "../src/server/db/schema.ts";
import { signal, watch } from "../src/server/signals.ts";

const newUser = (name = "Ada") => ({ email: `${randomUUID()}@example.com`, name });


async function insertWorkspace() {
  const [organization] = await db().insert(organizations).values({ name: "O" }).returning();
  const [row] = await db()
    .insert(workspaces)
    .values({ name: "W", slug: randomUUID(), organizationId: organization.id })
    .returning();
  return row;
}

/** A promise with its resolver, to hold a transaction open. */
function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { open, opened };
}

test("values round-trip: dates, booleans, JSON, lists, defaults, nulls", async () => {
  const [user] = await db().insert(users).values(newUser()).returning();
  assert.match(user.id, /^[0-9a-f-]{36}$/);
  assert.equal(user.serverAdmin, false);
  assert.equal(user.passwordHash, null);
  assert.ok(user.createdAt instanceof Date && Math.abs(Date.now() - user.createdAt.getTime()) < 5_000);

  const workspace = await insertWorkspace();
  const [session] = await db()
    .insert(sessions)
    .values({ workspaceId: workspace.id, userId: user.id, title: "S", activeRun: { id: "r", status: "queued" } as never })
    .returning();
  assert.deepEqual(session.activeRun, { id: "r", status: "queued" });
  assert.equal(session.lastRun, null);
  const [task] = await db()
    .insert(tasks)
    .values({ workspaceId: workspace.id, number: 1, title: "T", labelIds: ["a", "b"] })
    .returning();
  assert.deepEqual(task.labelIds, ["a", "b"]);
  const [bare] = await db().insert(tasks).values({ workspaceId: workspace.id, number: 2, title: "U" }).returning();
  assert.deepEqual(bare.labelIds, []);
  assert.equal(bare.status, "backlog");

  // Written as null, not as the JSON text "null".
  await db().update(sessions).set({ activeRun: null }).where(eq(sessions.id, session.id));
  const [cleared] = await db().select({ n: count() }).from(sessions)
    .where(and(eq(sessions.id, session.id), sql`${sessions.activeRun} is null`));
  assert.equal(cleared.n, 1);
});

test("raw fragments take dates and booleans, and refuse objects", async () => {
  const [user] = await db().insert(users).values(newUser()).returning();
  const found = await db().select({ id: users.id }).from(users)
    .where(sql`${users.id} = ${user.id} and ${users.createdAt} > ${ago(60_000)} and ${users.createdAt} <= now() and ${users.serverAdmin} = ${false}`);
  assert.equal(found.length, 1);
  assert.equal((await db().select().from(users).where(and(eq(users.id, user.id), lt(users.createdAt, ago(60_000))))).length, 0);
  assert.ok(fromNow(1_000) > new Date());
  await assert.rejects(db().all(sql`select ${{ a: 1 } as never} as x`), /object or an array/);
  const rows = await db().all<{ a: number; b: string }>(sql`select 1 as a, 'x' as b`);
  assert.deepEqual(rows, [{ a: 1, b: "x" }]);
});

test("joins map columns of the same name, and missing rows to null", async () => {
  const workspace = await insertWorkspace();
  const rows = await db().select().from(workspaces).leftJoin(agents, eq(agents.workspaceId, workspaces.id))
    .where(eq(workspaces.id, workspace.id));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].workspaces.id, workspace.id);
  assert.equal(rows[0].agents, null);
});

test("a transaction commits all of it, or none of it", async () => {
  const one = newUser();
  const two = newUser();
  await db().transaction(async (tx) => {
    await tx.insert(users).values(one);
    await sleep(5);
    await tx.insert(users).values(two);
  });
  assert.equal((await db().select().from(users).where(eq(users.email, one.email))).length, 1);

  const lost = newUser();
  await assert.rejects(
    db().transaction(async (tx) => {
      await tx.insert(users).values(lost);
      await sleep(5);
      throw new Error("no");
    }),
    /^Error: no$/
  );
  assert.equal((await db().select().from(users).where(eq(users.email, lost.email))).length, 0);
  // The lock was released.
  await db().insert(users).values(lost);
});

test("a failed statement leaves the transaction usable", async () => {
  const user = newUser();
  await db().insert(users).values(user);
  const other = newUser();
  await db().transaction(async (tx) => {
    await assert.rejects(tx.insert(users).values(user), isUniqueViolation);
    await tx.insert(users).values(other);
  });
  assert.equal((await db().select().from(users).where(eq(users.email, other.email))).length, 1);
});

test("read, change, write in concurrent transactions loses no update", async () => {
  const workspace = await insertWorkspace();
  const numbers = await Promise.all(
    Array.from({ length: 200 }, (_, i) =>
      db().transaction(async (tx) => {
        const [row] = await tx.select({ next: workspaces.nextTaskNumber }).from(workspaces).where(eq(workspaces.id, workspace.id));
        if (i % 10 === 0) await sleep(1);
        await tx.update(workspaces).set({ nextTaskNumber: row.next + 1 }).where(eq(workspaces.id, workspace.id));
        if (i % 7 === 0) await new Promise(setImmediate);
        return row.next;
      })
    )
  );
  assert.deepEqual(numbers, Array.from({ length: 200 }, (_, i) => i + 1), "each saw the one before, in order");
});

test("single writes wait for the transaction in progress and don't join it", async () => {
  const inside = newUser();
  const outside = newUser();
  const hold = gate();
  const events: string[] = [];
  const transaction = db().transaction(async (tx) => {
    await tx.insert(users).values(inside);
    await hold.opened;
    events.push("transaction");
    throw new Error("rolled back");
  }).catch(() => {});
  await sleep(5);
  const write = db().insert(users).values(outside).then(() => events.push("write"));
  await sleep(20);
  assert.deepEqual(events, []);
  hold.open();
  await Promise.all([transaction, write]);
  assert.deepEqual(events, ["transaction", "write"]);
  // The rollback took only the transaction's own row.
  assert.equal((await db().select().from(users).where(eq(users.email, outside.email))).length, 1);
  assert.equal((await db().select().from(users).where(eq(users.email, inside.email))).length, 0);
});

test("reads don't wait for a transaction and never see uncommitted data", async () => {
  const user = newUser("before");
  const [row] = await db().insert(users).values(user).returning();
  const name = async (conn: Tx | ReturnType<typeof db>) =>
    (await conn.select({ name: users.name }).from(users).where(eq(users.id, row.id)))[0].name;
  await db().transaction(async (tx) => {
    await tx.update(users).set({ name: "after" }).where(eq(users.id, row.id));
    assert.equal(await name(tx), "after", "the transaction sees its own write");
    assert.equal(await name(db()), "before", "nobody else does, even from inside it");
    await sleep(5);
    assert.equal(await name(db()), "before");
  });
  assert.equal(await name(db()), "after");
});

test("a read-only transaction sees one snapshot, beside a writer", async () => {
  const [row] = await db().insert(users).values(newUser("v1")).returning();
  const read = (tx: Tx) => tx.select({ name: users.name }).from(users).where(eq(users.id, row.id));
  await db().transaction(async (tx) => {
    assert.equal((await read(tx))[0].name, "v1");
    // Not blocked: the snapshot doesn't hold the write lock.
    await db().update(users).set({ name: "v2" }).where(eq(users.id, row.id));
    assert.equal((await read(tx))[0].name, "v1");
    await assert.rejects(tx.update(users).set({ name: "v3" }).where(eq(users.id, row.id)), /readonly/);
  }, { accessMode: "read only" });
  // The next one, on the reused connection, starts from now.
  await db().transaction(async (tx) => assert.equal((await read(tx))[0].name, "v2"), { accessMode: "read only" });
});

test("writing through db() inside a transaction fails at once", async () => {
  const user = newUser();
  await db().transaction(async (tx) => {
    await tx.insert(users).values(user);
    const expected = { name: "NestedWriteError", message: /Use the transaction's `tx`/ };
    await assert.rejects(async () => db().insert(users).values(newUser()), expected);
    await assert.rejects(async () => db().transaction(async () => {}), expected);
    // Also from a helper several calls down, and from inside a savepoint.
    const helper = async () => {
      await sleep(1);
      await db().delete(users);
    };
    await assert.rejects(helper(), expected);
    await tx.transaction(async () => assert.rejects(helper(), expected));
    await assert.rejects(helper(), expected);
  });
  assert.equal((await db().select().from(users).where(eq(users.email, user.email))).length, 1);
});

test("work started in a transaction may write once it has ended", async () => {
  const user = newUser();
  let later!: Promise<unknown>;
  await db().transaction(async (tx) => {
    await tx.select().from(users).limit(1);
    later = (async () => {
      await sleep(20);
      await db().insert(users).values(user);
    })();
  });
  await later;
  assert.equal((await db().select().from(users).where(eq(users.email, user.email))).length, 1);
});

test("a transaction can't be used after it ended", async () => {
  let kept!: Tx;
  await db().transaction(async (tx) => void (kept = tx));
  await assert.rejects(async () => kept.insert(users).values(newUser()), /already ended/);
  await assert.rejects(async () => kept.select().from(users), /already ended/);
  await assert.rejects(kept.transaction(async () => {}), /already ended/);
});

test("nested transactions are savepoints; siblings take turns", async () => {
  const [a, b, c, d] = [newUser("a"), newUser("b"), newUser("c"), newUser("d")];
  await db().transaction(async (tx) => {
    await tx.insert(users).values(a);
    await assert.rejects(tx.transaction(async (inner) => {
      await inner.insert(users).values(b);
      await inner.transaction(async (deeper) => void (await deeper.insert(users).values(newUser("deep"))));
      throw new Error("inner");
    }), /inner/);
    await Promise.all([
      tx.transaction(async (inner) => {
        await sleep(5);
        await inner.insert(users).values(c);
      }),
      tx.transaction(async (inner) => {
        await inner.insert(users).values(d);
        throw new Error("sibling");
      }).catch(() => {}),
    ]);
  });
  const names = await Promise.all([a, b, c, d].map(async (u) =>
    (await db().select().from(users).where(eq(users.email, u.email))).length));
  assert.deepEqual(names, [1, 0, 1, 0]);
  assert.equal((await db().select().from(users).where(eq(users.name, "deep"))).length, 0);
});

test("signals arrive once, after the commit, in order, and not after a rollback", async () => {
  const topic = `session:${randomUUID()}` as const;
  const [row] = await db().insert(users).values(newUser("0")).returning();
  const seen: string[] = [];
  const reads: Promise<unknown>[] = [];
  const unwatch = await watch(topic, {
    onSignal: (type) => {
      seen.push(type);
      reads.push(db().select({ name: users.name }).from(users).where(eq(users.id, row.id)).then(([r]) => r.name));
    },
  });
  const broken = await watch(topic, { onSignal: () => { throw new Error("expected in the log"); } });

  await db().transaction(async (tx) => {
    await signal(tx, { topic, type: "events" });
    await signal(tx, { topic, type: "events" });
    await tx.update(users).set({ name: "1" }).where(eq(users.id, row.id));
    await sleep(5);
    assert.deepEqual(seen, [], "nothing before the commit");
  });
  assert.deepEqual(seen, ["events"]);
  assert.deepEqual(await Promise.all(reads), ["1"], "the data is visible to the watcher");

  await db().transaction(async (tx) => {
    await signal(tx, { topic, type: "deleted" });
    throw new Error("x");
  }).catch(() => {});
  assert.deepEqual(seen, ["events"], "nothing after a rollback");

  await db().transaction(async (tx) => {
    await tx.transaction(async (inner) => {
      await signal(inner, { topic, type: "deleted" });
      throw new Error("x");
    }).catch(() => {});
    await tx.transaction(async (inner) => signal(inner, { topic, type: "events" }));
    assert.deepEqual(seen, ["events"]);
  });
  assert.deepEqual(seen, ["events", "events"], "a savepoint's signals follow the savepoint");

  // A watcher may write: the hook runs outside the finished transaction.
  const wrote = new Promise<void>((resolve, reject) => {
    void watch(topic, { onSignal: () => void db().insert(users).values(newUser()).then(() => resolve(), reject) });
  });
  await signal(db(), { topic, type: "events" });
  await wrote;
  unwatch();
  broken();
});

test("constraint errors are told apart, and don't carry the parameters", async () => {
  const user = newUser();
  await db().insert(users).values(user);
  const duplicate = await db().insert(users).values(user).then(() => null, (err: Error) => err);
  assert.ok(isUniqueViolation(duplicate) && !isForeignKeyViolation(duplicate));
  assert.match(duplicate!.message, /UNIQUE constraint failed: users\.email/);
  assert.ok(!duplicate!.message.includes(user.email));

  const orphan = await db().insert(workspaceMembers).values({ workspaceId: randomUUID(), userId: randomUUID() })
    .then(() => null, (err: Error) => err);
  assert.ok(isForeignKeyViolation(orphan) && !isUniqueViolation(orphan));

  // A composite primary key and an expression index are unique violations too.
  const workspace = await insertWorkspace();
  const [owner] = await db().insert(users).values(newUser()).returning();
  await db().insert(workspaceMembers).values({ workspaceId: workspace.id, userId: owner.id });
  await assert.rejects(async () => db().insert(workspaceMembers).values({ workspaceId: workspace.id, userId: owner.id }), isUniqueViolation);
  const agent = { workspaceId: workspace.id, userId: owner.id, role: "manager" as const, instructions: "", runtimes: [] };
  await db().insert(agents).values({ ...agent, name: "Builder" });
  await assert.rejects(async () => db().insert(agents).values({ ...agent, name: "bUILDER" }), isUniqueViolation);
  assert.ok(!isUniqueViolation(new Error("UNIQUE")) && !isUniqueViolation(null));
});

test("on conflict, update returning and delete cascades work", async () => {
  const workspace = await insertWorkspace();
  const [session] = await db().insert(sessions).values({ workspaceId: workspace.id, title: "S" }).returning();
  const message = { sessionId: session.id, id: "m", position: 1, role: "user" as const, versions: ["one"] };
  await db().insert(messages).values(message);
  await db().insert(messages).values(message).onConflictDoNothing();
  const [updated] = await db().insert(messages).values({ ...message, versions: ["two"] })
    .onConflictDoUpdate({ target: [messages.sessionId, messages.id], set: { versions: sql`excluded.versions` } }).returning();
  assert.deepEqual(updated.versions, ["two"]);
  const result = await db().delete(workspaces).where(eq(workspaces.id, workspace.id));
  assert.equal(result.changes, 1);
  assert.equal((await db().select().from(messages).where(eq(messages.sessionId, session.id))).length, 0);
});

test("ilike and the JSON helpers match like Postgres'", async () => {
  const match = async (value: string | null, pattern: string) =>
    (await db().all<{ hit: number | null }>(sql`select ${ilike(sql`${value}`, pattern)} as hit`))[0].hit;
  assert.equal(await match("Hello World", "%WORLD"), 1);
  assert.equal(await match("Hello World", "hello"), 0);
  assert.equal(await match("100% done", "100\\%%"), 1);
  assert.equal(await match("1000 done", "100\\%%"), 0);
  assert.equal(await match("a_b", "a\\_b"), 1);
  assert.equal(await match("axb", "a\\_b"), 0);
  assert.equal(await match("ÉCOLE", "%école%"), 1, "other alphabets ignore case too");
  assert.equal(await match("É.(x)\nÑ", "é.(_)%ñ"), 1);
  assert.equal(await match("É%", "é\\%"), 1);
  assert.equal(await match("Éx", "é\\%"), 0);
  assert.equal(await match(null, "%é%"), null);
  const list = sql`${JSON.stringify(["one", "Two é"])}`;
  const [row] = await db().all<Record<string, number>>(sql`select ${jsonIncludes(list, "one")} as a, ${jsonIncludes(list, "on")} as b,
    ${jsonSomeIlike(list, "%two%")} as c, ${jsonSomeIlike(list, "%É")} as d, ${jsonSomeIlike(list, "%three%")} as e`);
  assert.deepEqual(row, { a: 1, b: 0, c: 1, d: 1, e: 0 });
});

test("statements are sorted into reads and writes", () => {
  for (const read of ["select 1", " (select 1) union select 2", "with a as (select 'delete') select * from a", 'with a as (select "update" from t) select 1', "EXPLAIN select 1"]) {
    assert.ok(isReadQuery(read), read);
  }
  for (const write of ["insert into t values (1)", "with a as (select 1) update t set x = 1", "delete from t", "pragma user_version = 1", "replace into t values (1)"]) {
    assert.ok(!isReadQuery(write), write);
  }
});

test("the knowledge index follows the articles", async () => {
  const workspace = await insertWorkspace();
  const hits = async (query: string) =>
    (await db().all<{ article_id: string }>(sql`select article_id from knowledge_search where knowledge_search match ${query}`)).map((r) => r.article_id);
  const [article] = await db().insert(knowledgeArticles)
    .values({ workspaceId: workspace.id, slug: "a", title: "Releasing quokkas", body: "See .config/quokka.yaml" }).returning();
  assert.deepEqual(await hits("quokka*"), [article.id]);
  assert.deepEqual(await hits("yaml"), [article.id]);
  await db().update(knowledgeArticles).set({ title: "Wombats", body: "" }).where(eq(knowledgeArticles.id, article.id));
  assert.deepEqual(await hits("quokka*"), []);
  assert.deepEqual(await hits("wombat*"), [article.id]);
  await db().delete(workspaces).where(eq(workspaces.id, workspace.id));
  assert.deepEqual(await hits("wombat*"), [], "also when the workspace takes it along");
});

test("the file survives reopening, and a newer or broken migration changes nothing", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "apexbuild-migrate-"));
  const file = path.join(dir, "nested", "apex.db");
  const first = openDatabase(file);
  const user = newUser();
  await first.insert(users).values(user);
  // A write still in progress is finished, not cut.
  const slow = first.transaction(async (tx) => {
    await sleep(30);
    await tx.insert(users).values(newUser("slow"));
  });
  await sleep(5);
  await first.close();
  await slow;
  await first.close();
  const second = openDatabase(file);
  assert.equal((await second.select().from(users)).length, 2);
  await second.close();

  const folder = path.join(dir, "drizzle");
  cpSync(assetDirectory("drizzle"), folder, { recursive: true });
  const journalFile = path.join(folder, "meta", "_journal.json");
  mkdirSync(path.dirname(journalFile), { recursive: true });
  const journal = JSON.parse(await import("node:fs").then((fs) => fs.readFileSync(journalFile, "utf8")));
  journal.entries.push({ tag: "9999_broken", when: Date.now() + 1e9 });
  writeFileSync(journalFile, JSON.stringify(journal));
  writeFileSync(path.join(folder, "9999_broken.sql"), "create table fresh (a);\n--> statement-breakpoint\nnot sql;");
  const connection = new Connection(file);
  assert.throws(() => migrate(connection, folder), /syntax error/);
  assert.equal(connection.all("select name from sqlite_master where name = 'fresh'").length, 0);
  writeFileSync(path.join(folder, "9999_broken.sql"), "create table fresh (a);");
  migrate(connection, folder);
  migrate(connection, folder);
  assert.equal(connection.all("select name from sqlite_master where name = 'fresh'").length, 1);
  assert.throws(() => migrate(connection, assetDirectory("drizzle")), /newer version of ApexBuild/);
  assert.equal(connection.all("pragma foreign_keys")[0].foreign_keys, 1);
  connection.close();
  rmSync(dir, { recursive: true, force: true });
});
