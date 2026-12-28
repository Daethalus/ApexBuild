// The computer's own ChatGPT sign-in after a run refreshed its copy, with
// made-up tokens. Two tests use the real Codex binary against a fake token
// server; a proxy that refuses everything stands between it and the network.
import assert from "node:assert/strict";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";

import "../../../scripts/test-env.ts";

import { codexInstalled } from "../src/catalog.ts";
import { chatGptSignIn, createCodexHome, keepRefreshedSignIn, removeCodexHome } from "../src/home.ts";
import { createAgent } from "../src/index.ts";

const jwt = (claims: object) =>
  ["header", JSON.stringify(claims), "signature"].map((part) => Buffer.from(part).toString("base64url")).join(".");
const HOUR = 3600;
const now = Math.floor(Date.now() / 1000);
const auth = (name: string, { account = "made-up-account", expires = now - HOUR } = {}) =>
  JSON.stringify(
    {
      auth_mode: "chatgpt",
      OPENAI_API_KEY: null,
      tokens: {
        id_token: jwt({ email: "a@example.com", "https://api.openai.com/auth": { chatgpt_account_id: account, chatgpt_plan_type: "plus" } }),
        access_token: jwt({ exp: expires, jti: `made-up-access-${name}` }),
        refresh_token: `made-up-refresh-${name}`,
        account_id: account,
      },
      last_refresh: "2026-01-01T00:00:00Z",
    },
    null,
    2
  );
const OLD = auth("old");
const NEW = auth("new", { expires: now + HOUR });

let codexDir: string;
let file: string;

beforeEach(async () => {
  codexDir = path.join(await mkdtemp(path.join(tmpdir(), "apex-codex-sign-in-")), ".codex");
  await mkdir(codexDir);
  file = path.join(codexDir, "auth.json");
  await writeFile(file, `${OLD}\n`, { mode: 0o600 });
  process.env.CODEX_HOME = codexDir;
});
afterEach(async () => {
  delete process.env.CODEX_HOME;
  delete process.env.CODEX_AUTH_JSON;
  delete process.env.OPENAI_API_KEY;
  await chmod(codexDir, 0o700);
  await rm(path.dirname(codexDir), { recursive: true, force: true });
});

/** A run whose Codex leaves `left` in its copy. Returns what was logged and saved as a secret. */
async function afterRun(left: string, meanwhile?: () => Promise<unknown>) {
  const home = await createCodexHome({ provider: "openai", model: "m", instructions: "hi", builtinSubagents: false });
  const logs: string[] = [];
  const saved: string[][] = [];
  try {
    await writeFile(home.authFile, left);
    await meanwhile?.();
    await keepRefreshedSignIn(home, {
      log: (...parts) => void logs.push(parts.join(" ")),
      saveSecret: async (...secret) => void saved.push(secret),
    });
  } finally {
    await removeCodexHome(home);
  }
  const log = logs.join("\n");
  assert.doesNotMatch(log, /made-up|eyJ/, "a log names no value");
  assert.deepEqual((await readdir(codexDir)).filter((name) => name.includes(".apex-")), [], "nothing is left beside it");
  return { log, saved };
}

const content = async () => (await readFile(file, "utf8")).trim();

test("a refreshed sign-in goes back to the computer's auth.json, private again", async () => {
  await chmod(file, 0o644);
  const { log, saved } = await afterRun(NEW);
  assert.equal(await content(), NEW);
  if (process.platform !== "win32") assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.match(log, /Kept the refreshed/);
  assert.deepEqual(saved, [], "it isn't the workspace's secret");
});

test("an unchanged one isn't written", async () => {
  const before = await stat(file);
  const { log } = await afterRun(OLD);
  const after = await stat(file);
  assert.deepEqual([after.ino, after.mtimeMs], [before.ino, before.mtimeMs]);
  assert.equal(log, "");
});

test("one that somebody else changed or removed meanwhile stays as they left it", async () => {
  const theirs = auth("theirs");
  const { log } = await afterRun(NEW, () => writeFile(file, theirs));
  assert.equal(await content(), theirs);
  assert.match(log, /changed during the run/);

  await writeFile(file, OLD);
  await afterRun(NEW, () => rm(file));
  await assert.rejects(stat(file), { code: "ENOENT" });
});

test("a link is followed, not replaced", { skip: process.platform === "win32" }, async () => {
  const real = path.join(path.dirname(codexDir), "dotfiles-auth.json");
  await writeFile(real, OLD);
  await rm(file);
  await symlink(real, file);
  await afterRun(NEW);
  assert.ok((await lstat(file)).isSymbolicLink());
  assert.equal((await readFile(real, "utf8")).trim(), NEW);
});

test("a folder that can't be written only costs a log line", async (t) => {
  if (process.platform === "win32") return t.skip("POSIX modes");
  if (process.getuid?.() === 0) {
    // Root may write anywhere, so the temp file's name is made impossible instead.
    const long = path.join(codexDir, "a".repeat(250));
    await writeFile(long, OLD);
    await rm(file);
    await symlink(long, file);
    const { log } = await afterRun(NEW);
    assert.match(log, /Couldn't keep .*ENAMETOOLONG/);
    assert.equal((await readFile(long, "utf8")).trim(), OLD);
    return;
  }
  await chmod(codexDir, 0o500);
  const { log } = await afterRun(NEW);
  assert.match(log, /Couldn't keep .*EACCES/);
  assert.equal(await content(), OLD);
});

test("half a file or another account's sign-in never replaces it", async () => {
  for (const left of [NEW.slice(0, 200), "{}", auth("new", { account: "another-account" })]) {
    const { log } = await afterRun(left);
    assert.equal(await content(), OLD);
    assert.match(log, /Couldn't keep/);
  }
});

test("the workspace's sign-in still goes back to the workspace", async () => {
  process.env.CODEX_AUTH_JSON = OLD;
  const { saved } = await afterRun(NEW);
  assert.deepEqual(saved, [["CODEX_AUTH_JSON", NEW, OLD]]);
  assert.equal(await content(), OLD, "the computer's own isn't touched");
  assert.equal((await chatGptSignIn())?.file, undefined);
});

test("a run with an API key has no sign-in to keep", async () => {
  process.env.OPENAI_API_KEY = "made-up-key";
  await afterRun(NEW);
  assert.equal(await content(), OLD);
});

test("with both, a run signs in with the one it was told to", async () => {
  process.env.OPENAI_API_KEY = "made-up-key";
  process.env.CODEX_AUTH_JSON = OLD;
  for (const [credential, signIn] of [[undefined, undefined], ["OPENAI_API_KEY", undefined], ["CODEX_AUTH_JSON", OLD]]) {
    const home = await createCodexHome({
      provider: "openai",
      model: "m",
      instructions: "hi",
      builtinSubagents: false,
      ...(credential && { credential }),
    });
    await removeCodexHome(home);
    assert.equal(home.signIn?.json, signIn);
  }
});

for (const kind of ["run", "one-shot answer"] as const) {
  test(`what the real Codex refreshed in a ${kind} is in the computer's auth.json`, { skip: !codexInstalled(), timeout: 90_000 }, async () => {
    let refreshes = 0;
    const server = createServer((req, res) => {
      req.resume();
      if (req.url !== "/token") return void res.writeHead(502).end();
      refreshes++;
      const { tokens } = JSON.parse(NEW);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id_token: tokens.id_token, access_token: tokens.access_token, refresh_token: tokens.refresh_token }));
    });
    server.on("connect", (_req, socket) => socket.end("HTTP/1.1 502 Refused\r\n\r\n"));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const names = { HTTPS_PROXY: url, HTTP_PROXY: url, NO_PROXY: "127.0.0.1", CODEX_REFRESH_TOKEN_URL_OVERRIDE: `${url}/token` };
    const saved = Object.fromEntries(Object.keys(names).map((name) => [name, process.env[name]]));
    Object.assign(process.env, names);
    const workdir = path.join(path.dirname(codexDir), "work");
    await mkdir(workdir);
    // The model can't be reached, so it is stopped once the tokens are there.
    const stop = new AbortController();
    const poll = setInterval(() => refreshes && setTimeout(() => stop.abort(), 2_000), 100);
    const model = { id: "gpt-6.2-sol", name: "Test" };
    const context = { signal: AbortSignal.any([stop.signal, AbortSignal.timeout(60_000)]), log() {} };
    try {
      if (kind === "run") {
        await createAgent().run(
          { prompt: "hi", history: [], instructions: "", environment: "", model, tools: [], builtinSubagents: false, confinement: "sandbox" },
          {
            ...context,
            reply: { beginThinking() {}, thinking() {}, beginText() {}, text() {}, tool() {}, toolResult() {} },
            progress() {},
            workdir,
          }
        );
      } else {
        await createAgent().complete!({ instructions: "", prompt: "hi", model, maxTokens: 10 }, context).catch(() => {});
      }
      assert.equal(refreshes, 1);
      assert.equal(JSON.parse(await content()).tokens.refresh_token, "made-up-refresh-new");
    } finally {
      clearInterval(poll);
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      server.close();
      server.closeAllConnections();
    }
  });
}
