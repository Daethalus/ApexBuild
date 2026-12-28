import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

import { enginePaths, fallbackPath, mergePaths, parseShellEnv, readShellEnv, serverEnv, testEnv, userEnv } from "../../src/main/env.ts";
import { redact, RotatingLog } from "../../src/main/log.ts";
import { decideNavigation } from "../../src/main/navigation.ts";
import { agentEnv, bundledPaths } from "../../src/main/paths.ts";
import { choosePort, DEFAULT_PORT, isPortFree } from "../../src/main/port.ts";
import { addRecent, defaultSettings, loadSettings, parseSettings, saveSettings } from "../../src/main/settings.ts";
import { isReadable, normalizeServerUrl, probeServer } from "../../src/main/urls.ts";

const dir = mkdtempSync(path.join(tmpdir(), "apex-desktop-unit-"));
after(() => rmSync(dir, { recursive: true, force: true }));

describe("port", () => {
  const free = (busy: number[]) => async (port: number) => !busy.includes(port);
  it("keeps the remembered port", async () => assert.equal(await choosePort(50123, free([])), 50123));
  it("starts at 47800", async () => assert.equal(await choosePort(null, free([])), DEFAULT_PORT));
  it("takes the next free one", async () => {
    assert.equal(await choosePort(null, free([47800, 47801])), 47802);
    assert.equal(await choosePort(47802, free([47802])), 47800);
  });
  it("waits for the remembered port, but not forever", async () => {
    let asked = 0;
    assert.equal(await choosePort(50123, async (port) => port !== 50123 || ++asked === 3, 10_000), 50123);
    assert.equal(asked, 3);
    const start = Date.now();
    assert.equal(await choosePort(50123, free([50123]), 300), DEFAULT_PORT);
    assert.ok(Date.now() - start >= 300);
  });
  it("fails when none is free", async () => {
    await assert.rejects(choosePort(null, async () => false), /No free port/);
  });
  it("sees a listener, on 127.0.0.1 and on 0.0.0.0", async () => {
    for (const host of ["127.0.0.1", "0.0.0.0"]) {
      const server = createServer();
      await new Promise<void>((resolve) => server.listen(0, host, resolve));
      const { port } = server.address() as { port: number };
      assert.equal(await isPortFree(port), false, host);
      await new Promise((resolve) => server.close(resolve));
      assert.equal(await isPortFree(port), true, host);
    }
  });
});

describe("server URL", () => {
  const origin = (input: string) => {
    const result = normalizeServerUrl(input);
    return result.ok ? result.origin : null;
  };
  it("adds https and keeps the origin only", () => {
    assert.equal(origin("apex.example.com"), "https://apex.example.com");
    assert.equal(origin("  https://Apex.Example.com/x/sessions?a=1 "), "https://apex.example.com");
    assert.equal(origin("apex.example.com:8443"), "https://apex.example.com:8443");
  });
  it("allows http within a private network only", () => {
    assert.equal(origin("localhost:3000"), "http://localhost:3000");
    assert.equal(origin("http://127.0.0.1:3000"), "http://127.0.0.1:3000");
    assert.equal(origin("http://[::1]:3000"), "http://[::1]:3000");
    for (const host of ["192.168.0.9", "10.1.2.3", "172.16.0.1", "172.31.9.9", "100.101.1.2", "169.254.3.4", "[fd12:3456::1]"]) {
      assert.equal(origin(`${host}:47800`), `http://${host}:47800`);
      assert.equal(origin(`http://${host}:47800/x`), `http://${host}:47800`);
    }
    for (const name of ["laptop", "laptop.local", "apex.lan"]) {
      assert.equal(origin(`http://${name}:47800`), `http://${name}:47800`);
      assert.equal(origin(name), `https://${name}`, "a name may have a certificate");
    }
    for (const bad of ["http://example.com", "http://localhost.example.com", "http://127.0.0.1.nip.io", "http://11.0.0.1", "http://172.32.0.1", "http://100.128.0.1", "http://192.169.0.1", "http://[2001:db8::1]", "http://laptop.tail1234.ts.net"]) {
      assert.equal(origin(bad), null, bad);
    }
  });
  it("knows when others could read along", () => {
    for (const plain of ["http://192.168.0.9:47800", "http://laptop:47800"]) assert.equal(isReadable(plain), true, plain);
    for (const fine of ["https://192.168.0.9", "http://localhost:3000", "http://127.0.0.1:3000", "http://100.101.1.2:47800"]) {
      assert.equal(isReadable(fine), false, fine);
    }
  });
  it("refuses other things", () => {
    for (const bad of ["", "ftp://x", "file:///etc/passwd", "javascript://alert(1)", "https://user:pw@example.com", "https://", "a b"]) {
      assert.equal(origin(bad), null, bad);
    }
  });

  const answer = (body: string, init: ResponseInit = {}, url = "") => async () => {
    const response = new Response(body, init);
    if (url) Object.defineProperty(response, "url", { value: url });
    return response;
  };
  const probe = (impl: Parameters<typeof probeServer>[1]) => probeServer("https://a.example", impl);
  it("recognises an ApexBuild server", async () => {
    assert.deepEqual(await probe(answer('{"mode":"server"}')), { ok: true, origin: "https://a.example" });
    assert.deepEqual(await probe(answer('{"mode":"server"}', {}, "https://b.example/api/auth/options")), { ok: true, origin: "https://b.example" });
  });
  it("takes another computer's desktop app that lets devices connect", async () => {
    assert.equal((await probe(answer('{"mode":"local","pairing":true}'))).ok, true);
    const closed = await probe(answer('{"mode":"local"}'));
    assert.match(closed.ok ? "" : closed.error, /doesn't let other devices connect/);
  });
  it("refuses everything else", async () => {
    for (const impl of [
      answer("<html>hello</html>"),
      answer('{"providers":[]}'),
      answer("null"),
      answer("no", { status: 404 }),
      answer('{"mode":"local"}'),
      answer('{"mode":"server"}', {}, "http://b.example/api/auth/options"),
      answer('{"mode":"server"}', {}, "http://192.168.0.9/api/auth/options"),
      answer('{"mode":"local","pairing":"yes"}'),
      answer('{"mode":"server"}', {}, "https://sso.example/login"),
      async () => {
        throw new Error("ECONNREFUSED");
      },
    ]) {
      assert.equal((await probe(impl)).ok, false);
    }
  });
});

describe("navigation", () => {
  const server = "http://127.0.0.1:47800";
  const go = (url: string, extra: Partial<Parameters<typeof decideNavigation>[0]> = {}) =>
    decideNavigation({ url, serverOrigin: server, inFlow: false, ...extra });
  const callback = encodeURIComponent(`${server}/api/connectors/callback`);
  it("stays on the server", () => assert.equal(go(`${server}/sessions/1`), "app"));
  it("sends other sites to the browser", () => {
    for (const url of ["https://example.com/", "http://example.com/", "https://github.com/apex/repo", "http://127.0.0.1:47801/", "https://evil.example/?redirect_uri=https://other.example/cb"]) {
      assert.equal(go(url), "external", url);
    }
  });
  it("blocks what is not http", () => {
    for (const url of ["file:///etc/passwd", "javascript:alert(1)", "data:text/html,x", "myapp://x", "about:blank", "nonsense"]) {
      assert.equal(go(url), "block", url);
      assert.equal(go(url, { inFlow: true }), "block", url);
    }
  });
  it("keeps a sign-in in the window", () => {
    assert.equal(go(`https://auth.example.com/authorize?client_id=1&redirect_uri=${callback}`), "flow");
    for (const url of [
      "https://github.com/settings/apps/new?state=x",
      "https://github.com/organizations/acme/settings/apps/new?state=x",
      "https://github.com/apps/my-app/installations/new",
      "https://github.com/login/oauth/authorize?client_id=1",
    ]) {
      assert.equal(go(url), "flow", url);
    }
    assert.equal(go("https://sso.example.com/session", { inFlow: true }), "flow");
    assert.equal(go("https://auth.example.com/go", { redirectedFrom: `${server}/api/x/connect` }), "flow");
    assert.equal(go("https://auth.example.com/go", { redirectedFrom: `${server}/sessions` }), "external");
  });
  it("never goes to plain http away from this computer", () => {
    assert.equal(go(`http://auth.example.com/?redirect_uri=${callback}`), "external");
    assert.equal(go("http://auth.example.com/", { inFlow: true }), "block");
  });
  it("blocks everything without a server", () => assert.equal(go("https://example.com/", { serverOrigin: null }), "block"));
});

describe("settings", () => {
  it("survives a missing or broken file", () => {
    assert.deepEqual(loadSettings(path.join(dir, "none.json")), defaultSettings());
    writeFileSync(path.join(dir, "bad.json"), "{nope");
    assert.deepEqual(loadSettings(path.join(dir, "bad.json")), defaultSettings());
    assert.deepEqual(parseSettings("null"), defaultSettings());
  });
  it("keeps what is valid", () => {
    const parsed = parseSettings(JSON.stringify({ port: 47801, mode: "remote", remoteUrl: null, window: { width: 10, height: 10 }, recentServers: [1, "https://a"] }));
    assert.equal(parsed.port, 47801);
    assert.equal(parsed.mode, null, "without its address there is no server to go to");
    assert.deepEqual(parsed.window, defaultSettings().window);
    assert.deepEqual(parsed.recentServers, ["https://a"]);
  });
  it("knows whether the user chose where to work", () => {
    assert.equal(parseSettings(JSON.stringify({ port: 47801 })).mode, null);
    assert.equal(parseSettings(JSON.stringify({ mode: "elsewhere" })).mode, null);
    assert.equal(parseSettings(JSON.stringify({ mode: "local" })).mode, "local");
    assert.equal(parseSettings(JSON.stringify({ mode: "remote", remoteUrl: "https://a.example" })).mode, "remote");
  });
  it("round-trips", () => {
    const settings = { ...defaultSettings(), port: 47805, mode: "remote" as const, remoteUrl: "https://a.example", window: { x: -5, y: 10, width: 900, height: 700, maximized: true } };
    const file = path.join(dir, "deep/settings.json");
    saveSettings(file, settings);
    assert.deepEqual(loadSettings(file), settings);
  });
  it("orders recent servers", () => {
    assert.deepEqual(addRecent(["a", "b"], "b"), ["b", "a"]);
    assert.equal(addRecent(["1", "2", "3", "4", "5"], "6").length, 5);
  });
});

describe("log", () => {
  it("rotates and keeps two old files", () => {
    const logs = path.join(dir, "logs");
    const log = new RotatingLog(path.join(logs, "server.log"), 200, 2);
    for (let i = 0; i < 40; i++) log.write(`line ${i} ${"x".repeat(40)}`);
    assert.deepEqual(readdirSync(logs).sort(), ["server.1.log", "server.2.log", "server.log"]);
    assert.match(readFileSync(path.join(logs, "server.log"), "utf8"), /line 39/);
  });
  it("redacts the launch token", () => {
    assert.equal(redact("GET /api/auth/local?token=abc 302"), "GET /api/auth/local?token=[redacted] 302");
    assert.equal(redact("secret is s3cr3t", ["s3cr3t"]), "secret is [redacted]");
  });
});

describe("environment", () => {
  it("reads PATH and the engine's variables between the markers, ignoring the shell's noise", () => {
    assert.deepEqual(
      parseShellEnv("motd PATH=/no\n__APEX_ENV_START__\nA=1\nDOCKER_HOST=unix:///x/docker.sock\nPATH=/a:/b\n__APEX_ENV_END__\n"),
      { DOCKER_HOST: "unix:///x/docker.sock", PATH: "/a:/b" },
    );
    assert.equal(parseShellEnv("nothing"), null);
  });
  it("merges without duplicates", () => assert.equal(mergePaths("/a:/b", "/b:/c", ":"), "/a:/b:/c"));
  it("asks a real shell", { skip: process.platform === "win32" }, async () => {
    const found = await readShellEnv("/bin/bash", 5000, { HOME: dir, PATH: "/usr/bin:/bin" });
    assert.ok(found?.PATH?.split(":").includes("/usr/bin"), JSON.stringify(found));
  });
  it("gives up on a shell that hangs, and falls back", { skip: process.platform === "win32" }, async () => {
    const shell = path.join(dir, "slow-shell");
    writeFileSync(shell, "#!/bin/sh\nsleep 30\n", { mode: 0o755 });
    const started = Date.now();
    const result = await userEnv({ SHELL: shell, PATH: "/usr/bin:/bin" }, "linux", 300);
    assert.ok(Date.now() - started < 3000);
    assert.deepEqual(result, { PATH: mergePaths(mergePaths("/usr/bin:/bin", fallbackPath(), ":"), enginePaths("linux").join(":"), ":") });
  });
  it("takes the engine's variables from the shell, unless the app has its own", { skip: process.platform === "win32" }, async () => {
    const shell = path.join(dir, "engine-shell");
    writeFileSync(shell, '#!/bin/sh\nexport DOCKER_HOST=unix:///shell.sock DOCKER_CONTEXT=shell SECRET=1 PATH=/shell/bin\neval "$2"\n', { mode: 0o755 });
    const { PATH, ...rest } = await userEnv({ SHELL: shell, PATH: "/usr/bin:/bin", DOCKER_CONTEXT: "app", APEX_IMAGE: "mine:1", APEX_MODE: "server" }, "darwin", 5000);
    assert.deepEqual(rest, { DOCKER_HOST: "unix:///shell.sock", DOCKER_CONTEXT: "app", APEX_IMAGE: "mine:1" });
    assert.match(PATH!, /^\/shell\/bin:\/usr\/bin:\/bin:/);
    for (const place of ["/opt/homebrew/bin", "/.docker/bin", "/Applications/Docker.app/Contents/Resources/bin", "/opt/podman/bin"]) assert.ok(PATH!.includes(place), place);
  });
  it("finds Docker Desktop and Podman on Windows without asking a shell", async () => {
    const env = { PATH: "C:\\Windows;C:\\Program Files\\Docker\\Docker\\resources\\bin", ProgramFiles: "C:\\Program Files", DOCKER_HOST: "npipe:////./pipe/x" };
    assert.deepEqual(await userEnv(env, "win32"), {
      PATH: "C:\\Windows;C:\\Program Files\\Docker\\Docker\\resources\\bin;C:\\Program Files\\RedHat\\Podman",
      DOCKER_HOST: "npipe:////./pipe/x",
    });
  });
  it("builds the server's environment", () => {
    const env = serverEnv(
      { HOME: "/h", PATH: "/old", XDG_RUNTIME_DIR: "/run/user/1", SSH_AUTH_SOCK: "/s", APEX_IMAGE: "dropped", APEX_PUBLIC_URL: "https://x", APEX_SECRETS_KEY: "k", NODE_OPTIONS: "--inspect", ELECTRON_ENABLE_LOGGING: "1" },
      { user: { PATH: "/p", DOCKER_HOST: "unix:///x" }, dataDir: "/d", port: 47800, token: "t", webDir: "/w", runnerEntry: "/r" },
    );
    assert.deepEqual(env, {
      HOME: "/h", PATH: "/p", DOCKER_HOST: "unix:///x", XDG_RUNTIME_DIR: "/run/user/1", SSH_AUTH_SOCK: "/s", ELECTRON_RUN_AS_NODE: "1", APEX_MODE: "local", APEX_DATA_DIR: "/d", APEX_PORT: "47800",
      APEX_LAUNCH_TOKEN: "t", APEX_WEB_DIR: "/w", APEX_RUNNER_ENTRY: "/r",
    });
  });
});

describe("bundled paths", () => {
  it("names the agent runtimes' files for the platform", () => {
    const linux = agentEnv("/res/runner", "linux", "x64");
    assert.equal(linux.APEX_CLAUDE_PATH, path.join("/res/runner/node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/claude"));
    assert.equal(linux.APEX_CODEX_PATH, path.join("/res/runner/node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/bin/codex"));
    assert.equal(linux.PI_PACKAGE_DIR, path.join("/res/runner/node_modules/@earendil-works/pi-coding-agent"));
    assert.match(agentEnv("/r", "darwin", "arm64").APEX_CODEX_PATH!, /codex-darwin-arm64.vendor.aarch64-apple-darwin.bin.codex$/);
    assert.match(agentEnv("/r", "win32", "x64").APEX_CODEX_PATH!, /x86_64-pc-windows-msvc.bin.codex\.exe$/);
    assert.match(agentEnv("/r", "win32", "x64").APEX_CLAUDE_PATH!, /claude\.exe$/);
  });
  it("uses resources when packaged and ignores overrides", () => {
    const paths = bundledPaths({ packaged: true, resourcesPath: "/res", appPath: "/res/app.asar", env: { APEX_DESKTOP_SERVER_ENTRY: "/x" } });
    assert.equal(paths.serverEntry, path.join("/res", "server", "index.js"));
    assert.equal(paths.webDir, path.join("/res", "web"));
    assert.equal(paths.runnerEntry, path.join("/res", "runner", "index.js"));
  });
  it("uses the workspace's builds from source", () => {
    const paths = bundledPaths({ packaged: false, resourcesPath: "/res", appPath: "/repo/apps/desktop", env: {} });
    assert.equal(paths.serverEntry, path.resolve("/repo/apps/server/dist/index.js"));
    assert.equal(paths.webDir, path.resolve("/repo/apps/web/dist"));
  });
});

describe("the test environment file", () => {
  it("adds only what the tests are allowed to", () => {
    assert.deepEqual(testEnv('{"APEX_ENABLE_SCRIPTED_RUNTIME":"1","APEX_MODE":"server","PATH":"/x"}'), {
      APEX_ENABLE_SCRIPTED_RUNTIME: "1",
    });
    assert.deepEqual(testEnv("not json"), {});
    assert.deepEqual(testEnv("null"), {});
  });
});
