// Tests a built image on a Linux machine with Docker, with the options of
// compose.yaml:
//
//   npm run image && node scripts/test-image.mjs apexbuild:dev
//
// A second argument picks tests by a part of their name. APEX_TEST_ENGINE=podman
// uses Podman, for which only the updates' test is made.
// It deletes everything it made, also after a failure.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const [, , image, only = ""] = process.argv;
const engine = process.env.APEX_TEST_ENGINE ?? "docker";
if (!image) throw new Error("Usage: node scripts/test-image.mjs <image>");

const name = `apex-image-test-${process.pid}`;
const SOCKET_GROUP = 54321;
const HARDENED = ["--cap-drop", "ALL", "--cap-add", "SETUID", "--cap-add", "SETGID", "--security-opt", "no-new-privileges", "--security-opt", "label=disable"];
const directory = mkdtempSync(path.join(tmpdir(), "apex-image-"));
const containers = [];
const images = [];
const networks = [];
let install = "";

function docker(args, { fails = false, timeout = 120_000 } = {}) {
  const { status, stdout, stderr, error } = spawnSync(engine, args, { encoding: "utf8", timeout, maxBuffer: 1 << 28 });
  if (error) throw error;
  if (!fails) assert.equal(status, 0, `docker ${args.join(" ")}\n${stdout}${stderr}`);
  return { status, text: `${stdout}${stderr}`, stdout };
}

function start(what, options, command = [], from = image) {
  const container = `${name}-${what}`;
  containers.push(container);
  docker(["run", "--detach", "--name", container, ...options, from, ...command]);
  return container;
}

/** The image under another name, as another build and with other variables. */
function published(build, variables = {}) {
  const tag = `ghcr.io/daethalus/apexbuild:${build}`;
  const container = `${name}-${build}`;
  containers.push(container);
  images.push(tag);
  docker(["create", "--name", container, image]);
  const env = { APEX_BUILD: build, APEX_BUILT_AT: "2026-01-01T00:00:00Z", ...variables };
  docker(["commit", ...Object.entries(env).flatMap(([key, value]) => ["--change", `ENV ${key}=${value}`]), container, tag]);
  docker(["rm", container]);
  return tag;
}

const logs = (container) => docker(["logs", container], { fails: true }).text;

async function until(what, check, seconds, container) {
  const end = Date.now() + seconds * 1000;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`Waited ${seconds} s in vain: ${what}\n${logs(container)}`);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

const healthy = (container) =>
  until(`${container} is healthy`, () => docker(["inspect", "--format", "{{.State.Health.Status}}", container]).stdout.trim() === "healthy", 90, container);

/** Process 1 as the kernel sees it: its user, and that it has no capability. */
function runsAsNode(container) {
  const status = docker(["exec", container, "cat", "/proc/1/status"]).stdout;
  assert.match(status, /^Uid:\t1000\t1000\t1000\t1000$/m);
  assert.match(status, /^CapPrm:\t0+$/m);
  assert.match(status, /^CapEff:\t0+$/m);
  return /^Groups:\t(.*)$/m.exec(status)[1].trim().split(" ");
}

const tests = {
  async "a server with a socket of an unusual group"() {
    // Docker's own socket under another name, whose group no image knows.
    const socket = `${name}-socket`;
    containers.push(socket);
    docker([
      "run", "--detach", "--name", socket, "--no-healthcheck", "--user", "0:0", "--security-opt", "label=disable",
      "--volume", "/var/run/docker.sock:/real.sock", "--volume", `${directory}:/shared`, "--entrypoint", "socat", image,
      // An hour: the default ends a connection half a second after one side is done.
      "-t", "3600", `UNIX-LISTEN:/shared/docker.sock,fork,mode=660,group=${SOCKET_GROUP}`, "UNIX-CONNECT:/real.sock",
    ]);
    await until("the socket", () => docker(["exec", socket, "test", "-S", "/shared/docker.sock"], { fails: true }).status === 0, 20, socket);

    const server = start("server", [...HARDENED, "--volume", `${name}:/data`, "--volume", `${path.join(directory, "docker.sock")}:/var/run/docker.sock`]);
    await healthy(server);
    assert.ok(runsAsNode(server).includes(String(SOCKET_GROUP)), "the socket's group");
    docker(["exec", server, "sh", "/app/as-node.sh", "docker", "version"]);
    docker(["exec", server, "sh", "/app/as-node.sh", "docker", "buildx", "version"]);
    install = docker(["exec", server, "sh", "/app/install-id.sh"]).stdout.trim();
    assert.match(install, /^[0-9a-f]{32}$/);

    const backup = path.join(directory, "backup.tar");
    const { status } = spawnSync("sh", ["-c", `docker exec ${server} sh /app/backup.sh > ${backup} && tar -tf ${backup} | grep -x apex.db`]);
    assert.equal(status, 0, "the backup holds the database");

    // The whole way: it finds its own image, fills the runner's volume, starts
    // containers and reaches itself from one.
    await until("agents can run in containers", () => /Runs reach the server through a helper in this container's network/.test(logs(server)), 240, server);

    const before = Date.now();
    docker(["stop", "-t", "60", server]);
    assert.ok(Date.now() - before < 45_000, "it stops by itself");
    assert.equal(docker(["inspect", "--format", "{{.State.ExitCode}}", server]).stdout.trim(), "0");
    assert.equal(docker(["ps", "--all", "--quiet", "--filter", `label=build.apex.install=${install}`]).stdout.trim(), "", "no container is left");
  },

  async "a server without a socket, as a given user, with no capability"() {
    const server = start("plain", ["--user", "1000:1000", "--cap-drop", "ALL", "--security-opt", "no-new-privileges"]);
    await healthy(server);
    runsAsNode(server);
  },

  async "a worker"() {
    const server = start("for-worker", HARDENED);
    await healthy(server);
    const worker = start(
      "worker",
      [...HARDENED, "--network", `container:${server}`, "--env", "APEX_SERVER_URL=http://127.0.0.1:3000", "--env", "APEX_WORKER_TOKEN=apexw_wrong"],
      ["worker"]
    );
    // It has no account to add a worker with, so being refused is how far it gets.
    await until("the server refuses its token", () => /refused APEX_WORKER_TOKEN/.test(logs(worker)), 30, worker);
  },

  async "a worker becomes the build of its server, and stays what it is when that fails"() {
    const [old, next, broken] = ["sha-00000000000a", "sha-00000000000b", "sha-00000000000c"];
    published(old);
    published(next);
    published(broken, { APEX_RUNNER_ENTRY: "/nowhere.js" });
    networks.push(name);
    docker(["network", "create", name]);
    const server = start("updates", [...HARDENED, "--network", name, "--publish", "127.0.0.1::3000"], [], images.find((tag) => tag.endsWith(next)));
    const { port } = new URL(`http://${docker(["port", server, "3000/tcp"]).stdout.trim().split("\n")[0]}`);
    let cookie = "";
    const api = async (path, body) => {
      const response = await fetch(`http://127.0.0.1:${port}/api${path}`, {
        method: body ? "POST" : "GET",
        headers: { "Content-Type": "application/json", Cookie: cookie },
        ...(body && { body: JSON.stringify(body) }),
      });
      const text = await response.text();
      assert.ok(response.ok, `${path}: ${response.status} ${text}`);
      if (path === "/auth/register") cookie = response.headers.getSetCookie()[0].split(";")[0];
      return JSON.parse(text);
    };
    await until("the server answers", () => api("/health").then(() => true, () => false), 90, server);
    await api("/auth/register", { email: "admin@example.com", password: "image-test-123", name: "Admin" });
    const { token } = await api("/workers", { name: "follower" });
    const socket = engine === "podman" ? "/run/podman/podman.sock" : "/var/run/docker.sock";
    const worker = start(
      "follower",
      [
        "--restart", "unless-stopped", "--stop-timeout", "60", "--security-opt", "label=disable", "--network", name, "--label", "mine=yes",
        "--add-host", "somewhere.example.com:203.0.113.7", "--volume", `${socket}:/var/run/docker.sock`,
        "--env", `APEX_SERVER_URL=http://${server}:3000`, "--env", `APEX_WORKER_TOKEN=${token}`,
      ],
      ["worker"],
      images.find((tag) => tag.endsWith(old))
    );
    containers.push(`${worker}-updater`, `${worker}-next`, `${worker}-before`);
    const known = async () => (await api("/updates")).workers[0];
    const inspect = (container) => JSON.parse(docker(["container", "inspect", container]).stdout)[0];
    await until("the worker can be updated", async () => (await known())?.version?.updatable, 240, worker);
    if (!install) install = docker(["exec", server, "sh", "/app/install-id.sh"]).stdout.trim();
    const before = inspect(worker);

    // Straight to the helper's command, with a build whose worker can't start.
    const updater = start("broken", ["--security-opt", "label=disable", "--network", "none", "--volume", `${socket}:/var/run/docker.sock`], ["replace-worker", before.Id, broken], images.find((tag) => tag.endsWith(broken)));
    await until("the broken build is given up", () => !inspect(updater).State.Running, 120, updater);
    assert.match(logs(updater), /The new container stopped.*No runner found/s);
    assert.match(logs(updater), /is the old container again/);
    assert.equal(inspect(worker).Id, before.Id);
    await until("the old worker is back", async () => inspect(worker).State.Running && (await known()).online && (await known()).version?.updatable, 120, worker);

    await api("/updates/start", { what: "workers" });
    await until("the worker is the server's build", async () => (await known()).version?.build === next, 240, `${worker}-updater`);
    await until("the helper is done", () => !inspect(`${worker}-updater`).State.Running, 60, `${worker}-updater`);
    assert.match(logs(`${worker}-updater`), /Done\./);
    const after = inspect(worker);
    assert.notEqual(after.Id, before.Id);
    for (const what of [
      (container) => container.HostConfig.RestartPolicy.Name,
      (container) => container.Config.StopTimeout,
      (container) => container.HostConfig.ExtraHosts,
      (container) => container.HostConfig.SecurityOpt,
      (container) => container.HostConfig.LogConfig.Type,
      (container) => container.Config.Labels.mine,
      (container) => container.Mounts.map(({ Source, Destination, RW }) => [Source, Destination, RW]),
      (container) => Object.keys(container.NetworkSettings.Networks),
      (container) => container.Config.Cmd,
      (container) => container.Config.Env.filter((entry) => /^APEX_(SERVER|WORKER)/.test(entry)).sort(),
    ]) {
      assert.deepEqual(what(after), what(before), String(what));
    }
    assert.ok(after.Config.Env.includes(`APEX_BUILD=${next}`), "the environment is the new image's");
    assert.equal((await known()).update, null);
    for (const gone of [`${worker}-next`, `${worker}-before`]) assert.notEqual(docker(["container", "inspect", gone], { fails: true }).status, 0, gone);
    assert.notEqual(docker(["image", "inspect", `ghcr.io/daethalus/apexbuild:${old}`], { fails: true }).status, 0, "the old image is deleted");
    docker(["stop", "-t", "60", worker]);
  },

  "BoxLite's addon and its helper's files"() {
    const load = 'const { JsBoxlite } = await import("@boxlite-ai/boxlite"); if (typeof JsBoxlite !== "function") throw new Error("no JsBoxlite")';
    docker(["run", "--rm", "--no-healthcheck", "--workdir", "/app/boxlite", "--entrypoint", "node", image, "--input-type=module", "--eval", load]);
    docker(["run", "--rm", "--no-healthcheck", "--entrypoint", "sh", image, "-ec", "test -f /app/boxlite/daemon.js; test -f /app/boxlite/client.js; /app/boxlite/guest/init --version"]);
  },

  "what agents were promised"() {
    const tools = "git --version; node --version; npm --version; python3 --version; pip3 --version; python3 -m venv /tmp/v; gcc --version; g++ --version; make --version; curl --version; jq --version";
    docker(["run", "--rm", "--no-healthcheck", "--user", "0:0", "--entrypoint", "sh", image, "-ec", tools]);
  },
};

let failed = false;
try {
  for (const [what, test] of Object.entries(tests)) {
    if (!what.includes(only)) continue;
    await test();
    console.log(`✓ ${what}`);
  }
} catch (error) {
  failed = true;
  console.error(error);
} finally {
  for (const container of containers.reverse()) {
    if (failed) console.error(`--- ${container}\n${logs(container)}`);
    docker(["rm", "--force", "--volumes", container], { fails: true });
  }
  if (install) {
    const mine = ["--filter", `label=build.apex.install=${install}`];
    for (const id of docker(["ps", "--all", "--quiet", ...mine], { fails: true }).stdout.split("\n").filter(Boolean)) docker(["rm", "--force", id], { fails: true });
    for (const id of docker(["volume", "ls", "--quiet", ...mine], { fails: true }).stdout.split("\n").filter(Boolean)) docker(["volume", "rm", id], { fails: true });
  }
  // Podman kept a worker whose network a container of its own was in.
  for (const container of containers) docker(["rm", "--force", "--volumes", container], { fails: true });
  docker(["volume", "rm", name], { fails: true });
  for (const network of networks) docker(["network", "rm", network], { fails: true });
  for (const tag of images) docker(["image", "rm", tag], { fails: true });
  rmSync(directory, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
