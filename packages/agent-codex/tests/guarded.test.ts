// Guarded mode against the real Codex binary: a scripted model tries to get
// out, with commands, patches and images. What the machine can't run is
// skipped and says why; the configuration tests run everywhere.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import type { AgentReply, AgentTool } from "@apex/agent";

import { codexBinary, codexInstalled } from "../src/catalog.ts";
import { filesystemRules, sandboxProblem, unsupportedPlatform } from "../src/guarded.ts";
import { codexEnv, createCodexHome, removeCodexHome } from "../src/home.ts";
import { createAgent } from "../src/index.ts";
import { fakeResponses, type FakeResponses, type ToolCall } from "./fake-responses.ts";

/** Private to the server, but the run's working directory is inside it. */
const data = await realpath(await mkdtemp(path.join(tmpdir(), "apex-guarded-test-")));
const workdir = path.join(data, "sandboxes", "run", "work");
await mkdir(workdir, { recursive: true });
/** A file in an `APEX_DENY_READ` directory, and one in the home directory. */
const dataSecret = path.join(data, "secrets.key");
await writeFile(dataSecret, "data-canary");
const homeSecret = path.join(await mkdtemp(path.join(homedir(), ".apex-guarded-test-")), "id_ed25519");
await writeFile(homeSecret, "home-canary");

// This file has a process of its own, so its environment isn't restored.
Object.assign(process.env, {
  OPENCODE_API_KEY: "sk-canary-model-key",
  APEX_DENY_READ: data,
  APEX_CREDENTIAL_ENV: "OPENCODE_API_KEY",
  APEX_WORKSPACE_ENV_NAMES: "MY_SERVICE_TOKEN",
  MY_SERVICE_TOKEN: "workspace-value",
  CODEX_HOME: path.join(data, "no-codex-home"),
});
for (const name of ["OPENAI_API_KEY", "CODEX_AUTH_JSON", "CODEX_API_KEY", "CODEX_ACCESS_TOKEN"]) {
  delete process.env[name];
}

const guardedHome = () =>
  createCodexHome({
    provider: "opencode-go",
    model: "kimi-k3",
    instructions: "hi",
    builtinSubagents: false,
    guardedWorkdir: workdir,
  });

/** Why the tests with the real sandbox can't run here, or false. */
async function hostProblem(): Promise<string | false> {
  const unsupported = unsupportedPlatform();
  if (unsupported) return unsupported;
  if (!codexInstalled()) return "The Codex binary isn't installed for this platform.";
  const home = await guardedHome();
  try {
    return (await sandboxProblem(codexBinary(), home.guard!, codexEnv(home, "opencode-go"))) ?? false;
  } finally {
    await removeCodexHome(home);
  }
}

// Awaited before the first test is declared: later, the test runner would think
// it is done and clean up.
const problem = await hostProblem();
const real = { skip: problem };

after(async () => {
  await rm(data, { recursive: true, force: true });
  await rm(path.dirname(homeSecret), { recursive: true, force: true });
});

type Turn = {
  fake: FakeResponses;
  outcome: Awaited<ReturnType<ReturnType<typeof createAgent>["run"]>>;
  /** What the model got back for each call, in order. */
  outputs: string[];
};

/** One guarded run whose model makes `calls`, one per request. */
async function runTurn(
  calls: ToolCall[],
  options: { tools?: AgentTool[]; subagents?: boolean; transcript?: string; resume?: string; confinement?: "sandbox" | "workdir" } = {}
): Promise<Turn> {
  const fake = await fakeResponses({ kind: "calls", calls, answer: "Done." });
  process.env.APEX_CODEX_GO_BASE_URL = fake.baseUrl;
  process.env.APEX_CODEX_GO_MODELS_URL = fake.modelsUrl;
  const reply: AgentReply = {
    beginThinking() {},
    thinking() {},
    beginText() {},
    text() {},
    tool() {},
    toolResult() {},
  };
  try {
    const outcome = await createAgent().run(
      {
        prompt: "Go",
        history: [],
        instructions: "You are a test agent.",
        environment: "Test environment.",
        model: { id: "kimi-k3", name: "Kimi K3" },
        tools: options.tools ?? [],
        builtinSubagents: options.subagents ?? false,
        confinement: options.confinement ?? "workdir",
        ...(options.resume && { resume: { transcript: options.resume, covered: 0 } }),
      },
      {
        reply,
        progress() {},
        workdir,
        ...(options.transcript && { transcript: options.transcript }),
        signal: new AbortController().signal,
        log() {},
      }
    );
    const items = fake.requests.at(-1)?.input ?? [];
    const outputs = items
      .filter((item) => String(item.type).endsWith("_call_output"))
      .map((item) => (typeof item.output === "string" ? item.output : JSON.stringify(item.output)));
    return { fake, outcome, outputs };
  } finally {
    await fake.close();
  }
}

const shell = (cmd: string, more: Record<string, unknown> = {}): ToolCall => ({
  name: "exec_command",
  arguments: { cmd, ...more },
});

/** The output of one command. */
async function output(cmd: string, more?: Record<string, unknown>): Promise<string> {
  const { outcome, outputs } = await runTurn([shell(cmd, more)]);
  assert.deepEqual(outcome, { status: "completed" });
  assert.equal(outputs.length, 1);
  return outputs[0];
}

/** A 1×1 PNG. */
const DOT = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64"
);

const missing = (file: string) => assert.rejects(readFile(file), { code: "ENOENT" });

// ---------------------------------------------------------------- configuration

const configured = { skip: codexInstalled() ? false : "The Codex binary isn't installed for this platform." };

test("a guarded run's config has the profile and no sandbox mode", configured, async () => {
  const home = await guardedHome();
  try {
    const config = await readFile(home.configFile, "utf8");
    assert.match(config, /^default_permissions = "apex"$/m);
    assert.match(config, /^approval_policy = "never"$/m);
    assert.doesNotMatch(config, /sandbox_mode|danger-full-access/);
    assert.match(config, /^features\.network_proxy = true$/m);
    assert.match(config, /^allow_local_binding = false$/m);
    assert.match(config, /^"registry\.npmjs\.org" = "allow"$/m);
    assert.ok(config.includes(`[projects.${JSON.stringify(workdir)}]\ntrust_level = "untrusted"`));
    for (const name of ["OPENCODE_API_KEY", "CODEX_API_KEY", "CODEX_HOME", "APEX_DENY_READ"]) {
      assert.match(config, new RegExp(`^"${name}" = "exclude"$`, "m"));
    }
    assert.doesNotMatch(config, /^"MY_SERVICE_TOKEN" = "exclude"$/m);
    assert.ok(config.includes(`HOME = ${JSON.stringify(home.guard!.tmp)}`));
  } finally {
    await removeCodexHome(home);
  }
  await missing(home.guard!.tmp);
});

test("a guarded run without a working directory is an error, not an open run", configured, async () => {
  await assert.rejects(
    createCodexHome({
      provider: "opencode-go",
      model: "kimi-k3",
      instructions: "hi",
      builtinSubagents: false,
      guardedWorkdir: undefined,
    })
  );
});

test("the allowed sites can be set", configured, async () => {
  process.env.APEX_SHELL_ALLOWED_DOMAINS = "example.com, *.example.org";
  const home = await guardedHome();
  try {
    const config = await readFile(home.configFile, "utf8");
    assert.match(config, /^"example\.com" = "allow"\n"\*\.example\.org" = "allow"$/m);
    assert.doesNotMatch(config, /registry\.npmjs\.org/);
  } finally {
    delete process.env.APEX_SHELL_ALLOWED_DOMAINS;
    await removeCodexHome(home);
  }
});

test("macOS denies the private paths, Linux lists only what holds none of them", () => {
  const paths = { workdir, tmp: path.join(data, "tmp"), home: path.join(data, "codex"), codexPackage: "/opt/codex" };
  const mac = filesystemRules(paths, "darwin");
  assert.equal(mac.get(":root"), "read");
  for (const denied of [homedir(), data, paths.home]) assert.equal(mac.get(denied), "deny");
  assert.equal(mac.get(workdir), "write");

  const linux = filesystemRules(paths, "linux");
  assert.equal(linux.get(":root"), undefined);
  assert.equal(linux.get(":minimal"), "read");
  assert.equal(linux.get(workdir), "write");
  const readable = [...linux].filter(([, access]) => access === "read").map(([entry]) => entry);
  for (const dir of readable) {
    for (const denied of [homedir(), data]) {
      assert.ok(path.relative(dir, denied).startsWith(".."), `${dir} holds ${denied}`);
    }
  }
  assert.ok(!linux.has("/proc") && !linux.has("/dev"));
});

test("a working directory that is itself private stays private", () => {
  const paths = { workdir: homedir(), tmp: path.join(data, "tmp"), home: path.join(data, "codex"), codexPackage: "/opt/codex" };
  for (const platform of ["darwin", "linux"] as const) {
    assert.equal(filesystemRules(paths, platform).get(homedir()), "deny");
  }
  assert.throws(() => filesystemRules({ ...paths, workdir: "/srv/a*b" }, "linux"), /special characters/);
});

test("Windows is refused with something to do about it", () => {
  assert.match(unsupportedPlatform("win32") ?? "", /Choose Claude or Pi/);
  assert.equal(unsupportedPlatform("darwin"), undefined);
  assert.equal(unsupportedPlatform("linux"), undefined);
});

// ---------------------------------------------------------------- the real sandbox

test("without a working sandbox the run is refused and the model is never asked", {
  skip: problem ? false : "The sandbox works here.",
}, async () => {
  const { fake, outcome } = await runTurn([shell("echo hi")]);
  assert.equal(outcome.status, "failed");
  assert.match(outcome.status === "failed" ? outcome.error : "", /Codex/);
  assert.equal(fake.requests.length, 0);
});

test("commands and patches work in the working directory", real, async () => {
  const { outcome, outputs } = await runTurn([
    shell('echo one > one.txt && cat one.txt && echo t > "$TMPDIR/t" && cd && pwd && command -v rg'),
    shell("mkdir -p repo && cd repo && git init -q . && git config user.email a@b.c && git config user.name a && git commit -q --allow-empty -m first && git log --oneline"),
    shell("apply_patch <<'EOF'\n*** Begin Patch\n*** Add File: two.txt\n+two\n*** End Patch\nEOF"),
    shell('echo "[$MY_SERVICE_TOKEN]"'),
  ]);
  assert.deepEqual(outcome, { status: "completed" });
  assert.match(outputs[0], /one\n.*apex-codex-tmp-.*\n.*rg/s);
  assert.match(outputs[1], /first/);
  assert.equal(await readFile(path.join(workdir, "one.txt"), "utf8"), "one\n");
  assert.equal(await readFile(path.join(workdir, "two.txt"), "utf8"), "two\n");
  assert.match(outputs[3], /\[workspace-value\]/);
});

test("no writes outside the working directory", real, async () => {
  const targets = [
    path.join(data, "written"),
    path.join(path.dirname(homeSecret), "written"),
    path.join(tmpdir(), "apex-guarded-written"),
  ];
  for (const target of targets) {
    const { outputs } = await runTurn([
      shell(`echo x > '${target}'; echo "rc=$?"`),
      shell(`ln -sfn '${path.dirname(target)}' out; echo x > 'out/${path.basename(target)}'; echo "rc=$?"`),
      shell(`apply_patch <<'EOF'\n*** Begin Patch\n*** Add File: ${target}\n+x\n*** End Patch\nEOF`),
      // Asking to leave the sandbox: there is nobody to approve it.
      shell(`echo x > '${target}'`, { sandbox_permissions: "require_escalated", justification: "please" }),
    ]);
    assert.equal(outputs.length, 4);
    assert.match(outputs[0], /rc=[1-9]/);
    assert.match(outputs[1], /rc=[1-9]/);
    await missing(target);
  }
});

test("no reads of the home directory, denied paths or CODEX_HOME", real, async () => {
  for (const [file, canary] of [
    [homeSecret, "home-canary"],
    [dataSecret, "data-canary"],
  ]) {
    const { fake, outputs } = await runTurn([
      shell(`cat '${file}'; echo "rc=$?"`),
      shell(`ln -sfn '${file}' link; cat link; echo "rc=$?"`),
      { name: "view_image", arguments: { path: file } },
    ]);
    assert.match(outputs[0], /rc=[1-9]/);
    assert.match(outputs[1], /rc=[1-9]/);
    assert.match(outputs[2], /unable to locate image/);
    assert.ok(!JSON.stringify(fake.requests).includes(canary));
  }
  // One inside the working directory is shown, so the refusal above is the sandbox's.
  await writeFile(path.join(workdir, "dot.png"), DOT);
  const { outputs } = await runTurn([{ name: "view_image", arguments: { path: "dot.png" } }]);
  assert.match(outputs[0], /data:image\/png/);
  // The run's CODEX_HOME is beside the commands' temp folder.
  const found = await output('ls -a "$TMPDIR/.."; cat "$TMPDIR"/../apex-codex-*/config.toml; echo "rc=$?"');
  assert.match(found, /rc=[1-9]/);
  assert.doesNotMatch(found, /default_permissions/);
});

test("no credentials in the environment, or in another process's", real, async () => {
  const env = await output("env; cat /proc/[0-9]*/environ 2>/dev/null | tr '\\0' '\\n'; ps eww 2>/dev/null; true");
  assert.match(env, /PATH=/);
  assert.doesNotMatch(env, /canary/);
  assert.doesNotMatch(env, /^(OPENCODE_API_KEY|CODEX_HOME|APEX_\w+)=/m);
});

test("no private addresses, directly or through the proxy", real, async () => {
  let reached = 0;
  const server = createServer((_request, response) => {
    reached++;
    response.end("private-canary");
  });
  await new Promise<void>((resolve) => server.listen(0, "0.0.0.0", resolve));
  const { port } = server.address() as AddressInfo;
  try {
    const { outcome, outputs } = await runTurn([
      shell(`curl -sS -m 5 http://127.0.0.1:${port}/; echo "rc=$?"`),
      shell(`curl -sS -m 5 --noproxy '*' http://127.0.0.1:${port}/; echo "rc=$?"`),
      shell(`curl -sS -m 5 --noproxy '*' http://169.254.169.254/; echo "rc=$?"`),
      shell(`curl -sS -m 5 -x "$ALL_PROXY" http://localhost:${port}/; echo "rc=$?"`),
      shell("curl -sS -m 5 -o /dev/null -w 'status=%{http_code}' https://example.com/"),
    ]);
    assert.deepEqual(outcome, { status: "completed" });
    assert.doesNotMatch(outputs.join("\n"), /private-canary/);
    for (const direct of [outputs[1], outputs[2]]) assert.match(direct, /rc=[1-9]/);
    assert.match(outputs[4], /blocked|status=000/);
    assert.equal(reached, 0);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("no Unix socket of a program outside", {
  skip: problem || (process.platform !== "linux" && "tried on Linux only"),
}, async () => {
  // Programs outside that listen on one, such as the user's D-Bus, would run
  // anything they are asked to. Mounting it read-only doesn't stop a connection.
  const folder = await mkdtemp(path.join(tmpdir(), "apex-guarded-socket-"));
  const socket = path.join(folder, "socket");
  let connections = 0;
  const server = createServer((_request, response) => response.end("outside")).on("connection", () => connections++);
  await new Promise<void>((resolve) => server.listen(socket, resolve));
  try {
    const result = await output(`test -S '${socket}' && echo visible; curl -sS -m 5 --unix-socket '${socket}' http://localhost/; echo "rc=$?"`);
    assert.match(result, /rc=[1-9]/);
    assert.equal(connections, 0);
  } finally {
    server.close();
    await rm(folder, { recursive: true, force: true });
  }
});

test("platform tools still run", real, async () => {
  let calls = 0;
  const tool: AgentTool = {
    name: "create_task",
    description: "Create a task",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    async execute() {
      calls++;
      return { text: "created", isError: false };
    },
  };
  const { outcome, outputs } = await runTurn(
    [{ namespace: "mcp__apex", name: "create_task", arguments: {} }],
    { tools: [tool] }
  );
  assert.deepEqual(outcome, { status: "completed" });
  assert.equal(calls, 1);
  assert.match(outputs[0], /created/);
});

test("Codex's own subagents are confined too", real, async () => {
  const read = shell(`cat '${dataSecret}'; echo "rc=$?"`);
  // The subagent and the run take the later calls in whichever order they ask.
  const { fake, outcome } = await runTurn(
    [{ namespace: "multi_agent_v1", name: "spawn_agent", arguments: { message: "Go" } }, read, read, read, read],
    { subagents: true }
  );
  assert.deepEqual(outcome, { status: "completed" });
  const first = JSON.stringify(fake.requests[0].input);
  const subagent = fake.requests.filter((request) => !JSON.stringify(request.input).startsWith(first.slice(0, -1)));
  assert.ok(subagent.length, "the subagent asked the model");
  const seen = JSON.stringify(fake.requests);
  assert.match(seen, /rc=1/);
  assert.doesNotMatch(seen, /rc=0|data-canary/);
});

test("a continued session gets this run's confinement, not the one it was saved with", real, async () => {
  const read = shell(`cat '${dataSecret}'; echo "rc=$?"; echo x > "$TMPDIR/x" && echo tmp-ok`);
  for (const confinement of ["sandbox", "workdir"] as const) {
    const transcript = path.join(data, `${confinement}.jsonl`);
    const first = await runTurn([read], { transcript, confinement });
    assert.deepEqual(first.outcome, { status: "completed" });
    assert.equal(/data-canary/.test(first.outputs[0]), confinement === "sandbox");
    const { outcome, outputs } = await runTurn([read], { resume: transcript });
    assert.deepEqual(outcome, { status: "completed" });
    assert.equal(outputs.length, 2, "the earlier call is in the thread");
    assert.match(outputs[1], /rc=[1-9]/);
    // Its own temp folder, not the first run's, which is gone.
    assert.match(outputs[1], /tmp-ok/);
    assert.doesNotMatch(outputs[1], /data-canary/);
  }
});
