// The worker's copies of repositories: the real guest script and real git, on
// the fake engine.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";

import { RepositoryCopies, sandboxCopiesVolume } from "../src/repository-copies.ts";
import { SessionVolumes } from "../src/session-data.ts";
import { never, newEngine, OWNER, setup, spec, until } from "./helpers.ts";

const A = "aaaaaaaa-0000-4000-8000-000000000001";
const B = "bbbbbbbb-0000-4000-8000-000000000002";
const ENV = { APEX_GIT_ALLOWED_PROTOCOLS: "file,http" };
const session = (id: string) => ({ session: { id, kind: "chat" as never } });

function origin(t: TestContext) {
  const root = mkdtempSync(path.join(tmpdir(), "apex-origin-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bare = path.join(root, "web.git");
  const work = path.join(root, "work");
  mkdirSync(work);
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", ...args], { cwd: work, stdio: "pipe", encoding: "utf8" }).trim();
  git("init", "-q", "--bare", "-b", "main", bare);
  git("init", "-q", "-b", "main");
  git("remote", "add", "origin", bare);
  let count = 0;
  const commit = (branch = "main") => {
    writeFileSync(path.join(work, "file"), `${++count}\n`);
    git("add", "-A");
    git("commit", "-q", "-m", `commit ${count}`);
    git("push", "-q", "--force", "origin", `HEAD:refs/heads/${branch}`);
    return git("rev-parse", "HEAD");
  };
  return { bare, work, git, commit, url: `file://${bare}` };
}

async function world(t: TestContext) {
  const all = await setup(t, { options: { env: { ...ENV, ANTHROPIC_API_KEY: "sk-secret" } } });
  const store = all.provider.repositories!;
  const volume = (id: string) => [...all.engine.volumes].find(([name]) => name.endsWith(`-repository-${id}`));
  const place = (id: string) => path.join(volume(id)![1].dir, "repository.git");
  const inCopy = (id: string, ...args: string[]) => execFileSync("git", ["-C", place(id), ...args], { stdio: "pipe", encoding: "utf8" }).trim();
  return { ...all, store, volume, place, inCopy };
}

test("a copy is made complete, follows the repository, and never loses what a clone may borrow", async (t) => {
  const { store, inCopy, place, volume, engine } = await world(t);
  const from = origin(t);
  const first = from.commit();
  from.git("tag", "v1");
  from.git("push", "-q", "origin", "v1");
  const update = () => store.update({ id: A, url: from.url, auth: null }, never);
  assert.deepEqual(await store.list(), []);
  await update();
  assert.equal(inCopy(A, "rev-parse", "refs/heads/main"), first);
  assert.equal(inCopy(A, "rev-parse", "refs/tags/v1"), first);
  assert.equal(volume(A)![1].labels["build.apex.role"], "repository");
  const [{ id, bytes }] = await store.list();
  assert.equal(id, A);
  assert.ok(bytes! > 1_000);

  // A branch that is rewritten, and one that is deleted.
  const topic = from.commit("topic");
  from.git("reset", "-q", "--hard", first);
  await update();
  assert.equal(inCopy(A, "rev-parse", "refs/heads/topic"), topic);
  from.git("push", "-q", "origin", ":topic");
  const rewritten = from.commit();
  await update();
  assert.equal(inCopy(A, "rev-parse", "refs/heads/main"), rewritten);
  assert.throws(() => inCopy(A, "rev-parse", "--verify", "--quiet", "refs/heads/topic"));
  assert.equal(inCopy(A, "cat-file", "-t", topic), "commit");

  // Many small packs become few, still with what no branch has any more.
  const packs = () => readdirSync(path.join(place(A), "objects/pack")).filter((name) => name.endsWith(".pack")).length;
  let most = 0;
  for (let i = 0; i < 12; i++) {
    from.commit();
    await update();
    most = Math.max(most, packs());
  }
  assert.ok(most <= 10 && packs() < 10, `${most} packs, then ${packs()}`);
  assert.equal(inCopy(A, "cat-file", "-t", topic), "commit", "after the packs were put together");
  assert.equal(inCopy(A, "show", `${topic}:file`), "2");
  assert.equal(engine.withRole("helper").length, 0);
});

test("the token goes in on stdin alone and isn't kept; other credentials don't go in at all", async (t) => {
  const { store, place, engine, logs } = await world(t);
  const from = origin(t);
  from.commit();
  // The oldest way of git over HTTP: the repository's files, for who has the token.
  execFileSync("git", ["-C", from.bare, "update-server-info"]);
  const basic = Buffer.from("x:ghs_very_secret").toString("base64");
  const server = createServer((request, response) => {
    if (request.headers.authorization !== `Basic ${basic}`) return void response.writeHead(401).end();
    const file = path.join(from.bare, new URL(request.url!, "http://x").pathname.replace(/^\/web\.git/, ""));
    if (!existsSync(file) || !statSync(file).isFile()) return void response.writeHead(404).end();
    response.end(readFileSync(file));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/web.git`;
  await assert.rejects(store.update({ id: A, url, auth: { username: "x", token: "ghs_wrong_secret" } }, never), (error: Error) => {
    assert.match(error.message, /Authentication failed|could not read/i);
    assert.doesNotMatch(error.message, /ghs_wrong_secret|Command failed/);
    return true;
  });
  await store.update({ id: A, url, auth: { username: "x", token: "ghs_very_secret" } }, never);
  assert.ok(existsSync(path.join(place(A), "HEAD")));
  const files = readdirSync(path.dirname(place(A)), { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());
  const everything = [JSON.stringify(engine.calls), logs.join(), ...files.map((entry) => readFileSync(path.join(entry.parentPath, entry.name), "latin1"))].join("\n");
  for (const secret of ["ghs_very_secret", basic, "sk-secret"]) assert.ok(!everything.includes(secret), secret);
  // It has the network of runs, and nothing of any session.
  const updates = engine.calls.filter((call) => call[0] === "create" && call.at(-1) === "update");
  assert.equal(updates.length, 2);
  for (const call of updates) {
    assert.ok(!call.includes("--network") && !call.includes("--privileged"));
    assert.ok(!call.some((arg) => /-files-|-archive-|relay/.test(arg)));
  }
});

test("a run gets the copies it may read and that are there, read-only", async (t) => {
  const { store, provider, engine } = await world(t);
  const from = origin(t);
  from.commit();
  for (const id of [A, B]) await store.update({ id, url: from.url, auth: null }, never);
  const mounts = async (repositories?: string[]) => {
    const sandbox = await provider.create(spec("sleep", { ...session("s"), ...(repositories && { repositories }) }), never);
    const found = engine.withRole("run")[0]!.mounts.filter(({ target }) => target.startsWith("/opt/apex-repositories")).map(({ target, options }) => `${target} ${options}`);
    await sandbox.destroy();
    return found;
  };
  assert.deepEqual(await mounts(), []);
  assert.deepEqual(await mounts([B]), [`/opt/apex-repositories/${B} ro,nocopy`]);
  const missing = "cccccccc-0000-4000-8000-000000000003";
  const volumes = engine.volumes.size;
  assert.deepEqual(await mounts([A, missing, "../etc", A]), [`/opt/apex-repositories/${A} ro,nocopy`]);
  assert.equal(engine.volumes.size, volumes, "the engine made none by itself");
});

test("an engine that doesn't answer: the run isn't started without what its clones need", async (t) => {
  const { store, provider, engine } = await world(t);
  const from = origin(t);
  from.commit();
  await store.update({ id: A, url: from.url, auth: null }, never);
  await (await provider.create(spec("exit", session("s")), never)).exited;
  engine.before = (args) => (args[0] === "volume" && args[1] === "ls" ? { code: 1, stderr: "it doesn't answer\n" } : undefined);
  await assert.rejects(provider.create(spec("exit", { ...session("s"), repositories: [A] }), never), /copies of the repositories: it doesn't answer/);
  engine.before = undefined;
  const sandbox = await provider.create(spec("exit", { ...session("s"), repositories: [A] }), never);
  assert.equal((await sandbox.exited).ok, true, "and the session is free again");
});

test("one that a run has isn't deleted, and a run waits for a deletion that has begun", async (t) => {
  const { store, provider, engine, volume } = await world(t);
  const from = origin(t);
  from.commit();
  await store.update({ id: A, url: from.url, auth: null }, never);
  const sandbox = await provider.create(spec("sleep", { ...session("s"), repositories: [A] }), never);
  await store.remove(A);
  assert.ok(volume(A));
  await sandbox.destroy();
  await until("the run to give it back", async () => (await store.remove(A), !volume(A)));
  assert.deepEqual(await store.list(), []);

  await store.update({ id: A, url: from.url, auth: null }, never);
  const { promise: gate, resolve: open } = Promise.withResolvers<void>();
  engine.before = async (args) => void (args[0] === "volume" && args[1] === "rm" && (await gate));
  const removing = store.remove(A);
  const starting = provider.create(spec("exit", { ...session("s"), repositories: [A] }), never);
  setTimeout(open, 100);
  await Promise.all([removing, starting]);
  assert.equal(volume(A), undefined, "not made anew by the run");
  await (await starting).exited;
});

test("a first clone that was cut off is made again; locks and half packs of a killed git go", async (t) => {
  const { store, engine, options, inCopy, place, volume } = await world(t);
  const from = origin(t);
  from.commit();
  await store.update({ id: A, url: from.url, auth: null }, never);
  await store.update({ id: B, url: from.url, auth: null }, never);
  rmSync(place(B), { recursive: true });
  mkdirSync(path.join(volume(B)![1].dir, "new"));
  for (const name of ["packed-refs.lock", "refs/heads/main.lock", "objects/pack/tmp_pack_x"]) writeFileSync(path.join(place(A), name), "");
  const next = await setup(t, { engine, options: { env: options.env } });
  assert.deepEqual((await next.provider.repositories!.list()).map(({ id }) => id), [A]);
  assert.equal(volume(B), undefined);
  const sha = from.commit();
  await next.provider.repositories!.update({ id: A, url: from.url, auth: null }, never);
  assert.equal(inCopy(A, "rev-parse", "main"), sha);
  assert.ok(!existsSync(path.join(place(A), "objects/pack/tmp_pack_x")));
});

test("a damaged copy is replaced", async (t) => {
  const { store, inCopy, place } = await world(t);
  const from = origin(t);
  const sha = from.commit();
  await store.update({ id: A, url: from.url, auth: null }, never);
  rmSync(path.join(place(A), "objects/pack"), { recursive: true });
  assert.throws(() => inCopy(A, "cat-file", "-t", sha));
  await store.update({ id: A, url: from.url, auth: null }, never);
  assert.equal(inCopy(A, "cat-file", "-t", sha), "commit");
});

test("an update that is given up leaves a copy that works", async (t) => {
  const { store, engine, inCopy } = await world(t);
  const from = origin(t);
  const sha = from.commit();
  await store.update({ id: A, url: from.url, auth: null }, never);
  const abort = new AbortController();
  engine.onStart = (container) => {
    if (container.args.at(-1) === "update") abort.abort();
    return undefined;
  };
  await assert.rejects(store.update({ id: A, url: from.url, auth: null }, abort.signal));
  engine.onStart = undefined;
  assert.equal(engine.withRole("helper").length, 0);
  assert.equal(inCopy(A, "rev-parse", "main"), sha);
  await store.update({ id: A, url: from.url, auth: null }, never);
});

test("sandboxes' copies are in one volume of their own", async (t) => {
  const { engine, options } = await world(t);
  const from = origin(t);
  from.commit();
  const runtime = [...engine.volumes.keys()].find((name) => name.includes("-runtime-"))!;
  const make = () =>
    new RepositoryCopies({ engine, owner: OWNER, log() {}, image: engine.findImage("apexbuild:dev")!.id, runtime: ["--volume", `${runtime}:/opt/apex:ro,nocopy`], kind: "vm", env: options.env });
  const store = make();
  assert.deepEqual(await store.list(), []);
  for (const id of [A, B]) await store.update({ id, url: from.url, auth: null }, never);
  assert.deepEqual((await make().list()).map(({ id }) => id).sort(), [A, B]);
  await store.remove(A);
  assert.deepEqual((await make().list()).map(({ id }) => id), [B]);
  assert.deepEqual([...engine.volumes.keys()].filter((name) => /repositor/.test(name)), [sandboxCopiesVolume(OWNER)]);
  const got = await store.use([B]);
  assert.deepEqual([got.ids, got.options], [[B], []]);
  await store.remove(B);
  assert.deepEqual((await store.list()).map(({ id }) => id), [B], "a box has it");
  got.release();
});

test("a kind that isn't used any more keeps its copies as long as it has sessions' files", async (t) => {
  const { store, provider, engine, volume, options } = await world(t);
  const from = origin(t);
  from.commit();
  await store.update({ id: A, url: from.url, auth: null }, never);
  await (await provider.create(spec("exit", { ...session("s"), repositories: [A] }), never)).exited;
  await provider.close!();
  engine.volumes.set(sandboxCopiesVolume(OWNER), { labels: { ...volume(A)![1].labels }, dir: mkdtempSync(path.join(tmpdir(), "apex-boxed-")) });

  const image = engine.findImage("apexbuild:dev")!.id;
  const left = SessionVolumes.leftOn({ engine, owner: OWNER, log: options.log, image, runtime: [] });
  t.after(() => left.close());
  assert.equal((await left.list()).length, 1);
  assert.ok(volume(A));
  await left.apply([{ sessionId: "s", action: "delete" }]);
  assert.equal((await left.list()).length, 0);
  assert.equal(volume(A), undefined);
  await until("the sandboxes' to go, which have no files either", () => !engine.volumes.has(sandboxCopiesVolume(OWNER)));
});
