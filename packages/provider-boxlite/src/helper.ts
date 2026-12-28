// The helper container: one per worker and engine, however many providers use
// it. A change of settings makes a new provider while the old one still has
// runs; both work with the same helper, because BoxLite allows one process per
// home directory and nothing in the helper depends on the settings.
import { createHash } from "node:crypto";

import { EngineError, type EngineProviderOptions, INSTALL_LABEL, WORKER_LABEL } from "@apex/provider/engine";

import type { ContainerParts } from "./parts.ts";
import {
  HELPER_CONFIG_ENV,
  HELPER_HOST_DIR,
  HELPER_VOLUME,
  type HelperConfig,
  type HelperRequest,
  type HelperResults,
} from "./protocol.ts";
import { HelperGone, type RequestOptions, sendRequest } from "./request.ts";

/** Marks the helper's container and volume among the others with a worker's labels. */
export const ROLE_LABEL = "build.apex.role";
export const HELPER_ROLE = "sandbox-helper";

const PULL_TIMEOUT_MS = 60 * 60_000;
/** BoxLite unpacks its programs and cleans up at the start. */
const READY_TIMEOUT_MS = 120_000;
const RESTART_DELAYS_MS = [1_000, 5_000, 15_000, 60_000];

export type HelperOptions = Pick<EngineProviderOptions, "engine" | "installId" | "workerId" | "apexImage" | "log"> & {
  parts: ContainerParts;
  /** The end of an earlier helper, whose container has this one's name. */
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
  #current: Promise<Attached> | null = null;
  #up: string | null = null;
  #closed = false;
  #restart: NodeJS.Timeout | undefined;

  constructor(options: HelperOptions) {
    this.#options = options;
  }

  /** What this helper's container and volume are called. */
  get name() {
    // The ids are the server's and may hold what an engine doesn't take in a name.
    const { installId, workerId } = this.#options;
    return `apexbuild-sandboxes-${createHash("sha256").update(`${installId}\n${workerId}`).digest("hex").slice(0, 16)}`;
  }

  /** Start it unless it runs. Rejects with a message for a person. */
  async ready(): Promise<string> {
    if (this.#closed) throw new Error("The sandbox helper was closed.");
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

  get parts() {
    return this.#options.parts;
  }

  /** Remove the container. Its volume stays, with the images and the sessions' files. */
  async close(): Promise<void> {
    this.#closed = true;
    clearTimeout(this.#restart);
    const current = await this.#current?.catch(() => null);
    this.#up = null;
    current?.detach.abort();
    if (current) await this.#options.engine.run(["rm", "--force", current.container]);
    await this.#options.parts.close?.();
  }

  async #start(): Promise<Attached> {
    const { engine, installId, workerId, apexImage, parts, after, log } = this.#options;
    await after?.catch(() => {});
    const labels = [
      `${INSTALL_LABEL}=${installId}`,
      `${WORKER_LABEL}=${workerId}`,
      `${ROLE_LABEL}=${HELPER_ROLE}`,
    ];

    // Always a new one. A predecessor's is of another version or lost its
    // worker, and this worker doesn't take over runs.
    const { stdout: old } = await engine.run(["ps", "--all", "--quiet", ...labels.flatMap((label) => ["--filter", `label=${label}`])]);
    for (const id of old.split(/\s+/).filter(Boolean)) await engine.run(["rm", "--force", id]);

    const found = await engine.run(["image", "inspect", "--format", "{{.Id}}", apexImage]).catch(() => null);
    if (!found) {
      log(`Pulling ${apexImage} for the sandbox helper.`);
      await engine.run(["pull", apexImage], { timeoutMs: PULL_TIMEOUT_MS });
    }
    // Podman, unlike Docker, fails when it exists.
    const volume = await engine.run(["volume", "inspect", this.name]).catch(() => null);
    if (!volume) await engine.run(["volume", "create", ...labels.flatMap((label) => ["--label", label]), this.name]);

    const { args, relay, runtime } = await parts.helper();
    const config: HelperConfig = { relay, runtime, deny: await this.#machineAddresses() };
    let container: string;
    try {
      const { stdout } = await engine.run([
        "run",
        "--detach",
        "--name", this.name,
        ...labels.flatMap((label) => ["--label", label]),
        // BoxLite needs KVM, user namespaces for its jail, and cgroups. Agents
        // are in the VMs, not in here.
        "--privileged",
        "--device", "/dev/kvm",
        "--user", "0:0",
        "--cgroupns", "private",
        // Each box takes many files and threads.
        "--pids-limit", "-1",
        "--ulimit", "nofile=1048576:1048576",
        "--volume", `${this.name}:${HELPER_VOLUME}`,
        "--env", `${HELPER_CONFIG_ENV}=${JSON.stringify(config)}`,
        "--workdir", "/",
        "--no-healthcheck",
        ...args,
        // tini collects the processes a box leaves behind.
        "--entrypoint", "tini",
        apexImage,
        "--", "node", `${HELPER_HOST_DIR}/daemon.js`,
      ], { timeoutMs: 120_000 });
      container = stdout.trim();
    } catch (error) {
      await engine.run(["rm", "--force", this.name]).catch(() => {});
      throw new Error(explainStart(error, engine.name));
    }

    try {
      return await this.#attach(container);
    } catch (error) {
      const { stdout, stderr } = await engine.run(["logs", "--tail", "20", container]).catch(() => ({ stdout: "", stderr: "" }));
      const said = `${stdout}${stderr}`.trim();
      if (said) log(`The sandbox helper said:\n${said}`);
      await engine.run(["rm", "--force", container]).catch(() => {});
      throw error;
    }
  }

  /** Wait until it answers, then stay connected: that is how each side knows of the other. */
  async #attach(container: string): Promise<Attached> {
    const { engine, readyTimeoutMs = READY_TIMEOUT_MS } = this.#options;
    const deadline = Date.now() + readyTimeoutMs;
    for (;;) {
      const left = deadline - Date.now();
      try {
        const signal = AbortSignal.timeout(Math.max(1, left));
        const { problem } = await sendRequest({ type: "health" }, { engine, container, signal });
        if (problem) throw new Error(problem);
        break;
      } catch (error) {
        if (!(error instanceof HelperGone)) throw error;
        const { stdout } = await engine.run(["inspect", "--format", "{{.State.Running}}", container]).catch(() => ({ stdout: "false" }));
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
  #lost({ detach }: Attached) {
    if (this.#closed || detach.signal.aborted) return;
    this.#current = null;
    this.#up = null;
    const { log, restartDelaysMs = RESTART_DELAYS_MS } = this.#options;
    log("The sandbox helper stopped. Starting it again.");
    const again = (attempt: number) => {
      const delay = restartDelaysMs[Math.min(attempt, restartDelaysMs.length - 1)];
      this.#restart = setTimeout(() => {
        // A run that needs it may have started it meanwhile; then this is nothing.
        this.ready().catch((error) => {
          if (this.#closed) return;
          log(`The sandbox helper couldn't be started: ${error.message}`);
          again(attempt + 1);
        });
      }, delay);
      this.#restart.unref();
    };
    again(0);
  }

  /** The machine's own addresses, of which the helper sees none: a public one must be blocked like a private one. */
  async #machineAddresses(): Promise<string[]> {
    const { engine, apexImage } = this.#options;
    const script =
      "console.log(Object.values(os.networkInterfaces()).flat().filter((a) => a.family === 'IPv4').map((a) => a.address).join(' '))";
    try {
      const { stdout } = await engine.run(
        ["run", "--rm", "--network", "host", "--user", "65534:65534", "--no-healthcheck", "--entrypoint", "node", apexImage, "-e", script],
        { timeoutMs: 120_000 },
      );
      return stdout.split(/\s+/).filter((address) => /^\d+(\.\d+){3}$/.test(address));
    } catch (error) {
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
function explainStart(error: unknown, engine: string): string {
  const said = error instanceof EngineError ? error.stderr : "";
  if (/\/dev\/kvm/.test(said)) {
    return (
      "This machine has no /dev/kvm, which sandboxes need. Turn on virtualization in its firmware, or nested " +
      "virtualization if it is a virtual machine itself. Or turn the sandbox off."
    );
  }
  if (/privileged/i.test(said)) {
    return `${engine === "docker" ? "Docker" : "Podman"} doesn't allow a privileged container here, which the sandbox helper has to be: ${lastLine(error)}`;
  }
  return `The sandbox helper couldn't be started: ${lastLine(error)}`;
}

const shared = new Map<string, { helper: Helper; users: number }>();
const closing = new Map<string, Promise<void>>();

/** The worker's helper, made by the first provider that asks and removed by the last that lets go. */
export function shareHelper(options: HelperOptions): { helper: Helper; release(): Promise<void> } {
  const key = [options.engine.name, options.installId, options.workerId].join("\n");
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
