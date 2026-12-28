// A fake Docker or Podman. Volumes are directories, and a container is a local
// process below a directory of its own, so the real guest scripts run: the
// launcher, the relay's helper, packing and unpacking. Options it doesn't know are an
// error, and so is what a real engine refuses, e.g. deleting a volume in use.
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { killTree } from "@apex/provider-local";
import { EngineError, type ContainerEngine, type EngineProcess, type EngineRunOptions } from "@apex/provider/engine";

export type FakeImage = { id: string; tags: Set<string>; env: Record<string, string>; labels: Record<string, string>; os: string; arch: string; size: number };
export type FakeContainer = {
  id: string;
  name: string;
  created: string;
  labels: Record<string, string>;
  flags: Map<string, string[]>;
  mounts: { source: string; target: string; options: string; volume: boolean }[];
  image: string;
  entrypoint: string;
  args: string[];
  /** Every `create` argument, for checks that something is not in them. */
  raw: string[];
  root: string;
  status: "created" | "running" | "exited";
  exitCode: number;
  oomKilled: boolean;
  child?: ChildProcess;
  ended: Promise<void>;
  end(code: number): void;
};

export type Result = { code: number; stdout?: string; stderr?: string };
export type Io = { input: NodeJS.ReadableStream; out(text: string): void; err(text: string): void; signal?: AbortSignal };

const VALUED = new Set(
  ("--name --pull --user --workdir --network --hostname --shm-size --log-driver --log-opt --cpus --memory --memory-swap --gpus --device " +
    "--security-opt --cap-drop --volume --mount --label --entrypoint --cgroupns --pids-limit --ulimit --env").split(" ")
);
const PLAIN = new Set(["--interactive", "--init", "--no-healthcheck", "--rm", "--privileged"]);
export const hex = (text: string): string => createHash("sha256").update(text).digest("hex");
const FIXTURE_APP = path.join(import.meta.dirname, "fixtures/app");

export class FakeEngine implements ContainerEngine {
  readonly name: "docker" | "podman";
  readonly version = "0-fake";
  rootless = false;
  server: "docker" | "podman";
  desktop = false;
  readonly dir = mkdtempSync(path.join(tmpdir(), "afe-"));
  readonly calls: string[][] = [];
  readonly images = new Map<string, FakeImage>();
  /** What `pull` can get, by full name. */
  readonly registry = new Map<string, Partial<FakeImage>>();
  readonly volumes = new Map<string, { labels: Record<string, string>; dir: string }>();
  readonly containers = new Map<string, FakeContainer>();
  /** Runs before every command; it may wait, or return a result of its own. */
  before: ((args: readonly string[], io: Io) => Promise<Result | undefined> | Result | undefined) | undefined;
  /** Answers for a container instead of a process. */
  onStart: ((container: FakeContainer) => Promise<Result | undefined> | Result | undefined) | undefined;
  /** Programs of ApexBuild's image that the fixture doesn't have: where their source is. */
  readonly programs = new Map<string, string>();
  /** What a build makes. */
  built: Partial<FakeImage> = {};
  /** What is at /app in ApexBuild's image. */
  app = FIXTURE_APP;
  #count = 0;

  constructor(name: "docker" | "podman" = "docker") {
    this.name = this.server = name;
    // The runtime volume holds Node, 120 MB: a link does it here.
    const bin = path.join(this.dir, "bin");
    mkdirSync(bin);
    writeFileSync(path.join(bin, "cp"), '#!/bin/sh\nif [ "$1" = -L ]; then exec ln -s "$2" "$3"; fi\nexec /bin/cp "$@"\n');
    chmodSync(path.join(bin, "cp"), 0o755);
    // Minutes on a busy disk, and nothing here outlives a power cut.
    writeFileSync(path.join(bin, "sync"), "#!/bin/sh\n");
    chmodSync(path.join(bin, "sync"), 0o755);
  }

  addImage(tag: string, image: Partial<FakeImage> = {}): FakeImage {
    const id = image.id ?? `sha256:${hex(tag + randomBytes(4).toString("hex"))}`;
    for (const other of this.images.values()) other.tags.delete(tag);
    const known = this.images.get(id);
    if (known) {
      known.tags.add(tag);
      return known;
    }
    const added = { env: {}, labels: {}, os: "linux", arch: "amd64", size: 1000, ...image, id, tags: new Set([tag]) };
    this.images.set(id, added);
    return added;
  }

  addApexImage(tag: string): FakeImage {
    return this.addImage(tag, { env: { APEX_RUNNER_ENTRY: "/app/runner/index.js", APEX_DATA_DIR: "/data", FROM_IMAGE: "yes" } });
  }

  findImage(reference: string): FakeImage | undefined {
    return this.images.get(reference) ?? [...this.images.values()].find((image) => image.tags.has(reference));
  }

  /** Of the containers there are now. */
  withRole(role: string): FakeContainer[] {
    return [...this.containers.values()].filter((container) => container.labels["build.apex.role"] === role);
  }

  async cleanup(): Promise<void> {
    for (const name of [...this.containers.keys()]) await this.#rm(name);
    rmSync(this.dir, { recursive: true, force: true });
  }

  async run(args: readonly string[], options: EngineRunOptions = {}): Promise<{ stdout: string; stderr: string }> {
    let stdout = "";
    let stderr = "";
    const input = new PassThrough();
    input.end(options.input ?? "");
    const stop = new AbortController();
    if (options.signal?.aborted) throw new EngineError("stopped", null, "");
    const onAbort = () => stop.abort();
    options.signal?.addEventListener("abort", onAbort, { once: true });
    const stopped = new Promise<Result>((resolve) => stop.signal.addEventListener("abort", () => resolve({ code: -1 })));
    const result = await Promise.race([
      this.#execute(args, {
        input,
        out: (text) => ((stdout += text), options.onOutput?.(text)),
        err: (text) => ((stderr += text), options.onOutput?.(text)),
        signal: stop.signal,
      }),
      stopped,
    ]);
    options.signal?.removeEventListener("abort", onAbort);
    if (stop.signal.aborted) throw new EngineError("stopped", null, "");
    if (result.code !== 0) throw new EngineError(stderr.trim().split("\n").at(-1) || `failed (${result.code})`, result.code, stderr);
    return { stdout, stderr };
  }

  start(args: readonly string[]): EngineProcess {
    const [stdin, stdout, stderr] = [new PassThrough(), new PassThrough(), new PassThrough()];
    const stop = new AbortController();
    const killed = new Promise<Result>((resolve) => stop.signal.addEventListener("abort", () => resolve({ code: 137 })));
    const exited = Promise.race([
      this.#execute(args, { input: stdin, out: (text) => void stdout.write(text), err: (text) => void stderr.write(text), signal: stop.signal }),
      killed,
    ]).then(async ({ code }) => {
      stdout.end();
      stderr.end();
      await new Promise((resolve) => setImmediate(resolve));
      return { code, signal: null };
    });
    return { stdin, stdout, stderr, exited, kill: () => stop.abort() };
  }

  async #execute(args: readonly string[], io: Io): Promise<Result> {
    this.calls.push([...args]);
    let result: Result | undefined;
    try {
      result = (await this.before?.(args, io)) ?? (await this.#command([...args], io));
    } catch (error) {
      result = { code: 1, stderr: `Error: ${(error as Error).message}\n` };
    }
    if (result.stdout) io.out(result.stdout);
    if (result.stderr) io.err(result.stderr);
    return result;
  }

  async #command(args: string[], io: Io): Promise<Result> {
    const [first, second] = args;
    switch (first) {
      case "create":
        return { code: 0, stdout: `${this.#create(args.slice(1)).id}\n` };
      case "start":
        if (!args.includes("--attach")) {
          const started = this.#start(this.#container(args.at(-1)!), io);
          return Promise.race([started, new Promise<Result>((resolve) => setTimeout(resolve, 50, { code: 0 }))]);
        }
        return this.#start(this.#container(args.at(-1)!), io);
      case "rm":
        await this.#rm(args.at(-1)!);
        return { code: 0 };
      case "wait":
        await this.#container(args.at(-1)!).ended;
        return { code: 0 };
      case "logs":
        return { code: 0, stdout: "from the log\n" };
      case "ps":
        return { code: 0, stdout: [...this.containers.values()].filter((each) => matches(each.labels, args)).map((each) => `${each.id}\n`).join("") };
      case "pull": {
        const known = this.registry.get(second!);
        if (!known) throw new Error(`pull access denied for ${second}`);
        this.addImage(second!, known);
        return { code: 0, stdout: "Pulled.\n" };
      }
      case "tag": {
        const image = this.findImage(second!);
        if (!image) throw new Error(`No such image: ${second}`);
        for (const other of this.images.values()) other.tags.delete(args[2]!);
        image.tags.add(args[2]!);
        return { code: 0 };
      }
      case "buildx":
        return second === "version" ? { code: 0 } : this.#build(args, io);
      case "build":
        return this.#build(args, io);
      case "container":
        if (args.includes("{{.State.Running}}")) return { code: 0, stdout: `${this.#container(args.at(-1)!).status === "running"}\n` };
        return { code: 0, stdout: JSON.stringify([this.#describe(this.#container(args.at(-1)!))]) };
      case "image":
        return this.#image(args.slice(1));
      case "volume":
        return this.#volume(args.slice(1));
    }
    throw new Error(`unknown command ${args.join(" ")}`);
  }

  #container(name: string): FakeContainer {
    const container = this.containers.get(name) ?? [...this.containers.values()].find((each) => each.id === name || each.id.slice(0, 12) === name);
    if (!container) throw new Error(`No such container: ${name}`);
    return container;
  }

  #describe(container: FakeContainer) {
    const { id, name, created, labels, status, exitCode, oomKilled, image } = container;
    return { Id: id, Name: `/${name}`, Created: created, Image: image, Config: { Labels: labels }, State: { Status: status, Running: status === "running", ExitCode: exitCode, OOMKilled: oomKilled } };
  }

  #create(raw: string[]): FakeContainer {
    const flags = new Map<string, string[]>();
    let index = 0;
    for (; raw[index]?.startsWith("--"); index++) {
      const flag = raw[index]!;
      if (PLAIN.has(flag)) flags.set(flag, []);
      else if (VALUED.has(flag)) flags.set(flag, [...(flags.get(flag) ?? []), raw[++index]!]);
      else throw new Error(`unknown flag: ${flag}`);
    }
    const image = this.findImage(raw[index]!);
    if (!image) throw new Error(`No such image: ${raw[index]}`);
    const name = flags.get("--name")![0]!;
    if (this.containers.has(name)) throw new Error("the container name is already in use");
    const root = path.join(this.dir, `c${++this.#count}`);
    const mounts: FakeContainer["mounts"] = [];
    for (const volume of flags.get("--volume") ?? []) {
      const [source, target, options = ""] = volume.split(":") as [string, string, string?];
      // Like the real ones: a volume that isn't there is made, without labels.
      if (!this.volumes.has(source)) this.#addVolume(source, {});
      mounts.push({ source, target, options, volume: true });
    }
    for (const mount of flags.get("--mount") ?? []) {
      const fields = Object.fromEntries(mount.split(",").map((field) => field.split("="))) as Record<string, string>;
      if (!existsSync(fields.source!)) throw new Error("bind source path does not exist");
      mounts.push({ source: fields.source!, target: fields.target!, options: "", volume: false });
    }
    let end!: () => void;
    const container: FakeContainer = {
      id: hex(name),
      name,
      created: new Date().toISOString(),
      labels: Object.fromEntries((flags.get("--label") ?? []).map((label) => [label.slice(0, label.indexOf("=")), label.slice(label.indexOf("=") + 1)])),
      flags,
      mounts,
      image: image.id,
      entrypoint: flags.get("--entrypoint")![0]!,
      args: raw.slice(index + 1),
      raw,
      root,
      status: "created",
      exitCode: 0,
      oomKilled: false,
      ended: new Promise((resolve) => (end = resolve)),
      end: (code) => {
        if (container.status === "exited") return;
        container.status = "exited";
        container.exitCode = code;
        end();
      },
    };
    this.containers.set(name, container);
    return container;
  }

  async #start(container: FakeContainer, io: Io): Promise<Result> {
    container.status = "running";
    const own = await this.onStart?.(container);
    if (own) {
      container.end(own.code);
      return own;
    }
    const { root } = container;
    mkdirSync(root, { recursive: true });
    for (const { source, target, volume } of container.mounts) {
      const place = path.join(root, target);
      mkdirSync(path.dirname(place), { recursive: true });
      symlinkSync(volume ? this.volumes.get(source)!.dir : source, place);
    }
    const image = this.images.get(container.image)!;
    if (image.env.APEX_RUNNER_ENTRY) symlinkSync(this.app, path.join(root, "app"));
    const inside = (value: string) => this.programs.get(value) ?? (value.startsWith("/opt/apex/") ? root + value : value);
    const child = spawn(container.entrypoint === "node" ? process.execPath : inside(container.entrypoint), container.args.map(inside), {
      env: { PATH: `${this.dir}/bin:${process.env.PATH}`, HOME: "/image-home", ...image.env, APEX_TEST_ROOT: root },
      stdio: ["pipe", "pipe", "pipe"],
      detached: true,
    });
    container.child = child;
    child.stdin.on("error", () => {});
    io.input.pipe(child.stdin);
    child.stdout.setEncoding("utf8").on("data", (text: string) => io.signal?.aborted || io.out(text));
    child.stderr.setEncoding("utf8").on("data", (text: string) => io.signal?.aborted || io.err(text));
    const code = await new Promise<number>((resolve) => {
      child.on("error", () => resolve(127));
      // A container ends with its first process, and everything in it.
      child.on("exit", () => {
        try {
          process.kill(-child.pid!, "SIGKILL");
        } catch {
          // Nothing was left.
        }
      });
      child.on("close", (status) => resolve(status ?? 137));
    });
    container.end(code);
    return { code: container.exitCode };
  }

  async #rm(name: string): Promise<void> {
    const container = this.#container(name);
    const { child } = container;
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      killTree(child.pid);
      await container.ended;
    }
    container.end(137);
    this.containers.delete(container.name);
    rmSync(container.root, { recursive: true, force: true });
  }

  #image(args: string[]): Result {
    const name = args.at(-1)!;
    if (args[0] === "inspect") {
      const image = this.findImage(name);
      if (!image) throw new Error(`No such image: ${name}`);
      return {
        code: 0,
        stdout: JSON.stringify([
          { Id: image.id, Os: image.os, Architecture: image.arch, Size: image.size, RepoTags: [...image.tags], Config: { Env: Object.entries(image.env).map(([key, value]) => `${key}=${value}`), Labels: image.labels } },
        ]),
      };
    }
    if (args[0] === "ls") {
      if (args.includes("dangling=true")) {
        return { code: 0, stdout: [...this.images.values()].filter((image) => !image.tags.size && matches(image.labels, args)).map((image) => `${image.id}\n`).join("") };
      }
      const tags = [...this.images.values()].flatMap((image) => [...image.tags]);
      return { code: 0, stdout: tags.filter((tag) => tag.startsWith(`${name}:`)).map((tag) => `${tag}\n`).join("") };
    }
    if (args[0] === "prune") return { code: 0 };
    if (args[0] === "rm") {
      const image = this.findImage(name);
      if (!image) throw new Error(`No such image: ${name}`);
      // Of several names one can always go.
      const used = image.tags.size < 2 && [...this.containers.values()].some((container) => container.image === image.id);
      if (used) throw new Error("conflict: a container is using the image");
      image.tags.delete(name);
      if (!image.tags.size) this.images.delete(image.id);
      return { code: 0 };
    }
    throw new Error(`unknown command image ${args[0]}`);
  }

  #addVolume(name: string, labels: Record<string, string>) {
    const dir = path.join(this.dir, `v${++this.#count}`);
    mkdirSync(dir);
    this.volumes.set(name, { labels, dir });
  }

  #volume(args: string[]): Result {
    const name = args.at(-1)!;
    if (args[0] === "create") {
      if (this.volumes.has(name)) return { code: 0 };
      const labels: Record<string, string> = {};
      args.forEach((arg, index) => {
        if (arg === "--label") labels[args[index + 1]!.split("=")[0]!] = args[index + 1]!.split("=").slice(1).join("=");
      });
      this.#addVolume(name, labels);
      return { code: 0 };
    }
    if (args[0] === "ls") return { code: 0, stdout: [...this.volumes].filter(([, volume]) => matches(volume.labels, args)).map(([each]) => `${each}\n`).join("") };
    const volume = this.volumes.get(name);
    if (!volume) throw new Error(`no such volume: ${name}`);
    if (args[0] === "inspect") return { code: 0, stdout: JSON.stringify([{ Name: name, Labels: volume.labels }]) };
    if (args[0] === "rm") {
      if ([...this.containers.values()].some((container) => container.mounts.some((mount) => mount.source === name))) throw new Error("volume is in use");
      this.volumes.delete(name);
      rmSync(volume.dir, { recursive: true, force: true });
      return { code: 0 };
    }
    throw new Error(`unknown command volume ${args[0]}`);
  }

  #build(args: string[], io: Io): Result {
    io.err("#1 building\n");
    const tag = args[args.indexOf("--tag") + 1]!;
    const labels: Record<string, string> = {};
    args.forEach((arg, index) => {
      if (arg === "--label") labels[args[index + 1]!.split("=")[0]!] = args[index + 1]!.split("=").slice(1).join("=");
    });
    this.addImage(tag, { labels, ...this.built });
    return { code: 0 };
  }
}

function matches(labels: Record<string, string>, args: readonly string[]): boolean {
  return args.every((arg, index) => {
    if (args[index - 1] !== "--filter" || !arg.startsWith("label=")) return true;
    const [name, value] = arg.slice(6).split("=") as [string, string];
    return labels[name] === value;
  });
}
