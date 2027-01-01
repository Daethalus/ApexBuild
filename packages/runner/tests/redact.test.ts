// Masking of secret values (src/redact.ts), with made-up ones, in the forms
// they turn up in and at every place a run sends something out.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import { gunzipSync } from "node:zlib";

import type { RunnerEventBody } from "@apex/protocol/runner";

import { Backend } from "../src/backend.ts";
import { knownCredentials } from "../src/model-secrets.ts";
import { ReplyWriter } from "../src/output.ts";
import { platformTools } from "../src/platform-tools.ts";
import {
  addCredential,
  redactDeep,
  redactJsonLine,
  redactText,
  setRedactionValues,
  StreamRedactor,
} from "../src/redact.ts";
import { createAgent as scriptedAgent } from "../src/scripted.ts";
import { generateTitle } from "../src/title.ts";
import { transcriptDir, TranscriptSync } from "../src/transcript.ts";

/** Random-looking text that is the same on every run. */
function noise(length: number, seed: number, alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_") {
  let state = seed;
  let out = "";
  while (out.length < length) {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    out += alphabet[Math.floor(state / 65_536) % alphabet.length];
  }
  return out;
}

const KEY = `sk-made-up-${noise(80, 1)}`;
const jwt = (seed: number) => `${noise(36, seed)}.${noise(700, seed + 1)}.${noise(342, seed + 2)}`;
const signIn = (seed: number) => ({
  auth_mode: "chatgpt",
  OPENAI_API_KEY: null,
  tokens: {
    id_token: jwt(seed),
    access_token: jwt(seed + 10),
    refresh_token: `rt.1.${noise(90, seed + 20, "abcdefghijklmnopqrstuvwxyz0123456789+/")}==`,
    account_id: "00000000-1111-2222-3333-444444444444",
  },
  last_refresh: "2026-12-01T10:00:00.000Z",
});
const AUTH = signIn(100);
const AUTH_JSON = JSON.stringify(AUTH, null, 2);
const TOKENS = [AUTH.tokens.id_token, AUTH.tokens.access_token, AUTH.tokens.refresh_token];

afterEach(() => setRedactionValues([]));

/** No 16 characters in a row of any secret are left, however the text is wrapped or escaped. */
function assertClean(text: string, secrets: string[] = [KEY, ...TOKENS]) {
  const plain = text.replace(/\\+[nr]|\s/g, "");
  for (const [index, secret] of secrets.entries()) {
    for (let at = 0; at + 16 <= secret.length; at++) {
      const piece = secret.slice(at, at + 16);
      // Never the text itself: only which secret and where.
      assert.ok(!text.includes(piece) && !plain.includes(piece), `secret ${index} shows at ${at}`);
    }
  }
}

const fold = (text: string, width: number, separator = "\n") =>
  text.match(new RegExp(`.{1,${width}}`, "g"))!.join(separator);

test("a credential is masked in every form it turns up in", () => {
  setRedactionValues([], [KEY, AUTH_JSON]);
  const secrets = [KEY, ...TOKENS];
  for (const secret of secrets) {
    const forms = {
      plain: `KEY=${secret}\nPATH=/bin`,
      json: JSON.stringify({ env: `A=${secret}\n` }),
      "json in json": JSON.stringify({ body: JSON.stringify({ body: JSON.stringify({ secret }) }) }),
      "url-encoded": `https://example.com/?key=${encodeURIComponent(secret)}&x=1`,
      "url-encoded, lower case": encodeURIComponent(secret).replace(/%../g, (code) => code.toLowerCase()),
      "wrapped lines": fold(secret, 60),
      "wrapped lines in JSON": JSON.stringify({ output: fold(secret, 76, "\r\n") }),
      "wrapped with a backslash": fold(secret, 60, "\\\n  "),
      "cut off at the end": secret.slice(0, 40),
      "cut off at the start": secret.slice(-40),
      "cut out of the middle": `… ${secret.slice(20, 60)} …`,
    };
    for (const [form, text] of Object.entries(forms)) {
      const safe = redactText(text);
      assert.match(safe, /\*\*\*/, form);
      assertClean(safe);
      assertClean(decodeURIComponent(safe));
    }
    // In base64, on its own or inside something longer, at every alignment.
    for (const before of ["", "u", "us", "user:"]) {
      for (const encoding of ["base64", "base64url"] as const) {
        const encoded = Buffer.from(`${before}${secret} and more`).toString(encoding);
        for (const text of [encoded, fold(encoded, 76)]) {
          const safe = redactText(`Basic ${text}`);
          assert.match(safe, /\*\*\*/);
          for (const part of safe.replace(/\s/g, "").split("***")) {
            for (let skip = 0; skip < 4; skip++) {
              assertClean(Buffer.from(part.slice(skip), "base64").toString("latin1"));
            }
          }
        }
      }
    }
  }
});

test("the tokens inside a ChatGPT sign-in are masked one by one, and the rest of it isn't", () => {
  setRedactionValues([], [AUTH_JSON]);
  assert.equal(redactText(TOKENS.join(" ")), "*** *** ***");
  assert.equal(redactText(`"auth_mode": "chatgpt" ${AUTH.tokens.account_id} ${AUTH.last_refresh}`), `"auth_mode": "chatgpt" ${AUTH.tokens.account_id} ${AUTH.last_refresh}`);
  // As the file is printed, reformatted, in another document and in base64.
  for (const text of [
    AUTH_JSON,
    JSON.stringify(AUTH),
    JSON.stringify(AUTH, null, "\t"),
    JSON.stringify({ CODEX_AUTH_JSON: AUTH_JSON }),
  ]) {
    assertClean(redactText(text));
  }
  assertClean(Buffer.from(redactText(Buffer.from(AUTH_JSON).toString("base64")), "base64").toString("latin1"));
});

test("a refreshed sign-in is masked as well as the one before it", () => {
  setRedactionValues([], [AUTH_JSON]);
  const next = signIn(500);
  const all = [...TOKENS, next.tokens.id_token, next.tokens.access_token, next.tokens.refresh_token];
  addCredential(JSON.stringify(next));
  assertClean(redactText(all.join("\n\n--\n\n")), all);
});

test("a workspace's value is masked as a whole, and ordinary text stays", () => {
  setRedactionValues(["https://github.com/example/private", 'pass "word"\\1'], [KEY]);
  assert.equal(redactText("see https://github.com/example/public"), "see https://github.com/example/public");
  assert.equal(redactText("clone https://github.com/example/private now"), "clone *** now");
  assert.equal(redactText(JSON.stringify(JSON.stringify('pass "word"\\1'))), '"\\"***\\""');
  assert.equal(redactText(encodeURIComponent('pass "word"\\1')), "***");
  const prose = "sk-made-up is how the key starts; nothing here is secret.\\n\n".repeat(50);
  assert.equal(redactText(prose), prose);
});

test("long runs of backslashes and spaces take no time", () => {
  setRedactionValues([], [KEY]);
  const started = Date.now();
  redactText(`${"\\".repeat(5_000)}${KEY.slice(20, 40)}${"\\".repeat(5_000)}x${" ".repeat(5_000)}${KEY.slice(20, 40)}`);
  assert.ok(Date.now() - started < 1_000);
});

test("a transcript line stays JSON", () => {
  setRedactionValues(["1", "end"], [KEY]);
  const line = JSON.stringify({ n: 1, text: `end ${KEY}` });
  assert.deepEqual(JSON.parse(redactJsonLine(line)), { n: 1, text: "*** ***" });
  assert.equal(redactJsonLine('{"b": 2}'), '{"b": 2}');
  assert.equal(redactJsonLine(`{"cut": "${KEY}`), '{"cut": "***');
  assert.deepEqual(redactDeep({ [KEY]: [KEY] }), { "***": ["***"] });
});

test("streamed text is masked wherever it is split", () => {
  setRedactionValues(["workspace-value"], [KEY, AUTH_JSON]);
  const text = `Here: ${KEY}, workspace-value and\n${fold(TOKENS[1], 64)}\nthen the end, sk-made-up`;
  for (const size of [1, 2, 3, 7, 15, 16, 17, 64, 1_000]) {
    const stream = new StreamRedactor();
    let out = "";
    for (let at = 0; at < text.length; at += size) {
      out += stream.push(text.slice(at, at + size));
      assertClean(out);
      assert.ok(!out.includes("workspace-v"));
    }
    out += stream.flush();
    assert.equal(out, "Here: ***, *** and\n***\nthen the end, sk-made-up", `in pieces of ${size}`);
  }
  // Text that can't be the start of a value isn't held back.
  assert.equal(new StreamRedactor().push("Hello, wörld! "), "Hello, wörld! ");
});

test("the reply masks text, reasoning and tool results before it cuts them", () => {
  setRedactionValues([], [KEY]);
  const events: RunnerEventBody[] = [];
  const reply = new ReplyWriter((event) => events.push(event));
  const half = KEY.length / 2;
  reply.thinking(`hm ${KEY.slice(0, half)}`);
  reply.thinking(`${KEY.slice(half)} ok`);
  reply.beginText();
  reply.text(`It is ${KEY.slice(0, half)}`);
  reply.text(KEY.slice(half));
  reply.tool({ id: "t", name: "Bash", state: "input-available", input: {} });
  // The limit on what is shown falls into the value.
  reply.toolResult("t", `${"x".repeat(3_995)} ${KEY}`, false);
  reply.beginText();
  reply.text("Ends with sk-made");
  reply.finish();
  assertClean(JSON.stringify(events));
  const text = events.map((event) => (event.type === "text-delta" ? event.delta : "")).join("");
  assert.equal(text, "It is ***\n\nEnds with sk-made");
  const thinking = events.map((event) => (event.type === "reasoning-delta" ? event.delta : "")).join("");
  assert.equal(thinking, "hm *** ok");
  // Nothing held back shows up after the block it belongs to.
  const types = events.map((event) => event.type);
  assert.ok(types.lastIndexOf("reasoning-delta") < types.indexOf("reasoning-end"));
  assert.ok(types.indexOf("text-delta") < types.indexOf("tool-updated"));
  assert.equal(types.at(-1), "message-finish");
  assert.ok(!JSON.stringify(events).includes("sk-ma…"));
});

/** A reply and what it has shown so far. */
function shownReply() {
  const events: RunnerEventBody[] = [];
  const reply = new ReplyWriter((event) => events.push(event));
  const shown = (type: "text-delta" | "reasoning-delta" = "text-delta") =>
    events.map((event) => (event.type === type ? event.delta : "")).join("");
  return { reply, events, shown };
}

test("a block's end shows all of it at once", () => {
  // The sign-in's tokens contain dots, so a final one could start a piece.
  setRedactionValues([], [AUTH_JSON]);
  const { reply, shown } = shownReply();
  reply.beginThinking();
  reply.thinking("Let me check.");
  assert.equal(shown("reasoning-delta"), "Let me check");
  reply.endBlock();
  assert.equal(shown("reasoning-delta"), "Let me check.");
  reply.beginText();
  reply.text("Working.");
  assert.equal(shown(), "Working");
  reply.endBlock();
  assert.equal(shown(), "Working.");
});

test("a credential split over a block's deltas is still masked", () => {
  setRedactionValues([], [AUTH_JSON]);
  const token = AUTH.tokens.access_token;
  for (const size of [1, 7, 15, 40]) {
    const { reply, events, shown } = shownReply();
    reply.beginText();
    const text = `It is ${token}.`;
    for (let at = 0; at < text.length; at += size) reply.text(text.slice(at, at + size));
    reply.endBlock();
    assert.equal(shown(), "It is ***.", `deltas of ${size}`);
    assertClean(JSON.stringify(events));
  }
});

test("a credential split over two reasoning blocks is masked from the second on", () => {
  setRedactionValues(["made-up-variable"], [KEY]);
  const { reply, events, shown } = shownReply();
  reply.thinking(`a ${KEY.slice(0, 10)}`);
  reply.endBlock();
  reply.endBlock();
  reply.thinking(KEY.slice(10, 14));
  reply.thinking(`${KEY.slice(14, 22)} b made-up-`);
  reply.endBlock();
  reply.thinking("variable c");
  reply.endBlock();
  // The first block's end is shown as it was when the block ended.
  assert.equal(shown("reasoning-delta"), `a ${KEY.slice(0, 10)}*** b made-up-*** c`);
  assertClean(JSON.stringify(events), [KEY]);
  // A new text block is a text of its own, as before.
  reply.beginText();
  reply.text("made-up-");
  reply.endBlock();
  reply.beginText();
  reply.text("variable");
  reply.endBlock();
  assert.equal(shown(), "made-up-\n\nvariable");
});

test("the scripted runtime reports the end of each block", async () => {
  setRedactionValues([], [AUTH_JSON]);
  const { reply, shown } = shownReply();
  const seen: string[] = [];
  const script = [{ thinking: "Hm." }, { reply: "Working." }, { sleep: 60_000 }];
  const stop = new AbortController();
  const run = scriptedAgent().run(
    { prompt: JSON.stringify(script) } as never,
    { reply, progress() {}, signal: stop.signal, log() {} } as never
  );
  while (!seen.length) {
    await new Promise((resolve) => setTimeout(resolve, 5));
    if (shown().length) seen.push(shown());
  }
  stop.abort();
  await run;
  assert.deepEqual(seen, ["Working."]);
  assert.equal(shown("reasoning-delta"), "Hm.");
});

test("saved transcripts are masked", async (t) => {
  setRedactionValues([], [AUTH_JSON]);
  const dir = await transcriptDir();
  t.after(() => rm(dir, { recursive: true, force: true }));
  let saved = "";
  const sync = new TranscriptSync({
    dir,
    log() {},
    worthSaving: () => true,
    redact: redactJsonLine,
    backend: {
      async uploadTranscript(file) {
        saved = gunzipSync(await readFile(file.path)).toString("utf8");
        return { ok: true };
      },
    },
  });
  await sync.begin("codex-sdk");
  const line = { output: JSON.stringify({ stdout: AUTH_JSON }) };
  await writeFile(sync.file, `${JSON.stringify(line)}\n${JSON.stringify({ text: TOKENS[1].slice(0, 300) })}\n`);
  await sync.finish();
  assertClean(saved);
  assert.equal(saved.trim().split("\n").map((entry) => JSON.parse(entry)).length, 2);
});

test("run issues and what an agent passes to platform tools are masked", async (t) => {
  setRedactionValues(["workspace-value"], [KEY]);
  const bodies: string[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      bodies.push(body);
      res.writeHead(200, { "content-type": "application/json" }).end('{"content":"ok"}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const backend = new Backend(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, "run-1", "token");
  await backend.reportIssue({ kind: "fatal", message: `boom ${KEY}`, details: { stack: `at ${KEY}`, argv: [KEY] } });
  const [tool] = platformTools(
    [{ name: "comment", description: "", inputSchema: { type: "object" } } as Parameters<typeof platformTools>[0][number]],
    backend
  );
  await tool.execute({ text: `the key is ${KEY}`, variable: "workspace-value" }, AbortSignal.timeout(5_000));
  assert.equal(bodies.length, 2);
  assertClean(bodies.join("\n"));
  // A variable may be what the tool needs.
  assert.match(bodies[1], /workspace-value/);
});

test("a title is masked before it is shortened", async () => {
  setRedactionValues([], [KEY]);
  const title = await generateTitle(
    [{ id: "x", name: "X", model: { id: "m", name: "M" } }] as Parameters<typeof generateTitle>[0],
    "hi",
    {
      sessionId: "s",
      load: async () => ({
        status: "ok",
        agent: { listModels: async () => [], run: async () => ({ status: "completed" }), complete: async () => `Use ${KEY}` },
      }),
      signal: new AbortController().signal,
      log() {},
    }
  );
  // The mask itself goes with the Markdown emphasis a title loses.
  assert.equal(title, "Use");
});

test("the runner's own credentials and local sign-ins are known too", async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), "apex-redact-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(path.join(home, ".codex"));
  await mkdir(path.join(home, ".pi", "agent"), { recursive: true });
  await writeFile(path.join(home, ".codex", "auth.json"), AUTH_JSON);
  const pi = { anthropic: { type: "oauth", access: noise(60, 900), refresh: noise(60, 901), expires: 1 } };
  await writeFile(path.join(home, ".pi", "agent", "auth.json"), JSON.stringify(pi));
  const other = noise(50, 950);
  const env = { OPENCODE_API_KEY: KEY, ANTHROPIC_AUTH_TOKEN: other, PATH: "/bin" };
  const own = noise(50, 951);
  setRedactionValues([], await knownCredentials({ OPENAI_API_KEY: own }, env, home));
  const all = [KEY, other, own, ...TOKENS, pi.anthropic.access, pi.anthropic.refresh];
  assertClean(redactText(all.join("\n--\n")), all);
  assert.equal(redactText("/bin"), "/bin");
});
