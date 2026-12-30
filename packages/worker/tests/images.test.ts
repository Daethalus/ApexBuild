// The workspaces' images, with a fake store and real git: a repository on the
// disk, and one behind HTTP that wants a token.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test, type TestContext } from "node:test";

import type { WantedImage } from "@apex/protocol/dispatch";
import type { ImageRequest, ImageStore } from "@apex/provider";

import { ImageLog } from "../src/image-log.ts";
import { claimed, deferred, FakeProvider, machine, makeWorker, StubBackend, waitFor } from "./fakes.ts";

before(() => {
  process.env.APEX_GIT_ALLOWED_PROTOCOLS = "file,http";
});
after(() => {
  delete process.env.APEX_GIT_ALLOWED_PROTOCOLS;
});

/** Keeps images as entries in memory, and what each build saw. */
class FakeStore implements ImageStore {
  readonly images = new Map<string, { commit?: string }>();
  readonly requests: (ImageRequest & { files?: string[]; content?: string; config?: string })[] = [];
  readonly keeps: string[][] = [];
  failure: string | null = null;
  gate: Promise<void> | null = null;
  output = "";
  busy = 0;
  most = 0;

  list = async () => [...this.images].map(([id, image]) => ({ id, ...image, sizeBytes: 100 }));

  prepare: ImageStore["prepare"] = async (request, { log }, signal) => {
    this.most = Math.max(this.most, ++this.busy);
    try {
      if (request.kind === "dockerfile") {
        const context = path.join(request.directory, request.context);
        this.requests.push({
          ...request,
          files: await readdir(context),
          content: await readFile(path.join(request.directory, request.dockerfile), "utf8"),
          config: await readFile(path.join(request.directory, ".git/config"), "utf8"),
        });
      } else this.requests.push(request);
      log(this.output);
      const { gate } = this;
      this.gate = null;
      // Like the engine's command: it may have been stopped while the files were read.
      if (signal.aborted) throw new Error("Aborted.");
      await Promise.race([gate, new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("Aborted."))))]);
      if (this.failure) throw new Error(this.failure);
      this.images.set(request.id, request.kind === "dockerfile" ? { commit: request.commit } : {});
      return { sizeBytes: 100 };
    } finally {
      this.busy--;
    }
  };

  prune = async (keep: ReadonlySet<string>) => {
    this.keeps.push([...keep]);
    for (const id of this.images.keys()) if (!keep.has(id)) this.images.delete(id);
  };
}

async function repository(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), "apex-images-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bare = path.join(root, "web.git");
  const work = path.join(root, "work");
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", ...args], { cwd: work, stdio: "pipe" }).toString().trim();
  await mkdir(work);
  git("init", "-q", "-b", "main", "--bare", bare);
  git("init", "-q", "-b", "main");
  git("remote", "add", "origin", bare);
  const commit = async (files: Record<string, string>) => {
    for (const [name, text] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(work, name)), { recursive: true });
      await writeFile(path.join(work, name), text);
    }
    git("add", "-A");
    git("commit", "-q", "--allow-empty", "-m", "x");
    git("push", "-q", "origin", "HEAD");
    return git("rev-parse", "HEAD");
  };
  return { root, bare, work, git, commit, url: `file://${bare}` };
}

const dockerfile = (id: string, more: object = {}): WantedImage => ({
  id,
  source: { kind: "dockerfile", repository: "web", dockerfile: "docker/Dockerfile", context: ".", branch: null, ...more },
});
const registry = (id: string, image = "node:24"): WantedImage => ({ id, source: { kind: "registry", image } });

/** The provider a worker gets when its settings change. */
const replacement = new Map<StubBackend, FakeProvider>();

function setup(t: TestContext, wanted: WantedImage[], url = "", folder = "") {
  const backend = new StubBackend();
  backend.answer = { images: wanted };
  if (url) backend.imageAccess = { ok: true, repository: { name: "web", url, defaultBranch: "main" }, auth: null };
  const store = new FakeStore();
  const provider = new FakeProvider();
  provider.images = store;
  const source = { detect: async () => machine(), create: async () => replacement.get(backend) ?? provider };
  const { worker, logs } = makeWorker(backend, source, 4, {
    heartbeatMs: 30,
    times: { imageCheckMs: 60, imageRetryMs: 20 },
    ...(folder && { imageFolder: folder }),
  });
  t.after(() => worker.stop());
  const image = (id: string) => backend.heartbeats.at(-1)?.images?.find((report) => report.id === id);
  const state = (id: string, wantedState: string) => waitFor(`${id} ${wantedState}`, () => (image(id)?.state === wantedState ? image(id) : undefined));
  return { backend, store, provider, worker, logs, image, state };
}

test("images are made one at a time in the list's order, earlier ones only kept, others deleted", { timeout: 60_000 }, async (t) => {
  const { store, backend, worker, state } = setup(t, [
    { ...registry("img_old"), previous: true },
    { ...registry("img_gone"), previous: true },
    registry("img_1"),
    registry("img_2", "ghcr.io/acme/agents:3"),
  ]);
  store.images.set("img_old", {}).set("img_unknown", {});
  const gate = deferred<void>();
  store.gate = gate.promise;
  worker.start();
  await state("img_1", "preparing");
  assert.deepEqual(backend.heartbeats.at(-1)?.images?.map(({ id, state }) => [id, state]), [
    ["img_old", "ready"],
    ["img_1", "preparing"],
    ["img_2", "queued"],
  ]);
  // A run goes on beside it, and holds its image also when nobody wants it any more.
  backend.push([{ ...claimed(), imageId: "img_old" }]);
  await waitFor("the run", () => worker.tracked[0]?.state === "running");
  gate.resolve();
  assert.deepEqual(await state("img_2", "ready"), { id: "img_2", state: "ready", sizeBytes: 100 });
  assert.equal(store.most, 1);
  assert.deepEqual(store.requests.map(({ id }) => id), ["img_1", "img_2"]);
  assert.match(backend.logOf("img_2"), /^Pulling ghcr\.io\/acme\/agents:3\n/);
  assert.deepEqual([...store.images.keys()], ["img_old", "img_1", "img_2"]);

  backend.answer = { images: [registry("img_2")] };
  await waitFor("the cleaning", () => !store.images.has("img_1"));
  assert.ok(store.images.has("img_old"));
  await worker.stop();
});

test("nothing is deleted before the server says what it wants", { timeout: 60_000 }, async (t) => {
  const { store, backend, worker } = setup(t, []);
  backend.answer = {};
  store.images.set("img_a", {});
  worker.start();
  await waitFor("heartbeats", () => backend.heartbeats.length > 4);
  assert.deepEqual(store.keeps, []);
});

test("a Dockerfile is built from a fresh clone, again for a new commit, and the old image stays when that fails", { timeout: 60_000 }, async (t) => {
  const repo = await repository(t);
  const folder = path.join(repo.root, "clones");
  const first = await repo.commit({ "docker/Dockerfile": "FROM a", "app/x": "x", ".gitattributes": "*.bin filter=lfs\n", "a.bin": "pointer" });
  const { store, backend, worker, state, image } = setup(t, [dockerfile("img_d")], repo.url, folder);
  worker.start();
  assert.equal((await state("img_d", "ready"))!.commit, first);
  const [request] = store.requests;
  assert.deepEqual([request.content, request.files?.sort()], ["FROM a", [".git", ".gitattributes", "a.bin", "app", "docker"]]);
  assert.deepEqual(request.kind === "dockerfile" && [request.dockerfile, request.context, request.commit], ["docker/Dockerfile", ".", first]);
  await waitFor("looks for new commits", () => backend.heartbeats.length > 12);
  assert.equal(store.requests.length, 1, "nothing new");

  store.failure = "The Dockerfile has a mistake in line 2.";
  const second = await repo.commit({ "docker/Dockerfile": "FROM b" });
  const gate = deferred<void>();
  store.gate = gate.promise;
  await waitFor("the second build", () => store.requests.length === 2);
  assert.equal(image("img_d")?.state, "ready", "runs use the old one meanwhile");
  gate.resolve();
  await waitFor("the failure", () => image("img_d")?.error);
  assert.deepEqual(image("img_d"), { id: "img_d", state: "ready", commit: first, sizeBytes: 100, error: store.failure });
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(store.requests.length, 2, "a commit that failed isn't tried again");

  store.failure = null;
  const third = await repo.commit({ "docker/Dockerfile": "FROM c" });
  await waitFor("the third", () => image("img_d")?.commit === third);
  assert.equal(image("img_d")?.error, undefined);
  assert.notEqual(second, third);
  await worker.stop();
  assert.deepEqual(await readdir(folder), [], "no clone is left");
});

test("a scheduled version is built from scratch until it is there, and new commits with the cache", { timeout: 60_000 }, async (t) => {
  const repo = await repository(t);
  const first = await repo.commit({ "docker/Dockerfile": "FROM debian:trixie\n" });
  const { store, backend, worker, state } = setup(t, [{ ...dockerfile("img_1"), fresh: true }], repo.url);
  const built = () => store.requests.map((request) => request.kind === "dockerfile" && [request.commit, request.fresh ?? false]);
  store.failure = "RUN npm ci: exit code 1";
  worker.start();
  await state("img_1", "failed");
  store.failure = null;
  const second = await repo.commit({ "docker/Dockerfile": "FROM debian:trixie\nRUN true\n" });
  await state("img_1", "ready");
  assert.deepEqual(built(), [[first, true], [second, true]]);
  const third = await repo.commit({ "docker/Dockerfile": "FROM debian:trixie\nRUN true && true\n" });
  await waitFor("the new commit", () => store.requests.length === 3);
  assert.deepEqual(built()[2], [third, false]);
  assert.match(backend.logOf("img_1"), /, without the build cache/);
});

test("a failed image waits for a new commit; a network failure is tried again", { timeout: 60_000 }, async (t) => {
  const repo = await repository(t);
  await repo.commit({ "docker/Dockerfile": "FROM a" });
  const { store, backend, worker, state, image } = setup(t, [dockerfile("img_d"), registry("img_r")], repo.url);
  store.failure = "No such base image.";
  worker.start();
  assert.equal((await state("img_d", "failed"))!.error, "No such base image.");
  await state("img_r", "failed");
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(store.requests.length, 2);
  store.failure = null;
  const commit = await repo.commit({});
  await waitFor("the repair", () => image("img_d")?.commit === commit);

  store.failure = "dial tcp: lookup registry-1.docker.io: no such host";
  backend.answer = { images: [registry("img_n")] };
  await waitFor("tries", () => store.requests.filter(({ id }) => id === "img_n").length > 2);
  assert.match(image("img_n")?.error ?? "", /no such host/);
  store.failure = null;
  await state("img_n", "ready");
});

test("a build that has no network is given up after some tries", { timeout: 60_000 }, async (t) => {
  const repo = await repository(t);
  await repo.commit({ "docker/Dockerfile": "FROM a" });
  const { store, worker, state } = setup(t, [dockerfile("img_d")], repo.url);
  store.failure = "curl: (6) Could not resolve host: nowhere.example";
  worker.start();
  await state("img_d", "failed");
  assert.equal(store.requests.length, 3);
});

test("paths out of the repository, missing files and branches, and no access are failures with a reason", { timeout: 60_000 }, async (t) => {
  const repo = await repository(t);
  await writeFile(path.join(repo.root, "secret"), "FROM secret");
  await symlink(path.join(repo.root, "secret"), path.join(repo.work, "link"));
  await symlink("..", path.join(repo.work, "up"));
  await symlink("docker/Dockerfile", path.join(repo.work, "good"));
  await repo.commit({ "docker/Dockerfile": "FROM a" });
  const { backend, store, worker, state } = setup(
    t,
    [
      dockerfile("img_link", { dockerfile: "link" }),
      dockerfile("img_up", { context: "up" }),
      dockerfile("img_dots", { dockerfile: "../../../../../../etc/passwd" }),
      dockerfile("img_none", { dockerfile: "nope" }),
      dockerfile("img_file", { context: "docker/Dockerfile" }),
      dockerfile("img_branch", { branch: "gone" }),
      dockerfile("img_good", { dockerfile: "good", context: "docker" }),
    ],
    repo.url
  );
  worker.start();
  const errors: Record<string, RegExp> = {
    img_link: /The Dockerfile link is outside the repository/,
    img_up: /The build context up is outside the repository/,
    img_dots: /outside the repository/,
    img_none: /has no Dockerfile at nope/,
    img_file: /isn't a folder/,
    img_branch: /gone/,
  };
  for (const [id, error] of Object.entries(errors)) assert.match((await state(id, "failed"))!.error!, error);
  await state("img_good", "ready");
  assert.equal(store.requests.length, 1);
  assert.equal(store.requests[0].content, "FROM a");

  backend.imageAccess = { ok: false, error: "Ada has no access to acme/web any more." };
  backend.answer = { images: [dockerfile("img_access")] };
  assert.equal((await state("img_access", "failed"))!.error, "Ada has no access to acme/web any more.");
});

test("nothing in a repository runs on the worker, whatever this machine's git is set up to do", { timeout: 60_000 }, async (t) => {
  const repo = await repository(t);
  const mark = path.join(repo.root, "ran");
  await mkdir(path.join(repo.root, "template/hooks"), { recursive: true });
  await writeFile(path.join(repo.root, "template/hooks/post-checkout"), `#!/bin/sh\ntouch "${mark}"\n`, { mode: 0o755 });
  await repo.commit({ "docker/Dockerfile": "FROM a", ".gitattributes": "*.bin filter=lfs\n", "a.bin": "pointer" });
  await writeFile(
    path.join(repo.root, ".gitconfig"),
    `[filter "lfs"]\n\tsmudge = touch ${mark}; cat\n\trequired = true\n[init]\n\ttemplateDir = ${repo.root}/template\n`
  );
  const home = process.env.HOME;
  process.env.HOME = repo.root;
  t.after(() => void (process.env.HOME = home));
  const { worker, state } = setup(t, [dockerfile("img_d")], repo.url);
  worker.start();
  await state("img_d", "ready");
  assert.equal(existsSync(mark), false);
});

test("an image that isn't wanted any more is stopped, and a stop leaves nothing running", { timeout: 60_000 }, async (t) => {
  const repo = await repository(t);
  await repo.commit({ "docker/Dockerfile": "FROM a" });
  const folder = path.join(repo.root, "clones");
  const { store, backend, worker, state, provider } = setup(t, [dockerfile("img_d")], repo.url, folder);
  store.gate = new Promise(() => {});
  worker.start();
  await state("img_d", "preparing");
  await waitFor("the build", () => store.busy === 1);
  backend.answer = { images: [registry("img_next")] };
  await state("img_next", "ready");
  assert.deepEqual([...store.images.keys()], ["img_next"]);

  store.gate = new Promise(() => {});
  backend.answer = { images: [dockerfile("img_e")] };
  await waitFor("the build", () => store.busy === 1);
  await worker.stop();
  assert.equal(store.busy, 0);
  assert.equal(provider.closed, 1);
  assert.deepEqual(await readdir(folder), []);
});

/** Serve the repository with git's own CGI program to whoever has the token. */
async function serve(t: TestContext, root: string, token: string) {
  const authorization = `Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;
  const program = path.join(execFileSync("git", ["--exec-path"]).toString().trim(), "git-http-backend");
  if (!existsSync(program)) return null;
  const seen: (string | undefined)[] = [];
  const server = createServer((req, res) => {
    seen.push(req.headers.authorization);
    if (req.headers.authorization !== authorization) return void res.writeHead(401).end();
    const url = new URL(req.url!, "http://x");
    const child = spawn(program, {
      env: {
        ...process.env,
        GIT_PROJECT_ROOT: root,
        GIT_HTTP_EXPORT_ALL: "1",
        PATH_INFO: url.pathname,
        QUERY_STRING: url.search.slice(1),
        REQUEST_METHOD: req.method,
        CONTENT_TYPE: req.headers["content-type"] ?? "",
        HTTP_CONTENT_ENCODING: req.headers["content-encoding"] ?? "",
        GIT_PROTOCOL: String(req.headers["git-protocol"] ?? ""),
        REMOTE_USER: "t",
      },
    });
    req.pipe(child.stdin);
    const chunks: Buffer[] = [];
    child.stdout.on("data", (chunk) => chunks.push(chunk));
    child.on("close", () => {
      const all = Buffer.concat(chunks);
      const split = all.indexOf("\r\n\r\n");
      for (const line of all.subarray(0, split).toString().split("\r\n")) {
        const [name, ...value] = line.split(": ");
        if (name === "Status") res.statusCode = Number.parseInt(value[0]);
        else res.setHeader(name, value.join(": "));
      }
      res.end(all.subarray(split + 4));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/web.git`, seen };
}

test("a token opens the repository and shows up nowhere", { timeout: 60_000 }, async (t) => {
  const repo = await repository(t);
  const commit = await repo.commit({ "docker/Dockerfile": "FROM a" });
  const token = "ghs_Secret0123456789abcdefSecret";
  const served = await serve(t, repo.root, token);
  if (!served) return t.skip("git has no HTTP server here");
  const folder = path.join(repo.root, "clones");
  const { store, backend, worker, state, logs } = setup(t, [dockerfile("img_d")], served.url, folder);
  backend.imageAccess = {
    ok: true,
    repository: { name: "web", url: served.url, defaultBranch: "main" },
    auth: { username: "x-access-token", token },
  };
  // A build that somehow has it, and says it.
  store.output = `step 1\nusing ${token}\nand ${Buffer.from(`x-access-token:${token}`).toString("base64")}\n`;
  let onDisk = "";
  const { prepare } = store;
  // grep finds nothing: it exits with 1.
  store.prepare = async (request, ...rest) => {
    try {
      onDisk = execFileSync("grep", ["-rlaF", "Secret0123", folder], { stdio: "pipe" }).toString();
    } catch {
      onDisk = "";
    }
    return prepare(request, ...rest);
  };
  worker.start();
  assert.equal((await state("img_d", "ready"))!.commit, commit);
  assert.ok(served.seen.length > 0);
  assert.equal(onDisk, "");
  assert.doesNotMatch(store.requests[0].config!, /Secret|uthorization|extraheader/i);
  await waitFor("the log", () => backend.logOf("img_d").includes("Ready after"));
  const log = backend.logOf("img_d");
  assert.match(log, /using \*\*\*\nand \*\*\*\n/);
  assert.doesNotMatch(log + logs.join("\n") + JSON.stringify(backend.heartbeats), /Secret0123/);
  assert.deepEqual(backend.logs.map(({ seq }) => seq), backend.logs.map((_, index) => index + 1));

  // A refusal names no token either.
  backend.imageAccess = { ...backend.imageAccess, auth: { username: "x-access-token", token: `${token}-old` } };
  backend.answer = { images: [dockerfile("img_e")] };
  const failed = await state("img_e", "failed");
  assert.doesNotMatch(failed!.error! + backend.logOf("img_e") + logs.join("\n"), /Secret0123/);
});

test("a log masks a secret that comes in pieces, also in an endless line, and keeps the end of a long one", async () => {
  const secret = "s3cr3t-s3cr3t-s3cr3t";
  const sent: string[] = [];
  const make = () => {
    sent.length = 0;
    const log = new ImageLog({ send: async (_, text) => void sent.push(text), onError: assert.fail, flushMs: 1 });
    log.mask(secret);
    return log;
  };
  let log = make();
  log.write("a s3cr3t-s3");
  await new Promise((resolve) => setTimeout(resolve, 20));
  log.write("cr3t-s3cr3t b\n");
  await log.end();
  assert.equal(sent.join(""), "a *** b\n");

  log = make();
  for (const char of `${"x ".repeat(9_000)}${secret}${" y".repeat(9_000)}`.match(/.{1,7}/g)!) log.write(char);
  await log.end();
  assert.ok(sent.join("").includes("x ***"));
  assert.ok(!sent.join("").includes("s3cr3t"));

  log = make();
  log.write(`${"line\n".repeat(200_000)}last\n`);
  await log.end();
  assert.ok(sent.join("").length < 300_000);
  assert.ok(sent.join("").endsWith("line\nlast\n"));
});

test("a new provider claims once the server knows which images it has, or after a while", { timeout: 60_000 }, async (t) => {
  const { backend, worker, provider, state } = setup(t, [registry("img_1")]);
  const next = new FakeProvider("next");
  const store = new FakeStore();
  next.images = store;
  store.gate = new Promise(() => {});
  const list = deferred<void>();
  store.list = async () => {
    await list.promise;
    return [];
  };
  worker.start();
  await state("img_1", "ready");
  // What the last provider had is on another engine. The server still thinks it is here.
  const from = backend.heartbeats.length;
  provider.close = async () => {};
  replacement.set(backend, next);
  backend.set({ cpus: 1, runtime: "container" });
  await waitFor("the new one", () => backend.heartbeats.slice(from).some((beat) => beat.provider === "next" && beat.status?.state === "ready"));
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.ok(backend.claims.every((claim) => claim.provider !== "next"));
  list.resolve();
  await waitFor("a claim", () => backend.claims.at(-1)?.provider === "next");
  const known = backend.heartbeats.find((beat) => beat.provider === "next" && beat.images);
  assert.notEqual(known?.images?.find(({ id }) => id === "img_1")?.state, "ready");
});
