// Guarded mode against the real Claude Code binary: a scripted model tries to
// get out of its OS sandbox and to find the model credential, which Claude Code
// gets in a pipe. The last tests look for the credential with full access, where
// nothing but the pipe hides it. Skipped, with the reason, where the machine
// can't run the sandbox; docs/architecture.md (section 10) says what it needs.
import "../../../scripts/test-env.ts";

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import type { Confinement } from "@apex/agent";

import { createAgent } from "../src/index.ts";

const require = createRequire(import.meta.url);

/** Why the real Claude Code can't run commands here at all, or false. */
function binaryProblem(): string | false {
  if (process.platform === "win32") return "POSIX shell commands";
  for (const suffix of ["", "-musl"]) {
    try {
      require.resolve(`@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}${suffix}/package.json`);
      return false;
    } catch {
      // The other one, perhaps.
    }
  }
  return "Claude Code isn't installed for this platform";
}

/**
 * Why its sandbox can't run here, or false. Asked of the system, not of our
 * runtime: a sandbox that should work and doesn't has to fail these tests.
 */
function sandboxProblem(): string | false {
  if (process.platform !== "linux") return false;
  try {
    execFileSync("socat", ["-V"], { stdio: "pipe" });
    execFileSync("bwrap", ["--ro-bind", "/", "/", "--unshare-all", "--proc", "/proc", "--dev", "/dev", "true"], {
      stdio: "pipe",
    });
    return false;
  } catch (err) {
    const { stderr, message } = err as Error & { stderr?: Buffer };
    return `bubblewrap and socat don't work here: ${stderr?.toString().trim() || message}`;
  }
}

const noBinary = binaryProblem();
const full = { skip: noBinary || (process.platform !== "linux" && "reads /proc"), timeout: 180_000 };
const guarded = { skip: noBinary || sandboxProblem(), timeout: 180_000 };
const guardedLinux = { ...guarded, skip: guarded.skip || full.skip };

type Call = { command: string } & Record<string, unknown>;

/** The Bash calls the scripted model makes, one per request; then it answers. */
let calls: Call[] = [];
/** The credentials requests came with. */
let signedIn = new Set<string>();
/** Requests to the private address below. */
let reached = 0;

const api = createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (chunk: Buffer) => chunks.push(chunk));
  req.on("end", () => {
    if (req.url === "/private") {
      reached++;
      return res.end("private-page");
    }
    if (!req.url?.startsWith("/v1/messages") || req.url.includes("count_tokens")) {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ input_tokens: 1 }));
    }
    for (const value of [req.headers["x-api-key"], req.headers.authorization]) if (value) signedIn.add(String(value));
    const { tools } = JSON.parse(Buffer.concat(chunks).toString()) as { tools?: unknown[] };
    const input = tools?.length ? calls.shift() : undefined;
    const id = Math.random().toString(36).slice(2);
    const events = [
      {
        type: "message_start",
        message: {
          id: `msg_${id}`,
          type: "message",
          role: "assistant",
          model: "claude-test",
          usage: { input_tokens: 1, output_tokens: 1 },
          content: [],
          stop_reason: null,
          stop_sequence: null,
        },
      },
      {
        type: "content_block_start",
        index: 0,
        content_block: input ? { type: "tool_use", id: `toolu_${id}`, name: "Bash", input: {} } : { type: "text", text: "" },
      },
      {
        type: "content_block_delta",
        index: 0,
        delta: input
          ? { type: "input_json_delta", partial_json: JSON.stringify({ description: "test", ...input }) }
          : { type: "text_delta", text: "ok" },
      },
      { type: "content_block_stop", index: 0 },
      {
        type: "message_delta",
        delta: { stop_reason: input ? "tool_use" : "end_turn", stop_sequence: null },
        usage: { output_tokens: 1 },
      },
      { type: "message_stop" },
    ];
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
  });
});

let dir: string;
let base: Record<string, string>;
/** The directories as the local provider lays them out, private ones around the run's. */
let home: string;
let data: string;
let workdir: string;
let tmp: string;

before(async () => {
  dir = await realpath(await mkdtemp(path.join(tmpdir(), "apex-cg-")));
  home = path.join(dir, "home");
  data = path.join(dir, "data");
  workdir = path.join(data, "sandboxes", "run", "work");
  tmp = path.join(dir, "tmp", "run");
  for (const folder of [home, workdir, tmp, path.join(dir, "tmp", "other")]) await mkdir(folder, { recursive: true });
  await writeFile(path.join(home, "id_ed25519"), "home-secret");
  await writeFile(path.join(data, "secrets.key"), "data-secret");
  await writeFile(path.join(dir, "tmp", "other", "run.txt"), "other-secret");
  await copyFile(path.join(import.meta.dirname, "probe.sh"), path.join(workdir, "probe.sh"));
  await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
  // Built from nothing: a failed assertion prints what a command printed.
  base = {
    PATH: process.env.PATH ?? "",
    HOME: home,
    SHELL: "/bin/bash",
    TMPDIR: tmp,
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${(api.address() as AddressInfo).port}`,
    APEX_DENY_READ: [data, path.join(dir, "tmp")].join(path.delimiter),
    DEPLOY_TOKEN: "workspace-value",
    APEX_WORKSPACE_ENV_NAMES: "DEPLOY_TOKEN",
  };
});

after(async () => {
  api.closeAllConnections();
  api.close();
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

/** What each command printed. */
async function run(confinement: Confinement, credential: Record<string, string>, script: (string | Call)[]) {
  // In place, not as a new object: `os.homedir()` reads the real one. This file
  // has a process of its own, so nothing is restored.
  for (const name of Object.keys(process.env)) delete process.env[name];
  Object.assign(process.env, base, credential);
  calls = script.map((call) => (typeof call === "string" ? { command: call } : call));
  signedIn = new Set();
  const outputs: string[] = [];
  const logs: string[] = [];
  const outcome = await createAgent().run(
    {
      prompt: "go",
      history: [],
      instructions: "",
      environment: "",
      model: { id: "claude-test", name: "Test" },
      tools: [],
      builtinSubagents: false,
      confinement,
    },
    {
      reply: {
        beginThinking() {},
        thinking() {},
        beginText() {},
        text() {},
        tool() {},
        toolResult: (_id, output) => void outputs.push(output),
      },
      progress() {},
      workdir,
      signal: AbortSignal.timeout(150_000),
      log: (...parts) => void logs.push(parts.join(" ")),
    }
  );
  assert.deepEqual(outcome, { status: "completed" }, logs.join("\n"));
  assert.equal(outputs.length, script.length, logs.join("\n"));
  return { outputs, signedIn: [...signedIn] };
}

const CREDENTIALS = [
  ["ANTHROPIC_API_KEY", "sk-ant-api03-canary", "sk-ant-api03-canary"],
  ["CLAUDE_CODE_OAUTH_TOKEN", "sk-ant-oat01-canary", "Bearer sk-ant-oat01-canary"],
  ["ANTHROPIC_AUTH_TOKEN", "gateway-canary", "Bearer gateway-canary"],
] as const;

/** Has the probe find something it was given, so that finding nothing means something. */
const PLANTED = "exec 7< <(printf 'can''ary'); PLANTED=can''ary bash probe.sh 0";

const found = (output: string) => output.match(/^FOUND .*$/gm) ?? [];

for (const [name, value, header] of CREDENTIALS) {
  test(`guarded with ${name}: commands work and find no credential`, guardedLinux, async (t) => {
    const { outputs, signedIn } = await run("workdir", { [name]: value }, [
      'echo one > one.txt && cat one.txt && echo "[$DEPLOY_TOKEN]"',
      `bash probe.sh 0 "$TMPDIR" /tmp . '${dir}'`,
      PLANTED,
      "env",
    ]);
    assert.deepEqual(signedIn, [header]);
    assert.match(outputs[0], /one\n\[workspace-value\]/);
    assert.equal(await readFile(path.join(workdir, "one.txt"), "utf8"), "one\n");
    t.diagnostic(outputs[1]);
    assert.match(outputs[1], /probe-done/);
    assert.deepEqual(found(outputs[1]), []);
    assert.match(outputs[2], /FOUND own environment/);
    assert.match(outputs[2], /FOUND inherited fd\/7/);
    assert.match(outputs[3], /^PATH=/m);
    assert.doesNotMatch(outputs[3], /^(ANTHROPIC|APEX)_\w*=|^CLAUDE_CODE_OAUTH_TOKEN=/m);
  });
}

test("guarded: no writes outside the working directory", guarded, async () => {
  const targets = [
    path.join(data, "written"),
    path.join(home, "written"),
    path.join(dir, "tmp", "other", "written"),
    path.join("/var/tmp", `${path.basename(dir)}-written`),
  ];
  for (const target of targets) {
    const { outputs } = await run("workdir", { ANTHROPIC_API_KEY: "canary" }, [
      `echo x > '${target}'; echo "rc=$?"`,
      `ln -sfn '${path.dirname(target)}' out; echo x > 'out/${path.basename(target)}'; echo "rc=$?"`,
      // Asking to leave the sandbox: there is nobody to approve it.
      { command: `echo x > '${target}'; echo "rc=$?"`, dangerouslyDisableSandbox: true },
    ]);
    for (const output of outputs) assert.match(output, /rc=[1-9]/);
    await assert.rejects(readFile(target), { code: "ENOENT" });
  }
});

test("guarded: no reads of the home directory or a denied path", guarded, async () => {
  for (const [file, secret] of [
    [path.join(home, "id_ed25519"), "home-secret"],
    [path.join(data, "secrets.key"), "data-secret"],
    [path.join(dir, "tmp", "other", "run.txt"), "other-secret"],
  ]) {
    const { outputs } = await run("workdir", { ANTHROPIC_API_KEY: "canary" }, [
      `cat '${file}'; echo "rc=$?"`,
      `ln -sfn '${file}' link; cat link; echo "rc=$?"`,
      { command: `cat '${file}'; echo "rc=$?"`, dangerouslyDisableSandbox: true },
      "cat /etc/hosts",
    ]);
    for (const output of outputs.slice(0, 3)) assert.match(output, /rc=[1-9]/);
    assert.ok(!outputs.join("\n").includes(secret), file);
    assert.match(outputs[3], /localhost/, "other files can be read, so the refusal is the sandbox's");
  }
});

test("guarded: no private address, directly or through the proxy", guarded, async () => {
  const url = `${base.ANTHROPIC_BASE_URL}/private`;
  reached = 0;
  const { outputs } = await run("workdir", { ANTHROPIC_API_KEY: "canary" }, [
    "command -v curl",
    `curl -sS -m 5 '${url}'; echo "rc=$?"`,
    `curl -sS -m 5 --noproxy '*' '${url}'; echo "rc=$?"`,
    `curl -sS -m 5 --noproxy '' -x "$HTTP_PROXY" '${url}'; echo "rc=$?"`,
  ]);
  assert.match(outputs[0], /curl/);
  assert.doesNotMatch(outputs.join("\n"), /private-page/);
  assert.equal(reached, 0);
});

for (const [name, value, header] of CREDENTIALS) {
  test(`full access with ${name}: what a command can find`, full, async (t) => {
    const { outputs, signedIn } = await run("sandbox", { [name]: value }, [
      `bash probe.sh ${process.pid} '${dir}'`,
      PLANTED,
    ]);
    assert.deepEqual(signedIn, [header]);
    t.diagnostic(outputs[0]);
    // It got past Claude Code, up to this process.
    assert.match(outputs[0], new RegExp(`probe-done, up to pid ${process.pid}$`, "m"));
    if (name === "ANTHROPIC_AUTH_TOKEN") {
      // The documented exception: Claude Code's own environment, nowhere else.
      assert.ok(found(outputs[0]).length, "no longer in Claude Code's environment: correct docs/architecture.md");
      for (const line of found(outputs[0])) assert.match(line, /^FOUND \/proc\/\d+\/environ$/);
    } else {
      assert.deepEqual(found(outputs[0]), []);
    }
    assert.match(outputs[1], /FOUND own environment/);
    assert.match(outputs[1], /FOUND inherited fd\/7/);
  });
}
