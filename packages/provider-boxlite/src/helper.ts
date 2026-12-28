// The helper container: one per worker and engine, however many providers use
// it. A change of settings makes a new provider while the old one still has
// runs; both work with the same helper, because BoxLite allows one process per
// home directory and nothing in the helper depends on the settings.
import {
  claimSandboxVolumes, containerLabels, createVolume, type HelperContext, isPodman, ownContainers, prefixOf, removeContainer, removeForSure,
  runHelper, SANDBOX_FILES_MOUNT, sandboxCopiesVolume, sandboxVolumes, uniqueName, volumeLabels,
} from "@apex/provider-container";
import { EngineError } from "@apex/provider/engine";

import type { HelperParts } from "./parts.ts";
import {
  HELPER_CONFIG_ENV,
  HELPER_COPIES,
  HELPER_HOST_DIR,
  HELPER_VOLUME,
  type HelperConfig,
  type HelperRequest,
  type HelperResults,
} from "./protocol.ts";
import { HelperGone, type RequestOptions, sendRequest } from "./request.ts";

const CREATE_TIMEOUT_MS = 5 * 60_000;
/** BoxLite unpacks its programs and cleans up at the start. */
const READY_TIMEOUT_MS = 120_000;
const RESTART_DELAYS_MS = [1_000, 5_000, 15_000, 60_000];

export type HelperOptions = HelperContext & {
  /** Made by the first provider that needs the helper, and closed with it. */
  parts: () => HelperParts;
  /** The end of an earlier helper of this process. */
  after?: Promise<unknown>;
  /** Tests make it short. */
  readyTimeoutMs?: number;
  restartDelaysMs?: readonly number[];
};

type Attached = { container: string; gone: Promise<void>; detach: AbortController };

export class Helper {
  readonly #options: HelperOptions;
  /** The default image of each provider that uses this helper: none may delete another's. */
  readonly defaultImages = new Map<object, string>();
  readonly #parts: HelperParts;
  #current: Promise<Attached> | null = null;
  #up: string | null = null;
  readonly #closed = new AbortController();
  #restart: NodeJS.Timeout | undefined;
  /** Gives the volumes back. They are the helper's from its first start. */
  #unclaim: (() => void) | undefined;
  /** Containers that the engine hasn't removed yet. They may still use the volumes. */
  readonly #leaving = new Set<Promise<void>>();

  constructor(options: HelperOptions) {
    this.#options = options;
    this.#parts = options.parts();
  }

  /** Start it unless it runs. Rejects with a message for a person. */
  async ready(): Promise<string> {
    if (this.#closed.signal.aborted) throw new Error("The sandbox helper was closed.");
    this.#current ??= this.#start().catch((error) => {
      this.#current = null;
      throw error;
    });
    return (await this.#current).container;
  }

  async request<T extends HelperRequest>(request: T, options: Pick<RequestOptions, "payload" | "signal" | "onEvent"> = {}): Promise<HelperResults[T["type"]]> {
    const container = await this.ready();
    return sendRequest(request, { ...options, engine: this.#options.engine, container });
  }

  /** The same, but never starts the helper: for what is asked every minute and can wait. */
  async requestIfUp<T extends HelperRequest>(request: T, options: Pick<RequestOptions, "signal"> = {}): Promise<HelperResults[T["type"]]> {
    if (!this.#up) throw new HelperGone("The sandbox helper isn't running.");
    return sendRequest(request, { ...options, engine: this.#options.engine, container: this.#up });
  }

  /** Remove the container, also one that is just starting. The volumes stay, with the images and the sessions' files. */
  async close(): Promise<void> {
    this.#closed.abort();
    clearTimeout(this.#restart);
    const current = await this.#current?.catch(() => null);
    this.#up = null;
    current?.detach.abort();
    if (current) await this.#remove(current.container);
    void Promise.all(this.#leaving).then(() => this.#unclaim?.());
    await this.#parts.close();
  }

  /** Resolves after the first tries; the volumes are kept until it is really gone. */
  async #remove(container: string): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<void>();
    this.#leaving.add(promise);
    void promise.then(() => this.#leaving.delete(promise));
    await removeForSure(this.#options.engine, container, this.#options.log, resolve);
  }

  async #start(): Promise<Attached> {
    const { engine, owner, after, log } = this.#options;
    const { signal } = this.#closed;
    await after?.catch(() => {});
    this.#unclaim ??= await claimSandboxVolumes(owner);
    // Always a new one. A predecessor's is of another version or lost its
    // worker, and this worker doesn't take over runs.
    for (const { id } of await ownContainers(engine, owner, "sandbox-helper")) await removeContainer(engine, id);

    const { image, args, relay, runtime } = await this.#parts.setup(signal);
    const config: HelperConfig = { relay, runtime, deny: await this.#machineAddresses(image, signal) };
    const volumes = sandboxVolumes(owner);
    await createVolume(engine, owner, volumes.home, volumeLabels("sandbox-home"));
    await createVolume(engine, owner, volumes.files, volumeLabels("sandbox-files"));
    const copies = sandboxCopiesVolume(owner);
    await createVolume(engine, owner, copies, volumeLabels("repository"));
    signal.throwIfAborted();
    const container = uniqueName(owner, "sandboxes");
    try {
      // Neither is interrupted: a client that is killed can leave a container
      // behind that nobody knows of.
      await engine.run([
        "create",
        "--name", container,
        "--pull", "never",
        ...containerLabels(owner, "sandbox-helper"),
        // BoxLite needs KVM, user namespaces for its jail, and cgroups. Agents
        // are in the VMs, not in here.
        "--privileged",
        "--device", "/dev/kvm",
        "--user", "0:0",
        "--cgroupns", "private",
        // Each box takes many files and threads.
        "--pids-limit", "-1",
        // A rootless engine can't raise it, and gives what its user may have.
        ...(engine.rootless ? [] : ["--ulimit", "nofile=1048576:1048576"]),
        "--volume", `${volumes.home}:${HELPER_VOLUME}`,
        "--volume", `${volumes.files}:${SANDBOX_FILES_MOUNT}`,
        // Short containers without privileges write to it, never this one.
        "--volume", `${copies}:${HELPER_COPIES}:ro,nocopy`,
        "--env", `${HELPER_CONFIG_ENV}=${JSON.stringify(config)}`,
        "--workdir", "/",
        "--no-healthcheck",
        // It lives as long as the worker.
        "--log-driver", "json-file",
        "--log-opt", "max-size=10m",
        ...args,
        // tini collects the processes a box leaves behind.
        "--entrypoint", "tini",
        image,
        "--", "node", `${HELPER_HOST_DIR}/daemon.js`,
      ], { timeoutMs: CREATE_TIMEOUT_MS });
      await engine.run(["start", container], { timeoutMs: CREATE_TIMEOUT_MS });
    } catch (error) {
      await this.#remove(container);
      throw new Error(explainStart(error, isPodman(engine)));
    }

    try {
      return await this.#attach(container);
    } catch (error) {
      if (!signal.aborted) {
        const { stdout, stderr } = await engine.run(["logs", "--tail", "50", container]).catch(() => ({ stdout: "", stderr: "" }));
        const said = `${stdout}${stderr}`.trim();
        if (said) log(`The sandbox helper said:\n${said}`);
      }
      await this.#remove(container);
      throw error;
    }
  }

  /** Wait until it answers, then stay connected: that is how each side knows of the other. */
  async #attach(container: string): Promise<Attached> {
    const { engine, readyTimeoutMs = READY_TIMEOUT_MS } = this.#options;
    const stop = this.#closed.signal;
    const deadline = Date.now() + readyTimeoutMs;
    for (;;) {
      const left = deadline - Date.now();
      try {
        const signal = AbortSignal.any([stop, AbortSignal.timeout(Math.max(1, left))]);
        const { problem } = await sendRequest({ type: "health" }, { engine, container, signal });
        if (problem) throw new Error(problem);
        break;
      } catch (error) {
        stop.throwIfAborted();
        if (!(error instanceof HelperGone)) throw error;
        const { stdout } = await engine.run(["container", "inspect", "--format", "{{.State.Running}}", container]).catch(() => ({ stdout: "false" }));
        if (stdout.trim() !== "true") throw new Error("The sandbox helper stopped while it was starting.");
        if (left <= 0) throw new Error("The sandbox helper didn't start in time.");
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }
    const detach = new AbortController();
    const gone = sendRequest({ type: "attach" }, { engine, container, signal: detach.signal }).then(
      () => {},
      () => {},
    );
    const attached = { container, gone, detach };
    this.#up = container;
    void gone.then(() => this.#lost(attached));
    return attached;
  }

  /** It crashed, or somebody removed it. Its boxes went with it; the next runs get a new one. */
  #lost({ container, detach }: Attached) {
    if (this.#closed.signal.aborted || detach.signal.aborted) return;
    void this.#remove(container);
    this.#current = null;
    this.#up = null;
    const { log, restartDelaysMs = RESTART_DELAYS_MS } = this.#options;
    log("The sandbox helper stopped. Starting it again.");
    const again = (attempt: number) => {
      const delay = restartDelaysMs[Math.min(attempt, restartDelaysMs.length - 1)];
      this.#restart = setTimeout(() => {
        // A run that needs it may have started it meanwhile; then this is nothing.
        this.ready().catch((error) => {
          if (this.#closed.signal.aborted) return;
          log(`The sandbox helper couldn't be started: ${error.message}`);
          again(attempt + 1);
        });
      }, delay);
      this.#restart.unref();
    };
    again(0);
  }

  /** The machine's own addresses, of which the helper sees none: a public one must be blocked like a private one. */
  async #machineAddresses(image: string, signal: AbortSignal): Promise<string[]> {
    const script =
      "console.log(Object.values(os.networkInterfaces()).flat().filter((a) => a.family === 'IPv4').map((a) => a.address).join(' '))";
    try {
      const { stdout } = await runHelper(this.#options, { image, entrypoint: "node", args: ["-e", script], network: "host", signal });
      return stdout.split(/\s+/).filter((address) => /^\d+(\.\d+){3}$/.test(address));
    } catch (error) {
      signal.throwIfAborted();
      // Not without them: a sandbox could then reach this machine.
      throw new Error(`The machine's network addresses couldn't be found out: ${lastLine(error)}`);
    }
  }
}

function lastLine(error: unknown): string {
  const text = error instanceof EngineError && error.stderr.trim() ? error.stderr : (error as Error).message;
  return text.trim().split("\n").at(-1)!.slice(0, 250);
}

/** What stops the helper, in words a person can act on. */
function explainStart(error: unknown, podman: boolean): string {
  const said = error instanceof EngineError ? error.stderr : "";
  if (/\/dev\/kvm/.test(said)) {
    return (
      "This machine has no /dev/kvm, which sandboxes need. Turn on virtualization in its firmware, or nested " +
      "virtualization if it is a virtual machine itself. Or turn the sandbox off."
    );
  }
  if (/privileged/i.test(said)) {
    return `${podman ? "Podman" : "Docker"} doesn't allow a privileged container here, which the sandbox helper has to be: ${lastLine(error)}`;
  }
  return `The sandbox helper couldn't be started: ${lastLine(error)}`;
}

const shared = new Map<string, { helper: Helper; users: number }>();
const closing = new Map<string, Promise<void>>();

/** The worker's helper, made by the first provider that asks and removed by the last that lets go. */
export function shareHelper(options: HelperOptions): { helper: Helper; release(): Promise<void> } {
  // Podman is the same one through its own command and through Docker's.
  const key = `${isPodman(options.engine) ? "podman" : "docker"}/${prefixOf(options.owner)}`;
  let entry = shared.get(key);
  if (!entry) shared.set(key, (entry = { helper: new Helper({ ...options, after: closing.get(key) }), users: 0 }));
  entry.users++;
  const used = entry;
  let released: Promise<void> | undefined;
  return {
    helper: used.helper,
    release: () =>
      (released ??= (async () => {
        if (--used.users) return;
        shared.delete(key);
        const end = used.helper.close();
        closing.set(key, end);
        await end.finally(() => {
          if (closing.get(key) === end) closing.delete(key);
        });
      })()),
  };
}
