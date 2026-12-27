// Unit tests for the guarded-mode helpers.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  credentialEnvNames,
  expandHome,
  insideWorkdir,
  isPrivateAddress,
  isPublicUrl,
} from "../src/confine.ts";

async function workdir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "apex-confine-"));
  return dir;
}

test("insideWorkdir accepts paths inside the working directory", async () => {
  const dir = await workdir();
  assert.equal(await insideWorkdir(dir, "."), true);
  assert.equal(await insideWorkdir(dir, "file.txt"), true);
  assert.equal(await insideWorkdir(dir, "src/nested/file.ts"), true);
  assert.equal(await insideWorkdir(dir, path.join(dir, "absolute.txt")), true);
});

test("insideWorkdir accepts a new file in a new subdirectory", async () => {
  const dir = await workdir();
  assert.equal(await insideWorkdir(dir, "new/deeper/file.txt"), true);
  await mkdir(path.join(dir, "new", "deeper"), { recursive: true });
  await writeFile(path.join(dir, "new", "deeper", "file.txt"), "x");
  assert.equal(await insideWorkdir(dir, "new/deeper/file.txt"), true);
});

test("insideWorkdir refuses .. escapes and absolute paths outside", async () => {
  const dir = await workdir();
  assert.equal(await insideWorkdir(dir, "../outside.txt"), false);
  assert.equal(await insideWorkdir(dir, "a/../../outside.txt"), false);
  assert.equal(await insideWorkdir(dir, path.dirname(dir)), false);
  assert.equal(await insideWorkdir(dir, tmpdir()), false);
});

test("insideWorkdir follows links out of the working directory", async () => {
  const dir = await workdir();
  const outside = await workdir();
  await writeFile(path.join(outside, "secret.txt"), "secret");
  try {
    await symlink(outside, path.join(dir, "link"), "dir");
  } catch (err) {
    // Windows needs Developer Mode or elevation to create links.
    if ((err as NodeJS.ErrnoException).code === "EPERM") return;
    throw err;
  }
  assert.equal(await insideWorkdir(dir, "link"), false);
  assert.equal(await insideWorkdir(dir, "link/secret.txt"), false);
});

test("insideWorkdir follows a link whose target doesn't exist yet", async () => {
  const dir = await workdir();
  const outside = path.join(await workdir(), "not-yet");
  try {
    // A junction on Windows needs no privilege; elsewhere the type is ignored.
    await symlink(outside, path.join(dir, "dangling"), "junction");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EPERM") return;
    throw err;
  }
  assert.equal(await insideWorkdir(dir, "dangling"), false);
  assert.equal(await insideWorkdir(dir, "dangling/new.txt"), false);
  // Once the target exists the plain resolution applies, and still refuses it.
  await mkdir(outside);
  assert.equal(await insideWorkdir(dir, "dangling/new.txt"), false);
});

test("insideWorkdir follows a dangling file link", async () => {
  const dir = await workdir();
  const outside = path.join(await workdir(), "planted.txt");
  try {
    await symlink(outside, path.join(dir, "evil.txt"), "file");
  } catch (err) {
    // Windows needs Developer Mode or elevation for file links.
    if ((err as NodeJS.ErrnoException).code === "EPERM") return;
    throw err;
  }
  assert.equal(await insideWorkdir(dir, "evil.txt"), false);
});

test("insideWorkdir refuses a link loop", async () => {
  const dir = await workdir();
  try {
    await symlink(path.join(dir, "b"), path.join(dir, "a"), "junction");
    await symlink(path.join(dir, "a"), path.join(dir, "b"), "junction");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EPERM") return;
    throw err;
  }
  assert.equal(await insideWorkdir(dir, "a/file.txt"), false);
});

test("expandHome expands ~ the way the file tools do", () => {
  assert.equal(expandHome("~"), homedir());
  assert.equal(expandHome("~/.ssh"), path.join(homedir(), ".ssh"));
  assert.equal(expandHome("~\\.ssh"), path.join(homedir(), ".ssh"));
  assert.equal(expandHome("~root/x"), path.join(path.dirname(homedir()), "root/x"));
  assert.equal(expandHome("src/~file"), "src/~file");
});

test("credentialEnvNames lists listed, APEX_, ANTHROPIC_ and secret-looking names", () => {
  const names = credentialEnvNames({
    APEX_CREDENTIAL_ENV: "OPENAI_API_KEY, CUSTOM_THING",
    APEX_AGENT_WORKDIR: "/w",
    ANTHROPIC_BASE_URL: "https://example.com",
    GH_TOKEN: "x",
    AWS_SECRET_ACCESS_KEY: "x",
    DB_PASSWORD: "x",
    PATH: "/bin",
    LANG: "C",
  });
  for (const name of [
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "OPENAI_API_KEY",
    "CUSTOM_THING",
    "APEX_CREDENTIAL_ENV",
    "APEX_AGENT_WORKDIR",
    "ANTHROPIC_BASE_URL",
    "GH_TOKEN",
    "AWS_SECRET_ACCESS_KEY",
    "DB_PASSWORD",
  ]) {
    assert.ok(names.includes(name), name);
  }
  assert.ok(!names.includes("PATH"));
  assert.ok(!names.includes("LANG"));
});

test("workspace environment variables are left visible to the guarded shell", () => {
  const names = credentialEnvNames({
    APEX_CREDENTIAL_ENV: "WORKER_API_KEY",
    WORKER_API_KEY: "runner",
    ELEVENLABS_API_KEY: "workspace",
    OTHER_TOKEN: "workspace",
    APEX_WORKSPACE_ENV_NAMES: "ELEVENLABS_API_KEY, OTHER_TOKEN",
    PATH: "/bin",
  });
  assert.ok(!names.includes("ELEVENLABS_API_KEY"));
  assert.ok(!names.includes("OTHER_TOKEN"));
  assert.ok(names.includes("WORKER_API_KEY"), "the worker's own credentials stay hidden");
  assert.ok(names.includes("ANTHROPIC_API_KEY"));
});

test("git's settings from the environment are hidden or shown as a whole", () => {
  const runner = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "credential.helper", GIT_CONFIG_VALUE_0: "" };
  const password = { GIT_CONFIG_KEY_1: "http.https://git.example/.extraHeader", GIT_CONFIG_VALUE_1: "Authorization: x" };
  const hidden = (env: Record<string, string>) =>
    credentialEnvNames(env).filter((name) => name.startsWith("GIT_")).sort();
  // The runner's own arrives whole.
  assert.deepEqual(hidden(runner), []);
  assert.deepEqual(hidden({ ...runner, GIT_TERMINAL_PROMPT: "0" }), []);
  // Values of somebody else's that it doesn't count are hidden all the same.
  assert.deepEqual(hidden({ ...runner, ...password }), ["GIT_CONFIG_KEY_1", "GIT_CONFIG_VALUE_1"]);
  // Counted: nothing may refer to a setting that isn't there.
  assert.deepEqual(hidden({ ...runner, ...password, GIT_CONFIG_COUNT: "2" }), [
    "GIT_CONFIG_COUNT",
    "GIT_CONFIG_KEY_0",
    "GIT_CONFIG_KEY_1",
    "GIT_CONFIG_VALUE_0",
    "GIT_CONFIG_VALUE_1",
  ]);
  const helper = { ...runner, GIT_CONFIG_VALUE_0: "!echo password=x" };
  assert.deepEqual(hidden(helper), Object.keys(helper).sort());
  assert.deepEqual(hidden({ GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "credential.helper" }), [
    "GIT_CONFIG_COUNT",
    "GIT_CONFIG_KEY_0",
  ]);
  assert.deepEqual(hidden({ GIT_CONFIG_COUNT: "x" }), ["GIT_CONFIG_COUNT"]);
  assert.deepEqual(hidden({ GIT_CONFIG_PARAMETERS: "'http.extraheader=x'" }), ["GIT_CONFIG_PARAMETERS"]);
  // The workspace's own variables are meant for commands, but only whole.
  const names = Object.keys(password);
  assert.deepEqual(
    hidden({ ...runner, ...password, GIT_CONFIG_COUNT: "2", APEX_WORKSPACE_ENV_NAMES: names.join(",") }),
    []
  );
  assert.ok(
    hidden({ ...runner, ...password, GIT_CONFIG_COUNT: "2", APEX_WORKSPACE_ENV_NAMES: names[0] }).includes("GIT_CONFIG_COUNT")
  );
});

test(
  "insideWorkdir understands Windows drive, UNC and \\\\?\\ forms",
  { skip: process.platform !== "win32" },
  async () => {
    assert.equal(await insideWorkdir("C:\\work", "c:\\work\\FILE.txt"), true);
    assert.equal(await insideWorkdir("C:\\work", "C:\\Work\\sub\\file.txt"), true);
    assert.equal(await insideWorkdir("C:\\work", "\\\\?\\C:\\work\\file.txt"), true);
    assert.equal(await insideWorkdir("C:\\work", "D:\\work\\file.txt"), false);
    assert.equal(await insideWorkdir("\\\\server\\share\\w", "\\\\server\\share\\w\\file"), true);
    assert.equal(
      await insideWorkdir("\\\\server\\share\\w", "\\\\?\\UNC\\server\\share\\w\\file"),
      true
    );
  }
);

test("isPublicUrl refuses loopback, private, link-local and file URLs", async () => {
  for (const url of [
    "file:///etc/passwd",
    "http://localhost/",
    "http://foo.localhost/",
    "http://127.0.0.1/",
    "http://127.0.0.2/",
    "http://[::1]/",
    "http://10.1.2.3/",
    "http://192.168.1.1/",
    "http://172.20.0.1/",
    "http://169.254.169.254/latest/meta-data/",
    "http://100.64.0.1/",
    "http://0.0.0.0/",
    "http://[fd00::1]/",
    "http://[fe80::1]/",
    "http://[::ffff:127.0.0.1]/",
    "http://[::ffff:7f00:1]/",
    "ftp://example.com/",
    "not a url",
  ]) {
    assert.equal(await isPublicUrl(url), false, url);
  }
});

test("isPublicUrl accepts public addresses", async () => {
  for (const url of [
    "https://93.184.216.34/",
    "http://8.8.8.8/",
    "https://[2606:4700:4700::1111]/",
  ]) {
    assert.equal(await isPublicUrl(url), true, url);
  }
});

test("isPrivateAddress classifies the usual ranges", () => {
  for (const address of [
    "127.0.0.1",
    "127.1.2.3",
    "10.0.0.1",
    "192.168.0.1",
    "172.16.0.1",
    "172.31.255.255",
    "169.254.169.254",
    "100.64.0.1",
    "0.0.0.0",
    "224.0.0.1",
    "255.255.255.255",
    "::",
    "::1",
    "fc00::1",
    "fd12:3456::1",
    "fe80::1",
    "ff02::1",
    "::ffff:192.168.1.1",
  ]) {
    assert.equal(isPrivateAddress(address), true, address);
  }
  for (const address of ["8.8.8.8", "93.184.216.34", "172.32.0.1", "2606:4700:4700::1111"]) {
    assert.equal(isPrivateAddress(address), false, address);
  }
});
