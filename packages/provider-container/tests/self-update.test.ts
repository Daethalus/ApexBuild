// A worker's container becomes one of another build: which options the new one
// gets, and that there is always a worker afterwards, the new one or the old one.
// `tests/real.test.ts` and `scripts/test-image.mjs` do it with real engines.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";

import { EngineError, type ContainerEngine } from "@apex/provider/engine";

import { type ContainerDetails, type ImageDetails, replacementOf } from "../src/replacement.ts";
import { downloadBuild, replaceContainer, startReplacement, whyNotUpdatable } from "../src/self-update.ts";

const OLD = "sha-000000000001";
const NEW = "sha-000000000002";
const REPOSITORY = "ghcr.io/daethalus/apexbuild";
const ID = "0123456789ab".padEnd(64, "c");

const image = (build: string): ImageDetails => ({
  Id: `sha256:${build.slice(4).padEnd(64, "0")}`,
  RepoTags: [`${REPOSITORY}:${build}`],
  Config: {
    User: "",
    Env: ["PATH=/usr/bin:/bin", "APEX_RUNNER_ENTRY=/app/runner/index.js", `APEX_BUILD=${build}`],
    Cmd: null,
    Entrypoint: ["sh", "/app/as-node.sh", "tini", "--", "node", "/app/server/index.js"],
    Labels: { "org.opencontainers.image.revision": build },
    WorkingDir: "/home/node",
    Healthcheck: { Test: ["CMD", "sh", "/app/healthcheck.sh"] },
  },
});

/** As Docker 29 describes a worker that was started with the command in docs/deploy.md, and two options more. */
const docker = (): ContainerDetails => ({
  Id: ID,
  Name: "/apexbuild-worker",
  Image: image(OLD).Id,
  RestartCount: 0,
  State: { Status: "running", Running: true, ExitCode: 0 },
  Config: {
    Hostname: ID.slice(0, 12),
    Domainname: "",
    User: "",
    Env: ["APEX_SERVER_URL=https://apex.example.com", "APEX_WORKER_TOKEN=apexw_secret", ...image(OLD).Config!.Env!],
    Cmd: ["worker"],
    Entrypoint: image(OLD).Config!.Entrypoint!,
    Labels: { ...image(OLD).Config!.Labels },
    WorkingDir: "/home/node",
    StopTimeout: 60,
    Healthcheck: { Test: ["CMD", "sh", "/app/healthcheck.sh"] },
  },
  HostConfig: {
    NetworkMode: "bridge",
    RestartPolicy: { Name: "unless-stopped", MaximumRetryCount: 0 },
    AutoRemove: false,
    CapAdd: null,
    CapDrop: null,
    SecurityOpt: null,
    ExtraHosts: ["apex.example.com:203.0.113.7"],
    Dns: null,
    DnsOptions: [],
    DnsSearch: [],
    GroupAdd: null,
    UsernsMode: "",
    PidMode: "",
    IpcMode: "private",
    UTSMode: "",
    CgroupnsMode: "private",
    Memory: 0,
    LogConfig: { Type: "json-file", Config: { "max-file": "3", "max-size": "10m" } },
    PortBindings: {},
    Devices: [],
    DeviceRequests: null,
    VolumesFrom: null,
    Links: null,
  },
  Mounts: [{ Type: "bind", Source: "/var/run/docker.sock", Destination: "/var/run/docker.sock", Mode: "", RW: true, Propagation: "rprivate" }],
  NetworkSettings: { Networks: { bridge: { Aliases: null, IPAMConfig: null } } },
});

/** The same as Podman 5 describes it to Docker's client: its defaults look like choices. */
function podman(): ContainerDetails {
  const container = docker();
  const { Config, HostConfig } = container;
  Object.assign(Config, { Env: ["container=podman", "HOME=/root", `HOSTNAME=${Config.Hostname}`, ...Config.Env!], Healthcheck: undefined });
  Object.assign(HostConfig, {
    RestartPolicy: { Name: "always", MaximumRetryCount: 0 },
    CapAdd: [],
    CapDrop: [],
    Dns: [],
    GroupAdd: [],
    SecurityOpt: ["label=disable"],
    PidMode: "private",
    IpcMode: "shareable",
    UTSMode: "private",
    LogConfig: { Type: "journald", Config: null },
  });
  container.Mounts![0]!.Source = "/run/podman/podman.sock";
  container.NetworkSettings = { Networks: { podman: { Aliases: [Config.Hostname!], IPAMConfig: null } } };
  return container;
}

const GIVEN = "APEX_SERVER_URL=https://apex.example.com\nAPEX_WORKER_TOKEN=apexw_secret\n";

test("a worker started as the guide says gets the same options again, from both engines", () => {
  assert.deepEqual(replacementOf(docker(), image(OLD)), {
    options: [
      "--restart", "unless-stopped", "--stop-timeout", "60",
      "--log-driver", "json-file", "--log-opt", "max-file=3", "--log-opt", "max-size=10m",
      "--add-host", "apex.example.com:203.0.113.7",
      "--volume", "/var/run/docker.sock:/var/run/docker.sock",
    ],
    envFile: GIVEN,
    command: ["worker"],
    networks: [],
  });
  assert.deepEqual(replacementOf(podman(), image(OLD)), {
    options: [
      "--restart", "always", "--stop-timeout", "60",
      "--security-opt", "label=disable",
      "--log-driver", "journald",
      "--add-host", "apex.example.com:203.0.113.7",
      "--volume", "/run/podman/podman.sock:/var/run/docker.sock",
    ],
    envFile: GIVEN,
    command: ["worker"],
    networks: [],
  });
});

test("what else somebody may have chosen is carried over", () => {
  const container = docker();
  Object.assign(container.Config, {
    Hostname: "box", User: "1000:999", WorkingDir: "/work", Healthcheck: { Test: ["NONE"] },
    Labels: { ...container.Config.Labels, "com.docker.compose.project": "apex", note: "a=b" },
  });
  Object.assign(container.HostConfig, {
    NetworkMode: "apex_net", RestartPolicy: { Name: "on-failure", MaximumRetryCount: 5 }, Init: true, ReadonlyRootfs: true,
    CapDrop: ["ALL"], CapAdd: ["SETUID"], SecurityOpt: ["no-new-privileges:true"], GroupAdd: ["999"], UsernsMode: "host",
    Memory: 536870912, MemorySwap: -1, NanoCpus: 1500000000, Dns: ["192.0.2.1"], Tmpfs: { "/tmp": "size=64m", "/scratch": "" },
    PortBindings: { "3000/tcp": [{ HostIp: "127.0.0.1", HostPort: "8080" }, { HostIp: "::1", HostPort: "8080" }] },
    Devices: [{ PathOnHost: "/dev/kvm", PathInContainer: "/dev/kvm", CgroupPermissions: "rwm" }],
    LogConfig: null,
  });
  container.Mounts!.push(
    { Type: "volume", Name: "logins", Source: "/var/lib/docker/volumes/logins/_data", Destination: "/home/node/.docker", Mode: "z", RW: true },
    { Type: "bind", Source: "/etc/ca", Destination: "/ca", Mode: "", RW: false, Propagation: "rslave" }
  );
  container.NetworkSettings = { Networks: { apex_net: { Aliases: ["worker", ID.slice(0, 12)] }, second: {} } };
  const { options, networks } = replacementOf(container, image(OLD));
  assert.deepEqual(networks, ["second"]);
  const text = ` ${options.join(" ")} `;
  for (const part of [
    "--restart on-failure:5", "--no-healthcheck", "--init", "--hostname box", "--group-add 999", "--userns host", "--user 1000:999", "--workdir /work",
    "--label com.docker.compose.project=apex", "--label note=a=b", "--read-only", "--cap-add SETUID", "--cap-drop ALL",
    "--security-opt no-new-privileges:true", "--device /dev/kvm:/dev/kvm:rwm", "--memory 536870912b", "--memory-swap -1", "--cpus 1.5",
    "--network apex_net", "--network-alias worker", "--dns 192.0.2.1", "--publish 127.0.0.1:8080:3000/tcp", "--publish [::1]:8080:3000/tcp",
    "--volume logins:/home/node/.docker:z", "--volume /etc/ca:/ca:ro,rslave", "--tmpfs /tmp:size=64m", "--tmpfs /scratch",
  ]) {
    assert.ok(text.includes(` ${part} `), `${part} in ${text}`);
  }
  assert.ok(!text.includes("image.revision"), "the old image's own labels stay with it");
  assert.ok(!text.includes(ID.slice(0, 12)), "nor does the new one get the old one's id for a name");
});

test("a network somebody made is found, also as Podman describes it", () => {
  const networks = (change: (container: ContainerDetails) => void) => {
    const container = podman();
    change(container);
    const { options, networks } = replacementOf(container, image(OLD));
    return [options.includes("--network") ? options[options.indexOf("--network") + 1] : null, networks];
  };
  assert.deepEqual(networks((c) => (c.NetworkSettings = { Networks: { mine: {}, other: {} } })), ["mine", ["other"]]);
  assert.deepEqual(networks((c) => (c.NetworkSettings = { Networks: { podman: {}, mine: {} } })), [null, ["mine"]]);
  assert.deepEqual(networks((c) => (c.HostConfig.NetworkMode = "host")), ["host", []]);
  assert.deepEqual(networks((c) => Object.assign(c.HostConfig, { NetworkMode: "slirp4netns" }) && (c.NetworkSettings = {})), [null, []]);
});

test("what can't be carried over is refused by name", () => {
  for (const [change, what] of [
    [(c: ContainerDetails) => (c.HostConfig.AutoRemove = true), /--rm/],
    [(c: ContainerDetails) => (c.HostConfig.DeviceRequests = [{}]), /--gpus/],
    [(c: ContainerDetails) => (c.Config.Healthcheck = { Test: ["CMD", "true"] }), /a health check of its own/],
    [(c: ContainerDetails) => c.Config.Env!.push("CA=one\ntwo"), /several lines/],
    [(c: ContainerDetails) => (c.NetworkSettings = { Networks: { n: { IPAMConfig: { IPv4Address: "10.0.0.9" } } } }), /a fixed IP address/],
  ] as const) {
    const container = docker();
    change(container);
    assert.throws(() => replacementOf(container, image(OLD)), what);
  }
});

type Fake = { details: ContainerDetails; logs: string; options: string[]; env: string };

/** A machine with the worker's container, which does what the commands of an update do to containers. */
class Machine implements ContainerEngine {
  readonly name = "docker";
  readonly version = "0-fake";
  readonly rootless = false;
  readonly calls: string[][] = [];
  readonly images = new Map([OLD, NEW].map((build) => [`${REPOSITORY}:${build}`, image(build)]));
  readonly containers = new Map<string, Fake>([[ID, { details: docker(), logs: "", options: [], env: "" }]]);
  /** What the new worker does when it is started. */
  onStart = (fresh: Fake) => {
    fresh.logs = "[worker] Taking runs from https://apex.example.com.\n[worker] Connected.\n";
  };
  /** Commands that fail, by their first word. */
  readonly broken = new Set<string>();

  start(): never {
    throw new Error("Not used.");
  }

  get names(): Record<string, string> {
    return Object.fromEntries([...this.containers.values()].map(({ details }) => [details.Name.slice(1), details.State!.Status!]));
  }

  find(name: string): Fake {
    const found = [...this.containers.values()].find(({ details }) => details.Id === name || details.Id.slice(0, 12) === name || details.Name === `/${name}`);
    if (!found) throw new EngineError(`No such container: ${name}`, 1, `Error: No such container: ${name}`);
    return found;
  }

  async run(args: readonly string[]): Promise<{ stdout: string; stderr: string }> {
    this.calls.push([...args]);
    const [first, second] = args as [string, string];
    const last = args.at(-1)!;
    if (this.broken.has(first)) throw new EngineError(`${first} is broken`, 1, "");
    const state = (fake: Fake, Status: string) => (fake.details.State = { Status, Running: Status === "running", ExitCode: 0 });
    let stdout = "";
    if (first === "container") stdout = JSON.stringify([this.find(last).details]);
    else if (first === "image" && second === "inspect") {
      const found = this.images.get(last) ?? [...this.images.values()].find(({ Id }) => Id === last);
      if (!found) throw new EngineError("No such image", 1, `Error: No such image: ${last}`);
      stdout = JSON.stringify([found]);
    } else if (first === "image") this.images.delete(last);
    else if (first === "create" || first === "run") {
      const at = args.findIndex((arg) => arg.startsWith(REPOSITORY));
      const Id = String(this.containers.size).repeat(64);
      const details = { ...docker(), Id, Name: `/${args[args.indexOf("--name") + 1]}`, Image: this.images.get(args[at]!)!.Id };
      const env = args.includes("--env-file") ? readFileSync(args[args.indexOf("--env-file") + 1]!, "utf8") : "";
      const fake = { details, logs: "", options: args.slice(1, at), env };
      this.containers.set(Id, fake);
      state(fake, first === "run" ? "running" : "created");
      stdout = `${Id}\n`;
    } else if (first === "start") {
      const fake = this.find(last);
      state(fake, "running");
      if (fake.details.Id !== ID) this.onStart(fake);
    } else if (first === "stop") state(this.find(last), "exited");
    else if (first === "rename") {
      if (last in this.names) throw new EngineError("The name is in use", 1, "");
      this.find(second).details.Name = `/${last}`;
    } else if (first === "rm") {
      const fake = this.find(last);
      if (fake.details.State!.Running && !args.includes("--force")) throw new EngineError("It is running", 1, "");
      this.containers.delete(fake.details.Id);
    } else if (first === "logs") return { stdout: "", stderr: this.find(last).logs };
    else throw new Error(`Unknown: ${args.join(" ")}`);
    return { stdout, stderr: "" };
  }
}

const TIMES = { connectMs: 60, pollMs: 5 };
/** This process runs in the worker's container, as `findSelf` sees it. */
const self = { platform: "linux", hostname: ID.slice(0, 12), read: async () => "" };

test("the new container takes the old one's place, and the old one goes with its image", async () => {
  const machine = new Machine();
  const logs: string[] = [];
  await replaceContainer(machine, ID, NEW, (...args) => logs.push(args.join(" ")), TIMES);
  assert.deepEqual(machine.names, { "apexbuild-worker": "running" });
  const worker = machine.find("apexbuild-worker");
  assert.equal(worker.details.Image, image(NEW).Id);
  assert.equal(worker.env, GIVEN);
  assert.ok(!machine.calls.flat().some((arg) => arg.includes("apexw_secret")), "the token is in no command line");
  assert.ok(!existsSync(worker.options[worker.options.indexOf("--env-file") + 1]!), "nor in a file that stays");
  assert.deepEqual([...machine.images.keys()], [`${REPOSITORY}:${NEW}`]);
  assert.match(logs.join("\n"), /Stopping apexbuild-worker, which is sha-000000000001/);
});

test("replaced by the build it already is, it keeps every name of the image", async () => {
  const machine = new Machine();
  const same = { ...image(OLD), RepoTags: [`${REPOSITORY}:${OLD}`, `${REPOSITORY}:latest`] };
  machine.images.clear();
  for (const tag of same.RepoTags) machine.images.set(tag, same);
  await replaceContainer(machine, ID, OLD, () => {}, TIMES);
  assert.deepEqual(machine.names, { "apexbuild-worker": "running" });
  assert.notEqual(machine.find("apexbuild-worker").details.Id, ID);
  assert.deepEqual([...machine.images.keys()], same.RepoTags);
});

for (const [what, prepare, why] of [
  ["never reaches the server", (m: Machine) => (m.onStart = (fresh) => void (fresh.logs = "[worker] Taking runs.\n")), /didn't reach the server within .*Taking runs/],
  [
    "stops at once",
    (m: Machine) =>
      (m.onStart = (fresh) => {
        fresh.logs = "The worker stopped: refused APEX_WORKER_TOKEN\n";
        fresh.details.State = { Status: "exited", Running: false, ExitCode: 1 };
      }),
    /The new container stopped\. .*refused APEX_WORKER_TOKEN/,
  ],
  ["is started again and again", (m: Machine) => (m.onStart = (fresh) => void Object.assign(fresh.details, { RestartCount: 1 })), /The new container stopped/],
] as const) {
  test(`a new container that ${what}: the old one is the worker again`, async () => {
    const machine = new Machine();
    prepare(machine);
    await assert.rejects(replaceContainer(machine, ID, NEW, () => {}, TIMES), why);
    assert.deepEqual(machine.names, { "apexbuild-worker": "running" });
    assert.equal(machine.find("apexbuild-worker").details.Id, ID);
    assert.equal(machine.images.size, 2);
  });
}

test("the worker isn't touched when the new container can't even be made, nor when one is in the way", async () => {
  const machine = new Machine();
  machine.broken.add("create");
  await assert.rejects(replaceContainer(machine, ID, NEW, () => {}, TIMES), /create is broken/);
  assert.ok(!machine.calls.some(([first]) => first === "stop" || first === "rename"));

  const other = new Machine();
  other.containers.set("x", { details: { ...docker(), Id: "x", Name: "/apexbuild-worker-next" }, logs: "", options: [], env: "" });
  await assert.rejects(replaceContainer(other, ID, NEW, () => {}, TIMES), /apexbuild-worker-next is in the way/);
  assert.deepEqual(other.names, { "apexbuild-worker": "running", "apexbuild-worker-next": "running" });
});

test("the old one also comes back when it can't be put aside", async () => {
  const machine = new Machine();
  machine.broken.add("rename");
  await assert.rejects(replaceContainer(machine, ID, NEW, () => {}, TIMES), /rename is broken/);
  assert.deepEqual(machine.names, { "apexbuild-worker": "running" });
});

test("a worker knows whether it can be replaced, and starts the helper from the new image", async () => {
  const machine = new Machine();
  assert.equal(await whyNotUpdatable(machine, { env: {}, self }), null);
  assert.match((await whyNotUpdatable(machine, { env: { APEX_IMAGE: "mine" }, self }))!, /APEX_IMAGE/);
  assert.match((await whyNotUpdatable(machine, { env: {}, self: { ...self, hostname: "laptop" } }))!, /doesn't run in a container/);
  const without = new Machine();
  without.find(ID).details.Mounts = [];
  assert.match((await whyNotUpdatable(without, { env: {}, self }))!, /socket isn't mounted/);

  await startReplacement(machine, NEW, { env: {}, self });
  const call = machine.calls.find(([first]) => first === "run")!;
  assert.deepEqual(call.slice(call.indexOf("--volume")), [
    "--volume", "/var/run/docker.sock:/var/run/docker.sock", `${REPOSITORY}:${NEW}`, "replace-worker", ID, NEW,
  ]);
  assert.equal(machine.names["apexbuild-worker-updater"], "running");
  await assert.rejects(startReplacement(machine, NEW, { env: {}, self }), /apexbuild-worker-updater is in the way/);
});

test("only a published build is ever used, and only when the image says it is that one", async () => {
  const machine = new Machine();
  await downloadBuild(machine, NEW);
  assert.ok(!machine.calls.some(([first]) => first === "pull"), "it is there already");
  for (const build of ["latest", "sha-xyz", `${NEW}@sha256:0`, "../evil:1"]) {
    await assert.rejects(downloadBuild(machine, build), /isn't a published build/);
    await assert.rejects(startReplacement(machine, build, { env: {}, self }), /isn't a published build/);
  }
  machine.images.set(`${REPOSITORY}:sha-00000000000f`, image(OLD));
  await assert.rejects(downloadBuild(machine, "sha-00000000000f"), /isn't the build sha-00000000000f/);
});
