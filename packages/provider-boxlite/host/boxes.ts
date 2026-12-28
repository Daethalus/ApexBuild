// A run's box, from its files to its end.
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { availableParallelism, tmpdir } from "node:os";
import path from "node:path";

import { BOX_COPIES, BOX_SHARED, type BoxExit, type BoxRuntime, type HelperEvent, readLines, type RunRequest } from "../src/protocol.ts";
import type { Box, BoxExec, BoxliteClient } from "./boxlite.ts";
import { messageOf } from "./files.ts";
import type { ImageCache } from "./images.ts";
import { RELAY_ADDRESS, RELAY_URL } from "./network.ts";
import type { SessionFiles } from "./session-files.ts";
import { type SharedPart, shareParts } from "./shared.ts";

/** In the box. The working directory alone is the session's; the others go with the box. */
const WORKSPACE = "/workspace";
const HOME = "/root";
/** Not `/tmp`: BoxLite keeps that in the box's memory. */
const TEMP = "/var/tmp/apex";
/** Our two scripts. */
const GUEST = `${BOX_SHARED}/box`;
/** Each box's shared directory is made here. */
const SHARED_ROOT = "/run/apex-boxes";
const REPOSITORY_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

const BOOT_TIMEOUT_MS = 120_000;
const CHECK_INTERVAL_MS = 5_000;
/** The box ends itself this long after the run's time, should the helper not have. */
const HOLD_GRACE_S = 60;
const PROBE_CPUS = 1;
const PROBE_MEMORY_MIB = 1024;

export type BoxesOptions = {
  boxlite: BoxliteClient;
  runtime: BoxRuntime;
  allowNet: readonly string[];
  /** Where `hold.mjs` and `launch.mjs` are, and an init for the box if the image has one. */
  guestDirectory: string;
  /** Where the copies of repositories are. */
  copiesDirectory: string;
  /** Whether a part of a CPU can be given (./cgroup.ts). */
  cpuLimits: boolean;
  /** Tests can't mount. */
  share?: typeof shareParts;
  log(...args: unknown[]): void;
};

export class Boxes {
  readonly #options: BoxesOptions;
  readonly #running = new Map<string, { abort: AbortController; done: Promise<unknown> }>();
  #probes = 0;

  constructor(options: BoxesOptions) {
    this.#options = options;
  }

  get size() {
    return this.#running.size;
  }

  /** End a box and wait until it is gone. */
  async destroy(name: string): Promise<void> {
    const box = this.#running.get(name);
    box?.abort.abort();
    await box?.done.catch(() => {});
  }

  async destroyAll(): Promise<void> {
    await Promise.all([...this.#running.keys()].map((name) => this.destroy(name)));
  }

  /**
   * Resolves when the box has ended and is gone. Rejects when the runner never
   * started. `signal` ends it.
   */
  run(
    request: RunRequest,
    { images, sessions, signal, send }: { images: ImageCache; sessions: SessionFiles; signal: AbortSignal; send(event: HelperEvent): Promise<void> },
  ): Promise<BoxExit> {
    if (!/^[a-z0-9][a-z0-9-]{0,100}$/.test(request.box)) return Promise.reject(new Error("That isn't a box's name."));
    if (this.#running.has(request.box)) return Promise.reject(new Error("This run has a box already."));
    return this.#track(request.box, signal, async (ended, hold) => {
      const image = images.hold(request.image);
      hold(image.release);
      let workspace: string | undefined;
      if (request.sessionId !== undefined) {
        const progress = (text: string) => void send({ type: "progress", text });
        const files = await sessions.acquire(request.sessionId, ended, progress);
        hold(files.release);
        workspace = files.directory;
      }
      const copies = (request.repositories ?? [])
        .filter((id) => REPOSITORY_ID.test(id))
        .map((id) => ({ host: path.join(this.#options.copiesDirectory, id), at: path.posix.relative(BOX_SHARED, `${BOX_COPIES}/${id}`) }))
        .filter(({ host }) => existsSync(host));
      const box = await this.#boot(
        { name: request.box, imageDirectory: image.directory, cpus: request.cpus, memoryMib: request.memoryMib, workspace, copies, seconds: request.timeoutMs / 1000 },
        ended,
        hold,
      );
      return this.#runner(box, request, ended, send);
    });
  }

  /**
   * Boot a box and check that Node runs in it. Also makes BoxLite convert the
   * image. The box gets as many directories as a run's: with more than its VM
   * can have it wouldn't start, and the first run would find that out.
   */
  probe(imageDirectory: string, signal: AbortSignal): Promise<void> {
    const name = `probe-${++this.#probes}`;
    return this.#track(name, signal, async (ended, hold) => {
      const workspace = await mkdtemp(path.join(tmpdir(), "apex-probe-"));
      hold(() => rm(workspace, { recursive: true, force: true }));
      const box = await this.#boot(
        { name, imageDirectory, cpus: PROBE_CPUS, memoryMib: PROBE_MEMORY_MIB, workspace, copies: [], seconds: BOOT_TIMEOUT_MS / 1000 },
        ended,
        hold,
        // The first box of an image waits for its conversion, which takes minutes for a large one.
        30 * 60_000,
      );
      const exec = await box.exec(this.#options.runtime.node, ["--version"], "");
      const { code, message } = await within(exec.exited, 60_000, ended, "Node didn't answer in the sandbox.");
      if (code !== 0) {
        throw new Error(`Node can't run in it. The image has to be Linux with glibc and libstdc++, not Alpine${message ? ` (${message})` : ""}.`);
      }
    });
  }

  /**
   * Run `work` as the box `name`. What it holds (the box, its files, its image)
   * is let go in reverse order at the end, and only then is it over.
   */
  #track<T>(name: string, signal: AbortSignal, work: (ended: AbortSignal, hold: (release: () => unknown) => void) => Promise<T>): Promise<T> {
    const abort = new AbortController();
    const held: (() => unknown)[] = [];
    const done = (async () => {
      // First it is in the list below: `work` may be over before it waits for anything.
      await Promise.resolve();
      try {
        const ended = AbortSignal.any([signal, abort.signal]);
        ended.throwIfAborted();
        return await work(ended, (release) => held.push(release));
      } finally {
        // Until its VM is gone its files stay held. So one failure stops this.
        for (const release of held.reverse()) await release();
        this.#running.delete(name);
      }
    })();
    this.#running.set(name, { abort, done });
    return done;
  }

  async #boot(
    options: { name: string; imageDirectory: string; cpus: number; memoryMib: number; seconds: number; workspace?: string; copies: SharedPart[] },
    ended: AbortSignal,
    hold: (release: () => unknown) => void,
    timeoutMs = BOOT_TIMEOUT_MS,
  ): Promise<Box> {
    const { boxlite, runtime, allowNet, guestDirectory, cpuLimits, share = shareParts, log } = this.#options;
    // More than there are would only make them wait for each other.
    const cpus = Math.min(options.cpus, availableParallelism());
    // The hold process doesn't collect orphans, which agents' commands leave.
    const init = existsSync(path.join(guestDirectory, "init")) ? [`${GUEST}/init`, "--"] : [];
    const shared = await share(
      SHARED_ROOT,
      options.name,
      [
        { host: guestDirectory, at: path.posix.relative(BOX_SHARED, GUEST) },
        ...runtime.mounts.map(({ host, guest }) => ({ host, at: path.posix.relative(BOX_SHARED, guest) })),
        ...options.copies,
      ],
      log,
    );
    hold(shared.release);
    ended.throwIfAborted();
    const starting = boxlite.start({
      name: options.name,
      imageDirectory: options.imageDirectory,
      command: [...init, runtime.node, `${GUEST}/hold.mjs`, String(Math.ceil(options.seconds) + HOLD_GRACE_S + timeoutMs / 1000)],
      cpus: cpuLimits ? Math.max(0.125, Math.round(cpus * 1000) / 1000) : Math.max(1, Math.ceil(cpus)),
      memoryMib: options.memoryMib,
      // No more than these two: see ./shared.ts.
      mounts: [
        { host: shared.directory, guest: BOX_SHARED, readOnly: true },
        ...(options.workspace !== undefined ? [{ host: options.workspace, guest: WORKSPACE, readOnly: false }] : []),
      ],
      allowNet,
    });
    // BoxLite can't be told to stop starting. So this waits for it even when
    // nobody wants the box any more, and only then takes it down.
    hold(async () => {
      const box = await starting.catch(() => null);
      for (let attempt = 1; box; attempt++) {
        try {
          return await box.destroy();
        } catch (error) {
          log(`Couldn't end the box ${options.name}: ${messageOf(error)}`);
          if (attempt === 3) throw new Error("The sandbox couldn't be ended.");
          await new Promise((resolve) => setTimeout(resolve, 1_000));
        }
      }
    });
    return within(starting, timeoutMs, ended, "The sandbox didn't start in time.");
  }

  async #runner(box: Box, request: RunRequest, ended: AbortSignal, send: (event: HelperEvent) => Promise<void>): Promise<BoxExit> {
    const { runtime } = this.#options;
    const input = {
      command: [runtime.node, runtime.runner],
      cwd: WORKSPACE,
      home: HOME,
      tmp: TEMP,
      token: request.token,
      certificates: runtime.certificates,
      ...(request.extraCa && { extraCa: request.extraCa }),
      env: {
        ...request.env,
        ...runtime.env,
        HOME,
        USER: "root",
        LOGNAME: "root",
        TMPDIR: TEMP,
        TMP: TEMP,
        TEMP,
        APEX_AGENT_WORKDIR: WORKSPACE,
        APEX_BACKEND_URL: RELAY_URL,
        APEX_RUN_TOKEN_STDIN: "1",
        // A proxy for the internet doesn't know the relay.
        NO_PROXY: [RELAY_ADDRESS, "localhost", "127.0.0.1", request.env.NO_PROXY].filter(Boolean).join(","),
        // The files' owner is always root: BoxLite's jail knows no other user (docs/runtimes.md §6).
        TAR_OPTIONS: "--no-same-owner",
      },
    };
    const launcher = await within(
      box.exec(runtime.node, [`${GUEST}/launch.mjs`], `${JSON.stringify(input)}\n`),
      BOOT_TIMEOUT_MS,
      ended,
      "The runner didn't start in time.",
    );

    let started!: () => void;
    const begun = new Promise<void>((resolve) => (started = resolve));
    const running = this.#follow(launcher, send, started);
    // It may end before anybody waits for it.
    running.catch(() => {});
    // Before the start its end is the answer: why it couldn't start.
    const early = await within(Promise.race([begun, running]), BOOT_TIMEOUT_MS, ended, "The runner didn't start in time.");
    if (early?.cause === "vm") throw new Error(`The sandbox ended before the runner started${early.detail ? ` (${early.detail})` : ""}.`);
    await send({ type: "started" });
    if (early) return early;

    const none = { code: null, signal: null };
    let timers: NodeJS.Timeout[] = [];
    try {
      return await Promise.race<BoxExit>([
        running,
        new Promise((resolve) => {
          timers = [
            setTimeout(() => resolve({ cause: "deadline", ...none }), Math.min(request.timeoutMs, 2 ** 31 - 1)),
            // The connection to a VM that is gone doesn't always break.
            setInterval(async () => {
              if (!(await box.running().catch(() => false))) resolve({ cause: "vm", ...none });
            }, CHECK_INTERVAL_MS),
          ];
          const destroyed = () => resolve({ cause: "destroyed", ...none });
          if (ended.aborted) destroyed();
          else ended.addEventListener("abort", destroyed, { once: true });
        }),
      ]);
    } finally {
      for (const timer of timers) clearTimeout(timer);
    }
  }

  /** Pass on what the launcher says, until the runner or the VM has ended. */
  async #follow(launcher: BoxExec, send: (event: HelperEvent) => Promise<void>, started: () => void): Promise<BoxExit> {
    const vm = (detail?: string): BoxExit => ({ cause: "vm", code: null, signal: null, ...(detail && { detail }) });
    let complaint = "";
    void (async () => {
      // Its own stderr: Node saying why the launcher itself didn't run.
      for await (const text of launcher.stderr) complaint = (complaint + text).slice(-1_000);
    })().catch(() => {});
    try {
      for await (const line of readLines(launcher.stdout)) {
        const said = parse(line);
        if (said.started) started();
        else if (typeof said.text === "string") {
          await send({ type: "output", stream: said.stream === "stderr" ? "stderr" : "stdout", text: said.text });
        } else if (typeof said.error === "string") throw new LaunchError(said.error);
        else if (typeof said.exit === "object" && said.exit !== null) {
          const { code, signal, oom } = said.exit as Record<string, unknown>;
          const failed = code !== 0;
          return {
            cause: failed && oom === true ? "memory" : "runner",
            code: typeof code === "number" ? code : null,
            signal: typeof signal === "string" ? signal : null,
          };
        }
      }
      // The launcher ended without a word: it was killed, or the VM is gone.
      const { message } = await launcher.exited;
      return vm(message ?? complaint.trim().split("\n").at(-1));
    } catch (error) {
      if (error instanceof LaunchError) throw error;
      return vm(messageOf(error));
    }
  }
}

class LaunchError extends Error {}

function parse(line: string): Record<string, unknown> {
  try {
    const value = JSON.parse(line);
    return typeof value === "object" && value !== null ? value : {};
  } catch {
    return {};
  }
}

/** Wait for `work`, but not longer than `timeoutMs` or until `signal`. The work itself goes on. */
async function within<T>(work: Promise<T>, timeoutMs: number, signal: AbortSignal, message: string): Promise<T> {
  work.catch(() => {});
  const stop = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), timeoutMs);
        if (signal.aborted) reject(new Error("The sandbox was ended before it had started."));
        signal.addEventListener("abort", () => reject(new Error("The sandbox was ended before it had started.")), { signal: stop.signal });
      }),
    ]);
  } finally {
    clearTimeout(timer);
    stop.abort();
  }
}
