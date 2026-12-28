// A `docker` command for tests of whole processes: put `bin` first in a server's
// or worker's PATH. It is a script that talks to an engine in the test's own
// process, as the real client talks to its daemon, so a test can look into
// containers and volumes, and turn the daemon off. The engine is `FakeEngine`:
// a container is a local process below a folder of its own.
//
// What it adds: `version`, `info` and trying devices, Dockerfiles that are really
// built (FROM, ENV, COPY and RUN, which runs here), and a check that every option is
// one the real client has.
import { spawn } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";

import { killTree } from "@apex/provider-local";

import { FakeEngine, hex, type FakeContainer, type Io, type Result } from "./fake-engine.ts";

const words = (text: string) => new Set(text.trim().split(/\s+/));

/** Of Docker 29's `docker create --help` and so on: options with a value, then those without. */
const CREATE = [
  words(`add-host annotation attach blkio-weight blkio-weight-device cap-add cap-drop cgroup-parent cgroupns cidfile
    cpu-period cpu-quota cpu-rt-period cpu-rt-runtime cpu-shares cpus cpuset-cpus cpuset-mems device device-cgroup-rule
    device-read-bps device-read-iops device-write-bps device-write-iops dns dns-option dns-search domainname entrypoint
    env env-file expose gpus group-add health-cmd health-interval health-retries health-start-interval health-start-period
    health-timeout hostname ip ip6 ipc isolation label label-file link link-local-ip log-driver log-opt mac-address memory
    memory-reservation memory-swap memory-swappiness mount name network network-alias oom-score-adj pid pids-limit platform
    publish pull restart runtime security-opt shm-size stop-signal stop-timeout storage-opt sysctl tmpfs ulimit user userns
    uts volume volume-driver volumes-from workdir`),
  words("init interactive no-healthcheck oom-kill-disable privileged publish-all quiet read-only rm tty use-api-socket"),
] as const;
const BUILD = `add-host build-arg cache-from cgroup-parent file iidfile label network platform shm-size tag target ulimit`;
type Options = readonly [valued: ReadonlySet<string>, plain: ReadonlySet<string>];
const OPTIONS: Record<string, Options> = {
  create: CREATE,
  run: [words(`${[...CREATE[0]].join(" ")} detach-keys`), words(`${[...CREATE[1]].join(" ")} detach sig-proxy`)],
  start: [words("checkpoint checkpoint-dir detach-keys"), words("attach interactive")],
  rm: [words(""), words("force link volumes")],
  wait: [words(""), words("")],
  logs: [words("since tail until"), words("details follow timestamps")],
  ps: [words("filter format last"), words("all latest no-trunc quiet size")],
  pull: [words("platform"), words("all-tags quiet")],
  tag: [words(""), words("")],
  version: [words("format"), words("")],
  info: [words("format"), words("")],
  build: [
    words(`${BUILD} cpu-period cpu-quota cpu-shares cpuset-cpus cpuset-mems isolation memory memory-swap security-opt`),
    words("compress force-rm no-cache pull quiet rm squash"),
  ],
  "buildx build": [
    words(`${BUILD} allow annotation attest build-context builder cache-to call metadata-file no-cache-filter output progress provenance sbom secret ssh`),
    words("check debug load no-cache pull push quiet"),
  ],
  "buildx version": [words("builder"), words("debug")],
  "container inspect": [words("format"), words("size")],
  "image inspect": [words("format platform"), words("")],
  "image ls": [words("filter format"), words("all digests no-trunc quiet tree")],
  "image rm": [words("platform"), words("force no-prune")],
  "volume create": [words("availability driver group label limit-bytes name opt required-bytes scope secret sharing topology-preferred topology-required type"), words("")],
  "volume inspect": [words("format"), words("")],
  "volume ls": [words("filter format"), words("cluster quiet")],
  "volume rm": [words(""), words("force")],
};

/** What the real client says to an option it doesn't know, or a value it can't read. */
export function optionProblem(args: readonly string[]): string | null {
  const command = [args.slice(0, 2).join(" "), args[0] ?? ""].find((name) => name in OPTIONS);
  if (!command) return `docker: '${args.slice(0, 2).join(" ")}' is not a docker command.`;
  const [valued, plain] = OPTIONS[command]!;
  const rest = args.slice(command.split(" ").length);
  for (let index = 0; index < rest.length; index++) {
    const arg = rest[index]!;
    // What follows the container's image is its command.
    if (!arg.startsWith("-") || arg === "--") {
      if (["create", "run"].includes(command) || arg === "--") return null;
      continue;
    }
    if (!arg.startsWith("--")) return `unknown shorthand flag in ${arg}: the fake knows long options alone`;
    const [name = "", inline] = arg.slice(2).split(/=(.*)/s);
    if (plain.has(name)) continue;
    if (!valued.has(name)) return `unknown flag: --${name}`;
    const value = inline ?? rest[++index];
    if (value === undefined) return `flag needs an argument: --${name}`;
    const allowed = { cpus: /^\d+(\.\d+)?$/, memory: /^\d+[bkmg]?$/, "memory-swap": /^(-1|\d+[bkmg]?)$/, "shm-size": /^\d+[bkmg]?$/ }[name];
    if (allowed && !allowed.test(value)) return `invalid argument "${value}" for "--${name}" flag`;
    if (name === "pull" && !["always", "missing", "never"].includes(value)) return `invalid pull option: '${value}'`;
  }
  return null;
}

/** A name as Docker's daemon completes it. */
const full = (reference: string) => {
  const named = /[:@]/.test(reference.split("/").at(-1)!) ? reference : `${reference}:latest`;
  const [first = "", ...rest] = named.split("/");
  if (rest.length && (/[.:]/.test(first) || first === "localhost")) return named;
  return `docker.io/${rest.length ? "" : "library/"}${named}`;
};

export type FakeDockerOptions = {
  /** What is in ApexBuild's image at `/app`, by folder, e.g. `{ runner: "…/packages/runner/dist" }`. */
  app: Record<string, string>;
  /** The names ApexBuild's image has on this machine. Default: a checkout's. */
  apexImages?: string[];
};

export class FakeDocker {
  readonly engine = new FakeEngine();
  /** For PATH. It also has a `podman` that behaves as if there were none. */
  readonly bin: string;
  /** What each container got on its standard input, by the container's name. */
  readonly inputs = new Map<string, string>();
  /** The environment of the client's last call. */
  clientEnv: Record<string, string> = {};
  /** The machine's NVIDIA GPUs. */
  gpus: string[] = [];
  kvm = false;
  readonly #folder: string;
  #server: net.Server | null = null;
  readonly #sockets = new Set<net.Socket>();

  constructor({ app, apexImages = ["apexbuild:dev"] }: FakeDockerOptions) {
    const { engine } = this;
    this.#folder = path.join(engine.dir, "docker");
    this.bin = path.join(this.#folder, "bin");
    mkdirSync(this.bin, { recursive: true });
    const client = path.join(import.meta.dirname, "fake-docker-client.mjs");
    writeFileSync(path.join(this.bin, "docker"), `#!/bin/sh\nexec "${process.execPath}" "${client}" "${this.#folder}" "$@"\n`);
    writeFileSync(path.join(this.bin, "podman"), "#!/bin/sh\nexit 127\n");
    for (const name of ["docker", "podman"]) chmodSync(path.join(this.bin, name), 0o755);
    engine.app = path.join(this.#folder, "app");
    mkdirSync(engine.app);
    for (const [name, target] of Object.entries(app)) symlinkSync(target, path.join(engine.app, name));
    for (const name of apexImages) engine.addApexImage(name);
    engine.before = (args, io) => this.#answer(args, io);
    engine.onStart = (container) => (container.entrypoint === "nvidia-smi" ? this.#nvidia() : undefined);
  }

  /** Whether there is a `docker` command at all. */
  set installed(yes: boolean) {
    const file = path.join(this.#folder, "missing");
    if (yes) rmSync(file, { force: true });
    else writeFileSync(file, "");
  }

  /** Start answering. */
  up(): Promise<void> {
    const file = path.join(this.#folder, "docker.sock");
    rmSync(file, { force: true });
    const server = (this.#server = net.createServer((socket) => this.#serve(socket)));
    return new Promise((resolve, reject) => server.once("error", reject).listen(file, () => resolve()));
  }

  /** The daemon stops, and with it every container. */
  async down(): Promise<void> {
    const server = this.#server;
    if (!server) return;
    this.#server = null;
    const closed = new Promise((resolve) => server.close(resolve));
    for (const { child } of this.engine.containers.values()) {
      if (child?.pid && child.exitCode === null && child.signalCode === null) killTree(child.pid);
    }
    for (const socket of this.#sockets) socket.destroy();
    await closed;
  }

  async cleanup(): Promise<void> {
    await this.down();
    await this.engine.cleanup();
  }

  /** The folder of a session's files; undefined when it has none. */
  files(session: string, kind: "files" | "archive" = "files"): string | undefined {
    return [...this.engine.volumes].find(([name]) => name.endsWith(`-${kind}-${session}`))?.[1].dir;
  }

  #serve(socket: net.Socket) {
    this.#sockets.add(socket);
    const send = (message: object) => socket.writable && socket.write(`${JSON.stringify(message)}\n`);
    const base64 = (chunk: Buffer | string) => Buffer.from(chunk).toString("base64");
    let running: ReturnType<FakeEngine["start"]> | null = null;
    let input: FakeContainer | null = null;
    let text = "";
    socket.on("error", () => {});
    // The client went away. A container goes on, without its input.
    socket.on("close", () => {
      this.#sockets.delete(socket);
      running?.stdin.end();
      running?.kill();
    });
    socket.setEncoding("utf8").on("data", (chunk) => {
      const lines = (text + String(chunk)).split("\n");
      text = lines.pop()!;
      for (const line of lines) {
        const message = JSON.parse(line) as { args?: string[]; env?: Record<string, string>; input?: string; end?: boolean };
        if (message.args) {
          const { args } = message;
          this.clientEnv = message.env ?? {};
          const problem = optionProblem(args);
          if (problem) {
            send({ err: base64(`${problem}\n\nRun 'docker ${args[0]} --help' for more information\n`), exit: 125 });
            socket.end();
            return;
          }
          if (args[0] === "start") input = this.engine.containers.get(args.at(-1)!) ?? null;
          running = this.engine.start(args);
          running.stdout.on("data", (out: Buffer) => send({ out: base64(out) }));
          running.stderr.on("data", (err: Buffer) => send({ err: base64(err) }));
          void running.exited.then(({ code }) => {
            send({ exit: code ?? 1 });
            socket.end();
          });
        } else if (message.input && running) {
          const data = Buffer.from(message.input, "base64");
          if (input) this.inputs.set(input.name, (this.inputs.get(input.name) ?? "") + data.toString());
          running.stdin.write(data);
        } else if (message.end) running?.stdin.end();
      }
    });
  }

  #answer(args: readonly string[], io: Io): Promise<Result> | Result | undefined {
    if (args[0] === "version") {
      return { code: 0, stdout: JSON.stringify({ Client: { Version: "29.1.3" }, Server: { Version: "29.1.3", Platform: { Name: "Docker Engine - Community" }, Components: [{ Name: "Engine", Version: "29.1.3" }] } }) };
    }
    if (args[0] === "info") {
      return { code: 0, stdout: JSON.stringify({ OSType: "linux", OperatingSystem: "Fake Linux", SecurityOptions: ["name=seccomp,profile=builtin"], Runtimes: { runc: {} }, DiscoveredDevices: [] }) };
    }
    if (args[0] === "run") return this.#run(args);
    if (args[0] === "build" || (args[0] === "buildx" && args[1] === "build")) return this.#build(args, io);
    return undefined;
  }

  #nvidia(): Result {
    if (this.gpus.length) return { code: 0, stdout: this.gpus.map((name) => `${name}\n`).join("") };
    return { code: 125, stderr: 'docker: Error response from daemon: could not select device driver "" with capabilities: [[gpu]]\n' };
  }

  /** Only what looks for devices uses it. */
  #run(args: readonly string[]): Result {
    if (args.includes("nvidia-smi")) return this.#nvidia();
    if (args.includes("/dev/kvm")) {
      if (this.kvm) return { code: 0 };
      return { code: 125, stderr: 'docker: Error response from daemon: error gathering device information while adding custom device "/dev/kvm": no such file or directory\n' };
    }
    return { code: 125, stderr: `docker: the fake can't run ${args.join(" ")}\n` };
  }

  /** The Dockerfile's steps in a copy of the context, one after the other. No cache, no stages. */
  async #build(args: readonly string[], io: Io): Promise<Result> {
    const values = (name: string) => args.flatMap((arg, index) => (arg === name ? [args[index + 1]!] : []));
    const context = args.at(-1)!;
    const file = values("--file")[0] ?? path.join(context, "Dockerfile");
    if (!existsSync(file)) return { code: 1, stderr: `ERROR: failed to build: failed to solve: failed to read dockerfile: open ${path.basename(file)}: no such file or directory\n` };
    const steps = readFileSync(file, "utf8").replace(/\\\n/g, " ").split("\n").map((line) => line.trim()).filter((line) => line && !line.startsWith("#"));
    const work = mkdtempSync(path.join(this.#folder, "build-"));
    let env: Record<string, string> = {};
    try {
      cpSync(context, work, { recursive: true });
      for (const [index, step] of steps.entries()) {
        const [, word = "", rest = ""] = /^(\S+)\s+(.*)$/s.exec(step) ?? [];
        const log = (text: string) => io.err(text.replace(/^(?=.)/gm, `#${index + 1} `));
        log(`[${index + 1}/${steps.length}] ${step}\n`);
        switch (word.toUpperCase()) {
          case "FROM": {
            const name = rest.split(/\s+/)[0]!;
            const base = this.engine.findImage(name) ?? this.engine.findImage(full(name)) ?? this.engine.registry.get(full(name));
            if (!base) return { code: 1, stderr: `ERROR: failed to build: failed to solve: ${name}: failed to resolve source metadata for ${full(name)}: ${full(name)}: not found\n` };
            env = { ...base.env };
            break;
          }
          case "ENV":
            for (const pair of rest.split(/\s+/)) env[pair.split("=")[0]!] = pair.split("=").slice(1).join("=");
            break;
          case "COPY":
            for (const source of rest.split(/\s+/).slice(0, -1)) {
              if (!existsSync(path.join(work, source))) return { code: 1, stderr: `ERROR: failed to build: failed to solve: failed to compute cache key: "/${source}": not found\n` };
            }
            break;
          case "RUN": {
            const child = spawn("/bin/sh", ["-c", rest], { cwd: work, env: { PATH: process.env.PATH, ...env }, stdio: ["ignore", "pipe", "pipe"], detached: true });
            const stop = () => child.pid && killTree(child.pid);
            io.signal?.addEventListener("abort", stop, { once: true });
            for (const stream of [child.stdout, child.stderr]) stream.setEncoding("utf8").on("data", log);
            const code = await new Promise<number>((resolve) => child.on("close", (status) => resolve(status ?? 137)));
            io.signal?.removeEventListener("abort", stop);
            if (code) return { code: 1, stderr: `ERROR: failed to build: failed to solve: process "/bin/sh -c ${rest}" did not complete successfully: exit code: ${code}\n` };
            break;
          }
          default:
            return { code: 1, stderr: `ERROR: failed to build: failed to solve: dockerfile parse error: unknown instruction: ${word}\n` };
        }
      }
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
    const labels = Object.fromEntries(values("--label").map((label) => [label.split("=")[0]!, label.split("=").slice(1).join("=")]));
    // The same steps from the same files give the same image, as with Docker's cache.
    this.engine.addImage(values("--tag")[0]!, { env, labels, id: `sha256:${hex(JSON.stringify([steps, labels]))}` });
    return { code: 0, stderr: "exporting to image done\n" };
  }
}
