// What the tests run against: the real providers, client command and daemon.
// Fake are only BoxLite, whose "box" is a local process, and the engine.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import type { Server as HttpServer } from "node:http";
import type { AddressInfo, Server, Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { zstdCompressSync } from "node:zlib";

import { defaultWorkerSettings, type WorkerSettings } from "@apex/protocol/worker-settings";
import type { SandboxProvider, SandboxSpec } from "@apex/provider";
import type { EngineProcess, EngineProviderOptions } from "@apex/provider/engine";
import { killTree } from "@apex/provider-local";

import { Boxes } from "../host/boxes.ts";
import type { Box, BoxliteClient, BoxOptions } from "../host/boxlite.ts";
import { ImageCache } from "../host/images.ts";
import { startRelay } from "../host/relay.ts";
import { startDaemon } from "../host/server.ts";
import { SessionFiles } from "../host/session-files.ts";
import type { shareParts } from "../host/shared.ts";
import { createContainerProvider } from "../../provider-container/src/provider.ts";
import { FakeEngine as ContainerFake, type FakeContainer, type Result } from "../../provider-container/tests/fake-engine.ts";
import { HELPER_CONFIG_ENV, HELPER_HOST_DIR, type HelperConfig } from "../src/protocol.ts";
import { createBoxliteProvider } from "../src/provider.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const guestDirectory = path.join(here, "../guest");
const FIXTURE = path.join(here, "fixtures/runner.ts");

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
  /** The helper's relay, for a runner in the mode `relay`. */
  relayUrl = "";
  /** Has a `sync` that does nothing: on a busy disk the real one takes minutes. */
  path = process.env.PATH;
  readonly home: string;

  constructor(home: string) {
    this.home = home;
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
    const disks = path.join(this.home, "images/disk-images");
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
        sent.env.APEX_TEST_RELAY = this.relayUrl;
        const child = spawn(process.execPath, [path.join(guestDirectory, "launch.mjs")], {
          stdio: "pipe",
          env: { PATH: this.path },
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

/** The parts of a box's shared directory, as links: tests can't mount. */
export const shareForTests: typeof shareParts = async (_root, name, parts) => {
  const directory = mkdtempSync(path.join(tmpdir(), `apex-shared-${name}-`));
  for (const { host, at } of parts) {
    mkdirSync(path.dirname(path.join(directory, at)), { recursive: true });
    symlinkSync(host, path.join(directory, at));
  }
  return { directory, release: () => rm(directory, { recursive: true, force: true }) };
};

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

type Helper = { config: HelperConfig; server: Server; relay: HttpServer; sockets: Set<Socket>; socketPath: string };

/** provider-container's fake, with the daemon in this process where a real engine has BoxLite's helper. */
export class FakeEngine extends ContainerFake {
  /** By the container's name. */
  readonly helpers = new Map<string, Helper>();
  /** What `save` gives for an image, by id. Any other is made of its id. */
  readonly layouts = new Map<string, string>();
  readonly logs: string[] = [];
  boxlite!: FakeBoxlite;
  refuse: string | null = null;
  problem: string | null = null;
  graceMs: number | undefined;

  constructor(name: "docker" | "podman" = "docker") {
    super(name);
    this.addApexImage("apexbuild:test");
    this.programs.set("/app/boxlite/session-files-command.js", path.join(here, "../host/session-files-command.ts"));
    this.onStart = (container) => this.standIn(container);
  }

  /** For tests that have an `onStart` of their own. */
  standIn(container: FakeContainer): Promise<Result> | Result | undefined {
    if (container.args[0] === "-e") return { code: 0, stdout: "203.0.113.7 172.17.0.1\n" };
    if (container.entrypoint !== "tini") return undefined;
    return this.refuse ? { code: 1, stderr: `${this.refuse}\n` } : this.#helper(container);
  }

  count = (...start: string[]) => this.calls.filter((call) => start.every((word, index) => call[index] === word)).length;
  get helperContainers() {
    return this.withRole("sandbox-helper");
  }
  /** The directory of a volume, by the end of its name. */
  place(end: string): string {
    const found = [...this.volumes].find(([name]) => name.endsWith(end));
    if (!found) throw new Error(`There is no volume ${end}.`);
    return found[1].dir;
  }
  get home() {
    return this.place("-sandbox-home");
  }

  /** An image to pull or build, with what is in it. */
  offer(reference: string, id: string, options: Parameters<typeof imageTar>[1] = {}) {
    this.registry.set(reference, { id });
    this.layouts.set(id, imageTar(this.dir, options));
  }

  override start(args: readonly string[]): EngineProcess {
    if (args[0] === "save") {
      this.calls.push([...args]);
      const { id } = this.findImage(args.at(-1)!)!;
      if (!this.layouts.has(id)) this.layouts.set(id, imageTar(this.dir, { text: id }));
      return spawned("tar", ["--create", "--file=-", "--directory", this.layouts.get(id)!, "."], {});
    }
    if (args[0] === "exec" && args.at(-1) === `${HELPER_HOST_DIR}/client.js`) {
      this.calls.push([...args]);
      const socketPath = this.helpers.get(args[2])?.socketPath ?? "/nowhere.sock";
      return spawned(process.execPath, [path.join(here, "../host/client.ts")], { APEX_BOXLITE_SOCKET: socketPath });
    }
    return super.start(args);
  }

  async #helper(container: FakeContainer): Promise<Result> {
    const env = container.flags.get("--env")!;
    const config = JSON.parse(env.find((entry) => entry.startsWith(HELPER_CONFIG_ENV))!.slice(HELPER_CONFIG_ENV.length + 1)) as HelperConfig;
    const mounted = (target: string) => {
      const { source, volume } = container.mounts.find((mount) => mount.target === target)!;
      return volume ? this.volumes.get(source)!.dir : source;
    };
    const log = (...args: unknown[]) => void this.logs.push(args.map(String).join(" "));
    const volume = mounted("/boxlite");
    const home = path.join(volume, "boxlite");
    if (this.boxlite?.home !== home) this.boxlite = new FakeBoxlite(home);
    const { boxlite } = this;
    boxlite.path = `${this.dir}/bin:${process.env.PATH}`;
    const relay = await startRelay(path.join(mounted("/run/apex"), path.basename(config.relay)), 0, log);
    boxlite.relayUrl = `http://127.0.0.1:${(relay.address() as AddressInfo).port}`;
    const boxes = new Boxes({ boxlite, runtime: config.runtime, allowNet: ["1.1.1.0/24"], guestDirectory, copiesDirectory: mounted("/run/apex-repositories"), cpuLimits: true, share: shareForTests, log });
    const services = {
      boxes,
      sessions: await SessionFiles.open(mounted("/boxlite/sessions"), log),
      images: await ImageCache.open({
        root: path.join(volume, "images"),
        boxliteHome: home,
        tryOut: (directory, signal) => boxes.probe(directory, signal),
        log,
      }),
    };
    const socketPath = path.join(mkdtempSync(path.join(tmpdir(), "apex-sock-")), "s");
    const engine = this;
    const server = await startDaemon({
      socketPath,
      services: this.problem ? { problem: this.problem } : services,
      // Read at every sign of life, so a test can change it on the way.
      get graceMs() {
        return engine.graceMs;
      },
      onAbandoned: () => container.end(0),
      log,
    });
    const sockets = new Set<Socket>();
    server.on("connection", (socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
    });
    this.helpers.set(container.name, { config, server, relay, sockets, socketPath });
    // However it ends, everything in it ends with it.
    await container.ended;
    this.helpers.delete(container.name);
    for (const { kill } of [...boxlite.live.values()]) kill();
    server.close();
    relay.close();
    relay.closeAllConnections();
    for (const socket of sockets) socket.destroy();
    return { code: container.exitCode };
  }

  /** The helper ends at once, without anybody having asked. */
  crash() {
    for (const container of this.helperContainers) container.end(137);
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

/** Not in a container, whatever the tests run in. */
const INTERNALS = { self: { platform: "linux", hostname: "machine", read: async () => "" }, platform: "linux", measureDelayMs: 20 };

export type World = Awaited<ReturnType<typeof world>>;

/** An engine and a way to make providers on it. `end` closes them all. */
export async function world({ backendUrl = "http://server.test", engine = new FakeEngine() }: { backendUrl?: string; engine?: FakeEngine } = {}) {
  const lines: string[] = [];
  const workerId = `worker-${path.basename(engine.dir)}`;
  const closing: (() => Promise<void>)[] = [];
  const options = (settings: Partial<WorkerSettings>, env: EngineProviderOptions["env"], signal?: AbortSignal): EngineProviderOptions => ({
    engine,
    installId: "install",
    workerId,
    apexImage: "apexbuild:test",
    settings: { ...defaultWorkerSettings("server"), sandbox: true, cpus: 1, ...settings },
    backendUrl,
    env,
    log: (...args) => void lines.push(args.map(String).join(" ")),
    ...(signal && { signal }),
  });
  const keep = (made: SandboxProvider) => {
    closing.push(() => made.close!());
    return made;
  };
  const provider = async (settings: Partial<WorkerSettings> = {}, env: EngineProviderOptions["env"] = {}, signal?: AbortSignal) =>
    keep(await createBoxliteProvider(options(settings, env, signal), { ...INTERNALS, restartDelaysMs: [20], readyTimeoutMs: 20_000 }));
  const containers = async (settings: Partial<WorkerSettings> = {}, env: EngineProviderOptions["env"] = {}, signal?: AbortSignal) =>
    keep(await createContainerProvider(options({ sandbox: false, cpus: null, ...settings }, env, signal), { ...INTERNALS, retryMs: 50 }));
  return {
    directory: engine.dir,
    engine,
    lines,
    workerId,
    provider,
    /** The other kind, on the same engine for the same worker. */
    containers,
    end: async () => {
      for (const close of closing) await close();
      await engine.cleanup();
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
