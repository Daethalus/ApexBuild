// Short containers from ApexBuild's image that do what needs the volumes:
// fill, measure, pack, probe. They have no network unless asked for.
import { EngineError, type ContainerEngine, type EngineRole } from "@apex/provider/engine";

import { containerLabels, removeForSure, uniqueName, type Log, type Owner } from "./names.ts";

/** Where the runtime volume is in every container. */
export const RUNTIME_MOUNT = "/opt/apex";
/** The volume's contents appear here at once, complete (`guest/fill.mjs`). */
export const RUNTIME_DIR = `${RUNTIME_MOUNT}/current`;
export const RUNTIME_NODE = `${RUNTIME_DIR}/node/bin/node`;
export const guestFile = (name: string): string => `${RUNTIME_DIR}/guest/${name}`;

/** Creating is quick once the image is there, but a busy disk can take its time. */
export const CREATE_TIMEOUT_MS = 5 * 60_000;

export type HelperContext = { engine: ContainerEngine; owner: Owner; log: Log };

export type HelperOptions = {
  /** An image's id or name. It has to be there. */
  image: string;
  entrypoint: string;
  args?: readonly string[];
  /** More `create` options, e.g. mounts. */
  options?: readonly string[];
  /** Default `none`. `default` is what runs have: the engine's own. */
  network?: string;
  role?: EngineRole;
  input?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Don't return before the container is really gone, however long the engine takes: it writes to files others wait for. */
  untilGone?: boolean;
};

/**
 * Run one to its end and delete it, also when it failed or was stopped.
 * `create` is never interrupted: a client killed in the middle of it can leave
 * a container behind that nobody knows of.
 */
export async function runHelper(context: HelperContext, options: HelperOptions): Promise<{ stdout: string; stderr: string }> {
  const { engine, owner, log } = context;
  const { signal } = options;
  if (signal?.aborted) throw new EngineError("The helper container was stopped.", null, "");
  const role = options.role ?? "helper";
  const name = uniqueName(owner, role);
  try {
    await engine.run(
      [
        "create",
        "--name",
        name,
        "--pull",
        "never",
        "--interactive",
        "--no-healthcheck",
        "--user",
        "0:0",
        "--workdir",
        "/",
        ...(options.network === "default" ? [] : ["--network", options.network ?? "none"]),
        ...containerLabels(owner, role),
        ...(options.options ?? []),
        "--entrypoint",
        options.entrypoint,
        options.image,
        ...(options.args ?? []),
      ],
      { timeoutMs: CREATE_TIMEOUT_MS }
    );
    return await engine.run(["start", "--attach", "--interactive", name], {
      input: options.input ?? "",
      timeoutMs: options.timeoutMs ?? 2 * 60_000,
      ...(signal && { signal }),
    });
  } finally {
    await new Promise<void>((resolve) => {
      void removeForSure(engine, name, log, resolve).then(() => options.untilGone || resolve());
    });
  }
}
