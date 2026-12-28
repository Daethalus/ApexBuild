// What the tests run against: the real provider, client command and daemon.
// Fake are only BoxLite, whose "box" is a local process, and the engine, whose
// "helper container" is the daemon in this process.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import type { Server, Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { zstdCompressSync } from "node:zlib";

import { defaultWorkerSettings, type WorkerSettings } from "@apex/protocol/worker-settings";
import type { SandboxSpec } from "@apex/provider";
import { type ContainerEngine, EngineError, type EngineProcess, type EngineProviderOptions, type EngineRunOptions } from "@apex/provider/engine";
import { killTree } from "@apex/provider-local";

import { Boxes } from "../host/boxes.ts";
import type { Box, BoxliteClient, BoxOptions } from "../host/boxlite.ts";
import { ImageCache } from "../host/images.ts";
import { startDaemon } from "../host/server.ts";
import { SessionFiles } from "../host/session-files.ts";
import type { ContainerParts } from "../src/parts.ts";
import { type BoxRuntime, HELPER_CONFIG_ENV, HELPER_HOST_DIR, type HelperConfig } from "../src/protocol.ts";
import { connectProvider } from "../src/provider.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const guestDirectory = path.join(here, "../guest");
const FIXTURE = path.join(here, "fixtures/runner.ts");

export const RUNTIME: BoxRuntime = {
  mounts: [{ host: "/usr/local", guest: "/opt/apex/node" }],
  node: "/opt/apex/node/bin/node",
  runner: "/opt/apex/runner/index.js",
  env: { APEX_CLAUDE_PATH: "/opt/apex/agents/claude/claude" },
};

export const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function until(what: string, check: () => unknown, timeoutMs = 15_000) {
  for (const end = Date.now() + timeoutMs; !(await check()); await wait(20)) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}.`);
  }
}

/** A BoxLite whose boxes are local processes, at the paths the host has. */
export class FakeBoxlite implements BoxliteClient {
  readonly started: BoxOptions[] = [];
  readonly live = new Map<string, { kill(): void }>();
  /** Everything that was given to BoxLite besides stdin. */
  readonly seen: string[] = [];
  /** What the launcher was sent. */
  readonly inputs: { env: Record<string, string>; token: string; cwd: string }[] = [];
  fail: { start?: string; node?: number; destroy?: number; launcher?: string[] } = {};
  startDelayMs = 0;
  readonly #home: string;

  constructor(home: string) {
    this.#home = home;
  }

  async removeAll() {}

  async start(options: BoxOptions): Promise<Box> {
    this.started.push(options);
    this.seen.push(JSON.stringify(options));
    if (this.startDelayMs) await wait(this.startDelayMs);
    if (this.fail.start) throw new Error(this.fail.start);
    // Convert the image, as BoxLite does at the first start.
    const read = (file: string) => JSON.parse(readFileSync(path.join(options.imageDirectory, file), "utf8"));
    const manifest = read(`blobs/sha256/${read("index.json").manifests[0].digest.slice(7)}`);
    const hash = createHash("sha256").update(manifest.layers.map((layer: { digest: string }) => layer.digest).join("")).digest("hex");
    const disks = path.join(this.#home, "images/disk-images");
    mkdirSync(disks, { recursive: true });
    if (!readdirSync(disks).some((name) => name.includes(hash))) {
      for (const layer of manifest.layers) readFileSync(path.join(options.imageDirectory, "blobs/sha256", layer.digest.slice(7)));
      writeFileSync(path.join(disks, `sha256-${hash}-r0.ext4`), "a disk\n".repeat(1000));
    }

    const own = mkdtempSync(path.join(tmpdir(), "apex-fake-box-"));
    const children = new Set<{ pid?: number; exitCode: number | null }>();
    const kill = () => {
      this.live.delete(options.name);
      for (const child of children) if (child.pid && child.exitCode === null) killTree(child.pid);
    };
    this.live.set(options.name, { kill });
    return {
      running: async () => this.live.has(options.name),
      destroy: async () => {
        if (this.fail.destroy && this.fail.destroy-- > 0) throw new Error("it doesn't stop");
        kill();
        await rm(own, { recursive: true, force: true });
      },
      exec: async (command, args, input) => {
        this.seen.push(JSON.stringify([command, args]));
        if (args[0] === "--version") {
          return { stdout: texts([]), stderr: texts([]), exited: Promise.resolve({ code: this.fail.node ?? 0 }) };
        }
        const sent = JSON.parse(input);
        this.inputs.push(structuredClone(sent));
        if (this.fail.launcher) return { stdout: texts(this.fail.launcher), stderr: texts([]), exited: Promise.resolve({ code: 1 }) };
        const workspace = options.mounts.find((mount) => mount.guest === "/workspace")?.host ?? path.join(own, "workspace");
        Object.assign(sent, { command: [process.execPath, FIXTURE], cwd: workspace, home: path.join(own, "home"), tmp: path.join(own, "tmp") });
        // The relay is the worker's way to the server's URL.
        sent.env.APEX_BACKEND_URL = "http://backend.test";
        const child = spawn(process.execPath, [path.join(guestDirectory, "launch.mjs")], {
          stdio: "pipe",
          env: { PATH: process.env.PATH },
          detached: true,
        });
        children.add(child);
        child.stdin.end(`${JSON.stringify(sent)}\n`);
        const exited = new Promise<{ code: number }>((resolve) => child.on("close", (code) => resolve({ code: code ?? -9 })));
        return { stdout: child.stdout.setEncoding("utf8"), stderr: child.stderr.setEncoding("utf8"), exited };
      },
    };
  }
}

async function* texts(list: string[]) {
  yield* list;
}

/** The tar of an image, as `docker save` writes it. */
export function imageTar(directory: string, options: { zstd?: boolean; arch?: string; legacy?: boolean; text?: string } = {}): string {
  const layout = mkdtempSync(path.join(directory, "layout-"));
  mkdirSync(path.join(layout, "blobs/sha256"), { recursive: true });
  const put = (data: Buffer) => {
    const hash = createHash("sha256").update(data).digest("hex");
    writeFileSync(path.join(layout, "blobs/sha256", hash), data);
    return { digest: `sha256:${hash}`, size: data.length };
  };
  const json = (value: unknown) => put(Buffer.from(JSON.stringify(value)));
  const content = Buffer.from(options.text ?? "not really a tar");
  const architecture = options.arch ?? (process.arch === "x64" ? "amd64" : process.arch);
  const config = json({ os: "linux", architecture, rootfs: { diff_ids: [] } });
  const layer = put(options.zstd ? zstdCompressSync(content) : content);
  if (options.legacy) {
    const file = (digest: string) => `blobs/sha256/${digest.slice(7)}`;
    writeFileSync(path.join(layout, "manifest.json"), JSON.stringify([{ Config: file(config.digest), Layers: [file(layer.digest)] }]));
  } else {
    const manifest = json({ schemaVersion: 2, config, layers: [layer] });
    const attestation = json({ schemaVersion: 2, config, layers: [] });
    const nested = json({
      schemaVersion: 2,
      manifests: [
        { ...attestation, platform: { os: "unknown", architecture: "unknown" } },
        { digest: `sha256:${"0".repeat(64)}`, platform: { os: "linux", architecture: "s390x" } },
        { ...manifest, platform: { os: "linux", architecture } },
      ],
    });
    writeFileSync(path.join(layout, "index.json"), JSON.stringify({ schemaVersion: 2, manifests: [nested] }));
    writeFileSync(path.join(layout, "oci-layout"), "{}");
  }
  return layout;
}

type Container = { id: string; labels: string[]; config: HelperConfig; server: Server; sockets: Set<Socket>; socketPath: string };

/** Docker, as far as the provider uses it. Volumes outlive containers. */
export class FakeEngine implements ContainerEngine {
  readonly name: "docker" | "podman" = "docker";
  readonly version = "29";
  readonly rootless = false;
  readonly calls: string[][] = [];
  readonly containers = new Map<string, Container>();
  /** Containers that somebody else made. */
  readonly foreign = new Map<string, string[]>();
  /** Reference → id and layout. */
  readonly images = new Map<string, { id: string; layout: string }>();
  readonly volumes = new Set<string>();
  readonly logs: string[] = [];
  boxlite!: FakeBoxlite;
  refuse: string | null = null;
  problem: string | null = null;
  graceMs: number | undefined;
  #counter = 0;
  readonly volume: string;

  constructor(directory: string) {
    this.volume = path.join(directory, "volume");
    this.images.set("apexbuild:test", { id: "sha256:apex", layout: imageTar(directory, { text: "apexbuild" }) });
  }

  count = (...start: string[]) => this.calls.filter((call) => start.every((word, index) => call[index] === word)).length;

  async run(args: readonly string[], options: EngineRunOptions = {}) {
    options.signal?.throwIfAborted();
    this.calls.push([...args]);
    const ok = (stdout = "") => ({ stdout, stderr: "" });
    const fail = (stderr: string): never => {
      throw new EngineError(`docker ${args[0]} failed`, 1, stderr);
    };
    const values = (name: string) => args.flatMap((arg, index) => (args[index - 1] === name ? [arg] : []));
    if (args[0] === "ps") {
      const wanted = values("--filter").map((filter) => filter.replace("label=", ""));
      const all = [...this.foreign, ...[...this.containers].map(([id, { labels }]) => [id, labels] as const)];
      return ok(all.filter(([, labels]) => wanted.every((label) => labels.includes(label))).map(([id]) => id).join("\n"));
    }
    if (args[0] === "rm") {
      this.foreign.delete(args.at(-1)!);
      await this.crash(args.at(-1)!);
      return ok();
    }
    if (args[0] === "image" && args[1] === "inspect") return ok(this.images.get(args.at(-1)!)?.id ?? fail("no such image"));
    if (args[0] === "image" && args[1] === "rm") return ok(void this.images.delete(args.at(-1)!) as never);
    if (args[0] === "inspect") return ok(String(this.containers.has(args.at(-1)!)));
    if (args[0] === "run" && args.includes("--rm")) return ok("203.0.113.7 172.17.0.1\n");
    if (args[0] === "run") {
      if (this.refuse) return fail(this.refuse);
      return ok(await this.#helper(values("--label"), values("--env")));
    }
    if (args[0] === "volume" && args[1] === "inspect") return this.volumes.has(args.at(-1)!) ? ok() : fail("no such volume");
    if (args[0] === "volume" && args[1] === "create") {
      if (this.volumes.has(args.at(-1)!)) return fail("volume already exists");
      this.volumes.add(args.at(-1)!);
      return ok();
    }
    if (args[0] === "logs" || args[0] === "pull" || args[0] === "build") return ok();
    return fail(`unexpected: ${args.join(" ")}`);
  }

  start(args: readonly string[]): EngineProcess {
    this.calls.push([...args]);
    if (args[0] === "save") {
      const { layout } = this.images.get(args.at(-1)!)!;
      return spawned("tar", ["--create", "--file=-", "--directory", layout, "."], {});
    }
    if (args[0] === "exec" && args.at(-1) === `${HELPER_HOST_DIR}/client.js`) {
      const socketPath = this.containers.get(args[2])?.socketPath ?? "/nowhere.sock";
      return spawned(process.execPath, [path.join(here, "../host/client.ts")], { APEX_BOXLITE_SOCKET: socketPath });
    }
    throw new Error(`unexpected: ${args.join(" ")}`);
  }

  async #helper(labels: string[], env: string[]): Promise<string> {
    const id = `helper-${++this.#counter}`;
    const config = JSON.parse(env.find((entry) => entry.startsWith(HELPER_CONFIG_ENV))!.slice(HELPER_CONFIG_ENV.length + 1));
    const log = (...args: unknown[]) => void this.logs.push(args.map(String).join(" "));
    const home = path.join(this.volume, "boxlite");
    this.boxlite ??= new FakeBoxlite(home);
    const boxes = new Boxes({ boxlite: this.boxlite, runtime: config.runtime, allowNet: ["1.1.1.0/24"], guestDirectory, cpuLimits: true, log });
    const services = {
      boxes,
      sessions: await SessionFiles.open(path.join(this.volume, "sessions"), log),
      images: await ImageCache.open({
        root: path.join(this.volume, "images"),
        boxliteHome: home,
        tryOut: (directory, signal) => boxes.probe(directory, signal),
        log,
      }),
    };
    const socketPath = path.join(mkdtempSync(path.join(tmpdir(), "apex-sock-")), "s");
    const server = await startDaemon({
      socketPath,
      services: this.problem ? { problem: this.problem } : services,
      graceMs: this.graceMs,
      onAbandoned: () => void this.crash(id),
      log,
    });
    const sockets = new Set<Socket>();
    server.on("connection", (socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
    });
    this.containers.set(id, { id, labels, config, server, sockets, socketPath });
    return id;
  }

  /** The container ends at once, with everything in it. */
  async crash(id: string) {
    const container = this.containers.get(id);
    if (!container) return;
    this.containers.delete(id);
    for (const { kill } of [...this.boxlite.live.values()]) kill();
    container.server.close();
    for (const socket of container.sockets) socket.destroy();
  }
}

function spawned(command: string, args: string[], env: Record<string, string>): EngineProcess {
  const child = spawn(command, args, { stdio: "pipe", env: { PATH: process.env.PATH, ...env } });
  return {
    stdin: child.stdin,
    stdout: child.stdout,
    stderr: child.stderr,
    exited: new Promise((resolve) => child.on("close", (code, signal) => resolve({ code, signal }))),
    kill: () => void child.kill("SIGKILL"),
  };
}

export function fakeParts(engine: FakeEngine): ContainerParts {
  return {
    helper: async () => ({ args: [], relay: { url: "http://server.test" }, runtime: RUNTIME }),
    prepareImage: async (request, _hooks, signal) => {
      signal.throwIfAborted();
      const reference = request.kind === "registry" ? request.image : `built:${request.id}`;
      if (!engine.images.has(reference)) throw new Error(`There is no image ${reference}.`);
      return { reference, release: async () => {} };
    },
  };
}

export type World = Awaited<ReturnType<typeof world>>;

/** An engine and a way to make providers on it. `end` closes them all. */
export async function world() {
  const directory = mkdtempSync(path.join(tmpdir(), "apex-boxlite-"));
  const engine = new FakeEngine(directory);
  const lines: string[] = [];
  const workerId = `worker-${path.basename(directory)}`;
  const closing: (() => Promise<void>)[] = [];
  const provider = async (settings: Partial<WorkerSettings> = {}, env: EngineProviderOptions["env"] = {}) => {
    const made = await connectProvider(
      {
        engine,
        installId: "install",
        workerId,
        apexImage: "apexbuild:test",
        settings: { ...defaultWorkerSettings("server"), sandbox: true, cpus: 1, ...settings },
        backendUrl: "http://server.test",
        env,
        log: (...args) => void lines.push(args.map(String).join(" ")),
      },
      fakeParts(engine),
      { restartDelaysMs: [20], readyTimeoutMs: 20_000 },
    );
    closing.push(() => made.close!());
    return made;
  };
  return {
    directory,
    engine,
    lines,
    workerId,
    provider,
    end: async () => {
      for (const close of closing) await close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

let runs = 0;
export function spec(mode: string, more: Partial<SandboxSpec> = {}): SandboxSpec {
  const runId = `run-${++runs}`;
  return {
    runId,
    attempt: 1,
    owner: "worker",
    runToken: "s3cret-run-token",
    timeoutMs: 60_000,
    ...more,
    env: { APEX_RUN_ID: runId, APEX_BACKEND_URL: "http://server.test", APEX_FAKE_RUNNER_MODE: mode, ...more.env },
  };
}

export const session = (id: string) => ({ session: { id, kind: "chat" as never } });
export const never = () => new AbortController().signal;
export const read = (file: string) => readFile(file, "utf8");
/** The daemon and the tools it uses are for Linux only. */
export const skip = process.platform === "linux" ? false : "only on Linux";
