// The shell of an agent, through everything between the server and that shell:
// the local provider, a runner process, and the real Claude Code and Codex with
// fake models. Their own guarded tests start them without the first two, whose
// settings count as well: the runner's for git once broke every git command.
import "../../../scripts/test-env.ts";

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import type { RunAssignment, RunnerEvent } from "@apex/protocol/runner";
import { API_HEADER, API_HEADER_VALUE } from "@apex/protocol/version";

import { fakeResponses } from "../../agent-codex/tests/fake-responses.ts";
import { createLocalProvider } from "../../provider-local/src/index.ts";

/**
 * What needs a sign-in, with a helper such as a keychain's that would ask the
 * person and wait. A script, so that only the sandbox decides what it may do.
 */
const SIGN_IN = (host: string) => `
git config --file ../gitconfig credential.helper "!touch '$PWD/asked'; sleep 100;"
export GIT_CONFIG_GLOBAL="$PWD/../gitconfig"
git config --get-all credential.helper | grep -c sleep
if [ "$1" = fetch ]; then
  git fetch ${host}/private.git
else
  printf 'protocol=https\\nhost=git.example\\n\\n' | git credential fill
fi
echo "rc=$?"
`;

/** Why no command can run, or false. */
const noShell = process.platform === "win32" ? "POSIX shell commands" : false;

/**
 * Why the guarded tests can't run here, or false. Asked of the system, not of
 * our code: a sandbox that should work and doesn't has to fail these tests.
 */
function sandboxProblem(): string | false {
  if (noShell || process.platform !== "linux") return noShell;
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

const RUN_ID = "run-guarded-shell";
const RUNTIMES = {
  "claude-agent-sdk": { name: "Claude", model: { id: "claude-test", name: "Test" } },
  "codex-sdk": { name: "Codex", model: { id: "kimi-k3", name: "Kimi K3" } },
};

let dir: string;
let home: string;
let origin: string;
/** The runner API, a Messages API and a git host that wants a sign-in. */
let url: string;
let job: RunAssignment;
let events: RunnerEvent[] = [];
/** The commands the fake Claude still has to run. */
let commands: string[] = [];

const server = createServer((request, response) => {
  const chunks: Buffer[] = [];
  request.on("data", (chunk: Buffer) => chunks.push(chunk));
  request.on("end", () => answer(request, response, Buffer.concat(chunks)));
});

function answer(request: IncomingMessage, response: ServerResponse, body: Buffer) {
  const target = request.url ?? "";
  if (target.startsWith("/private.git")) {
    response.writeHead(401, { "www-authenticate": 'Basic realm="git"' });
    return response.end();
  }
  if (target.startsWith("/v1/messages")) return answerClaude(target, response, body);
  const respond = (status: number, value?: unknown) => {
    response.writeHead(status, { "content-type": "application/json", [API_HEADER]: API_HEADER_VALUE });
    response.end(value === undefined ? undefined : JSON.stringify(value));
  };
  const route = target.replace(`/api/runner/runs/${RUN_ID}`, "").split("?")[0];
  if (route === "" && request.method === "GET") return respond(200, { assignment: job });
  if (route === "/events") {
    const batch = (JSON.parse(body.toString()) as { events: RunnerEvent[] }).events;
    events.push(...batch);
    return respond(200, { status: "ok", lastSeq: events.at(-1)?.seq ?? 0, cancelRequested: false });
  }
  if (route === "/git/access") {
    return respond(200, {
      ok: true,
      repository: { name: "web", url: `file://${origin}`, defaultBranch: "main" },
      auth: null,
    });
  }
  if (route === "/commands") {
    response.writeHead(200, { "content-type": "text/event-stream", [API_HEADER]: API_HEADER_VALUE });
    return response.flushHeaders();
  }
  respond(204);
}

function answerClaude(target: string, response: ServerResponse, body: Buffer) {
  if (target.includes("count_tokens")) {
    response.writeHead(200, { "content-type": "application/json" });
    return response.end(JSON.stringify({ input_tokens: 1 }));
  }
  const { tools } = JSON.parse(body.toString()) as { tools?: unknown[] };
  const command = tools?.length ? commands.shift() : undefined;
  const id = Math.random().toString(36).slice(2);
  const message = { id: `msg_${id}`, type: "message", role: "assistant", model: "claude-test" };
  const stream = [
    {
      type: "message_start",
      message: {
        ...message,
        usage: { input_tokens: 1, output_tokens: 1 },
        content: [],
        stop_reason: null,
        stop_sequence: null,
      },
    },
    {
      type: "content_block_start",
      index: 0,
      content_block: command ? { type: "tool_use", id: `toolu_${id}`, name: "Bash", input: {} } : { type: "text", text: "" },
    },
    {
      type: "content_block_delta",
      index: 0,
      delta: command
        ? { type: "input_json_delta", partial_json: JSON.stringify({ command, description: "test" }) }
        : { type: "text_delta", text: "Done." },
    },
    { type: "content_block_stop", index: 0 },
    {
      type: "message_delta",
      delta: { stop_reason: command ? "tool_use" : "end_turn", stop_sequence: null },
      usage: { output_tokens: 1 },
    },
    { type: "message_stop" },
  ];
  response.writeHead(200, { "content-type": "text/event-stream" });
  response.end(stream.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
}

before(async () => {
  dir = await realpath(await mkdtemp(path.join(tmpdir(), "apex-gs-")));
  home = path.join(dir, "home");
  origin = path.join(dir, "web.git");
  const seed = path.join(dir, "seed");
  for (const folder of [home, seed]) await mkdir(folder);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  await writeFile(path.join(seed, "sign-in.sh"), SIGN_IN(url));
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" });
  git(seed, "init", "-b", "main");
  git(seed, "add", "-A");
  git(seed, "-c", "user.name=Seed", "-c", "user.email=seed@example.com", "commit", "-m", "first");
  git(dir, "clone", "--bare", seed, origin);
  git(origin, "config", "uploadpack.allowFilter", "true");
});

after(async () => {
  server.closeAllConnections();
  server.close();
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

/** One run in which the agent makes the calls in `script`: what each printed. */
async function run(
  runtime: keyof typeof RUNTIMES,
  fullAccess: boolean,
  branch: string,
  script: string[]
): Promise<string[]> {
  const codex = await fakeResponses({
    kind: "calls",
    calls: script.map((cmd) => ({ name: "exec_command", arguments: { cmd, yield_time_ms: 30_000 } })),
    answer: "Done.",
  });
  commands = [...script];
  events = [];
  job = {
    runId: RUN_ID,
    sessionId: "session",
    prompt: "Go",
    history: [],
    agent: { id: "agent", name: "Tester", instructions: "You are a test agent.", runtimes: [{ id: runtime, ...RUNTIMES[runtime] }] },
    role: "worker",
    environment: "",
    tools: [],
    isolation: "none",
    fullAccess,
    git: {
      workBranch: branch,
      author: { name: "Tester (ApexBuild)", email: "agents@apexbuild.invalid" },
      restore: [{ repository: "web", branch, baseBranch: "main" }],
    },
  };
  const logs: string[] = [];
  const provider = await createLocalProvider({
    runnerEntry: path.join(import.meta.dirname, "..", "src", "index.ts"),
    sandboxRoot: path.join(dir, "data", "sandboxes"),
    owner: "test",
    // Built from nothing: a failed assertion prints a command's environment.
    env: { PATH: process.env.PATH, HOME: home, SHELL: "/bin/bash", APEX_GIT_ALLOWED_PROTOCOLS: "https,file" },
    log: (...parts) => void logs.push(parts.join(" ")),
  });
  const sandbox = await provider.create(
    {
      runId: RUN_ID,
      attempt: 1,
      owner: "test",
      env: {
        APEX_BACKEND_URL: url,
        APEX_RUN_ID: RUN_ID,
        ANTHROPIC_BASE_URL: url,
        ANTHROPIC_API_KEY: "sk-ant-canary",
        APEX_CODEX_GO_BASE_URL: codex.baseUrl,
        APEX_CODEX_GO_MODELS_URL: codex.modelsUrl,
        OPENCODE_API_KEY: "sk-canary",
        // Somebody's own settings for git, one with a password.
        GIT_CONFIG_COUNT: "2",
        GIT_CONFIG_KEY_0: "color.ui",
        GIT_CONFIG_VALUE_0: "never",
        GIT_CONFIG_KEY_1: "http.https://git.example/.extraHeader",
        GIT_CONFIG_VALUE_1: "Authorization: canary",
      },
      runToken: "test-token",
      timeoutMs: 170_000,
    },
    new AbortController().signal
  );
  try {
    const exit = await sandbox.exited;
    const text = logs.join("\n");
    assert.equal(exit.ok, true, text);
    const finished = events.find((event) => event.type === "run-finished");
    assert.equal(finished?.type === "run-finished" && finished.status, "completed", `${JSON.stringify(finished)}\n${text}`);
    const outputs = new Map<string, string>();
    for (const event of events) {
      if (event.type !== "tool-updated" || !["output-available", "output-error"].includes(event.tool.state)) continue;
      outputs.set(event.tool.id, String(event.tool.output ?? event.tool.errorText));
    }
    assert.equal(outputs.size, script.length, text);
    return [...outputs.values()];
  } finally {
    await sandbox.destroy();
    await codex.close();
  }
}

const guardedProblem = sandboxProblem();

for (const runtime of Object.keys(RUNTIMES) as (keyof typeof RUNTIMES)[]) {
  for (const fullAccess of [false, true]) {
    const name = `${RUNTIMES[runtime].name}, ${fullAccess ? "full access" : "guarded"}: git works in the shell and never waits for a sign-in`;
    test(name, { skip: fullAccess ? noShell : guardedProblem, timeout: 180_000 }, async () => {
      const branch = `apex/${runtime}-${fullAccess ? "full" : "guarded"}`;
      const [status, log, fetched, filled, asked, env] = await run(runtime, fullAccess, branch, [
        "git -C web status --short --branch",
        "(cd web && echo new > new.txt && git add new.txt && git commit -q -m from-the-agent && git log --format='%s by %an')",
        "(cd web && bash sign-in.sh fetch)",
        "(cd web && bash sign-in.sh fill)",
        "ls web",
        // Not all of it: a tool's output is cut at 4,000 characters, and npm's variables alone can be more.
        "env | grep -E '^GIT_CONFIG_(COUNT|KEY|VALUE)|canary|extraHeader'",
      ]);
      assert.ok(status.includes(`## ${branch}`), status);
      assert.match(log, /from-the-agent by Tester \(ApexBuild\)\nfirst by Seed/);
      for (const output of [fetched, filled]) assert.match(output, /^1$/m, "the helper is configured");
      // Guarded, the sandbox doesn't let it reach the host at all, and Codex ends the command there.
      if (fullAccess) assert.match(fetched, /could not read Username for 'http:.*terminal prompts disabled/);
      assert.match(fetched, fullAccess ? /rc=[1-9]/ : /rc=[1-9]|Network access .* was blocked/);
      assert.match(filled, /could not read Username for 'https:\/\/git\.example': terminal prompts disabled/);
      assert.match(filled, /rc=[1-9]/);
      assert.match(asked, /sign-in\.sh/);
      assert.doesNotMatch(asked, /asked/, "the helper was asked");
      assert.match(env, /^GIT_CONFIG_COUNT=1$/m);
      assert.match(env, /^GIT_CONFIG_KEY_0=credential\.helper$/m);
      assert.match(env, /^GIT_CONFIG_VALUE_0=$/m);
      assert.doesNotMatch(env, /canary|extraHeader/);
      // What the agent committed was pushed when the run ended.
      assert.equal(execFileSync("git", ["show", `${branch}:new.txt`], { cwd: origin, encoding: "utf8" }), "new\n");
    });
  }
}

for (const runtime of Object.keys(RUNTIMES) as (keyof typeof RUNTIMES)[]) {
  const name = `${RUNTIMES[runtime].name}, guarded: other programs' temporary files are hidden, its own temp folder works`;
  test(name, { skip: guardedProblem || (process.platform !== "linux" && "Linux only"), timeout: 180_000 }, async () => {
    const foreign = await mkdtemp("/tmp/apex-foreign-");
    try {
      await writeFile(path.join(foreign, "file"), "foreign-secret");
      // A script, where only the sandbox can stop it.
      const look = [
        "ls -A /tmp",
        `cat ${foreign}/file`,
        'echo "rc=$?"',
        "file=$(mktemp) && echo own-file > $file && cat $file",
        "node -p 'fs.mkdtempSync(os.tmpdir() + \"/x-\")'",
      ];
      const [, seen] = await run(runtime, false, `apex/${runtime}-temp`, [
        `cat > look.sh <<'END'\n${look.join("\n")}\nEND`,
        "bash look.sh",
      ]);
      assert.match(seen, /rc=[1-9]/);
      assert.ok(!seen.includes("foreign-secret") && !seen.split("\n").includes(path.basename(foreign)), seen);
      assert.match(seen, /own-file\n\/.*\/x-/);
    } finally {
      await rm(foreign, { recursive: true, force: true });
    }
  });
}
