// A worker's container becomes one of another build (docs/architecture.md §5.10).
// A process can't replace the container it runs in, so the worker starts a helper
// container from the new image, `<its name>-updater`, which does it:
//
//   1. creates the new container, `<name>-next`, with the options of the old one,
//   2. stops the old one, which has no runs any more, and puts the new one in its place,
//   3. waits until that is connected to the server, then deletes the old one,
//   4. or, when that doesn't happen, starts the old one again.
//
// The helper stays, stopped, until the next update: its log says what happened.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { BUILD_ID, RELEASED_IMAGE, WORKER_CONNECTED } from "@apex/protocol/updates";
import type { ContainerEngine } from "@apex/provider/engine";

import { findSelf, inspectImage, pullImage, type SelfSources } from "./apex-image.ts";
import { delay, errorText, inspect, isMissing } from "./engine.ts";
import { CREATE_TIMEOUT_MS } from "./helper.ts";
import type { Log } from "./names.ts";
import { type ContainerDetails, type ImageDetails, replacementOf } from "./replacement.ts";

/** The command of ApexBuild's image that the helper runs. */
export const REPLACE_COMMAND = "replace-worker";

/** The server may be starting too. */
const CONNECT_TIMEOUT_MS = 3 * 60_000;
/** Longer than the worker's own 25 s for its runs, of which it has none. */
const STOP_SECONDS = 60;

const imageOf = (build: string): string => {
  if (!BUILD_ID.test(build)) throw new Error(`"${build}" isn't a published build.`);
  return `${RELEASED_IMAGE}:${build}`;
};
const nameOf = (container: ContainerDetails): string => container.Name.replace(/^\//, "");

/** Where a container has the engine's socket: Docker's client looks here unless `DOCKER_HOST` says otherwise. */
function socketOf(container: ContainerDetails, env: Readonly<Record<string, string | undefined>>) {
  const host = env.DOCKER_HOST;
  const target = host ? /^unix:\/\/(.+)$/.exec(host)?.[1] : "/var/run/docker.sock";
  // /var/run is a link to /run.
  const plain = (path: string) => path.replace(/^\/var\/run\//, "/run/");
  return target ? container.Mounts?.find((mount) => plain(mount.Destination) === plain(target)) : undefined;
}

export type SelfUpdateOptions = {
  env: Readonly<Record<string, string | undefined>>;
  self?: SelfSources;
};

async function ownContainer(engine: ContainerEngine, { env, self }: SelfUpdateOptions) {
  const found = await findSelf(engine, self);
  const container = found && (await inspect<ContainerDetails>(engine, "container", found.id));
  if (!container) throw new Error("it doesn't run in a container of the engine it uses.");
  const socket = socketOf(container, env);
  if (!socket?.Source) throw new Error("the engine's socket isn't mounted in its container.");
  const image = await inspect<ImageDetails>(engine, "image", container.Image);
  if (!image) throw new Error("its image is gone from this machine.");
  return { container, socket, image };
}

/** Why the container this process runs in can't be replaced, as the end of a sentence; null when it can. */
export async function whyNotUpdatable(engine: ContainerEngine, options: SelfUpdateOptions): Promise<string | null> {
  if (options.env.APEX_IMAGE?.trim()) return "APEX_IMAGE says which image it uses.";
  try {
    const { container, image } = await ownContainer(engine, options);
    replacementOf(container, image);
    return null;
  } catch (error) {
    return errorText(error);
  }
}

/** Have the image of a build on this machine. */
export async function downloadBuild(engine: ContainerEngine, build: string, signal?: AbortSignal): Promise<void> {
  const reference = imageOf(build);
  if (!(await inspectImage(engine, reference))) await pullImage(engine, reference, { ...(signal && { signal }) });
  const image = await inspectImage(engine, reference);
  if (image?.env.APEX_BUILD !== build) throw new Error(`The image ${reference} isn't the build ${build}.`);
}

/** Start the helper. Resolves once it runs; it stops this process soon. */
export async function startReplacement(engine: ContainerEngine, build: string, options: SelfUpdateOptions): Promise<void> {
  const reference = imageOf(build);
  const { container, socket, image } = await ownContainer(engine, options);
  replacementOf(container, image);
  const helper = `${nameOf(container)}-updater`;
  // The last update's. Not by force: one that still runs is at work.
  await removeStopped(engine, helper);
  const { SecurityOpt, GroupAdd, UsernsMode } = container.HostConfig;
  const user = container.Config.User;
  await engine.run(
    [
      "run", "--detach", "--name", helper, "--pull", "never", "--no-healthcheck", "--network", "none",
      "--volume", `${socket.Source}:${socket.Destination}`,
      // What the worker needed to reach the socket.
      ...(SecurityOpt ?? []).flatMap((option) => ["--security-opt", option]),
      ...(GroupAdd ?? []).flatMap((group) => ["--group-add", group]),
      ...(UsernsMode ? ["--userns", UsernsMode] : []),
      ...(user && user !== image.Config?.User ? ["--user", user] : []),
      ...(options.env.DOCKER_HOST ? ["--env", `DOCKER_HOST=${options.env.DOCKER_HOST}`] : []),
      reference, REPLACE_COMMAND, container.Id, build,
    ],
    { timeoutMs: CREATE_TIMEOUT_MS }
  );
}

async function removeStopped(engine: ContainerEngine, name: string): Promise<void> {
  await engine.run(["rm", name]).catch((error) => {
    if (!isMissing(error)) throw new Error(`The container ${name} is in the way: ${errorText(error)}`);
  });
}

export type ReplaceTimes = { connectMs?: number; pollMs?: number };

/**
 * The helper's work: put a container of `build` in the place of the container
 * `id`. Rejects when the old one still is, or again is, the worker.
 */
export async function replaceContainer(
  engine: ContainerEngine,
  id: string,
  build: string,
  log: Log,
  { connectMs = CONNECT_TIMEOUT_MS, pollMs = 1_000 }: ReplaceTimes = {}
): Promise<void> {
  const reference = imageOf(build);
  const old = await inspect<ContainerDetails>(engine, "container", id);
  if (!old) throw new Error(`There is no container ${id}.`);
  const oldImage = await inspect<ImageDetails>(engine, "image", old.Image);
  if (!oldImage) throw new Error("The image of the worker's container is gone.");
  const name = nameOf(old);
  const { options, envFile, command, networks } = replacementOf(old, oldImage);

  // Everything that can fail for a wrong option fails here, beside the worker.
  const [next, before] = [`${name}-next`, `${name}-before`];
  await removeStopped(engine, next);
  await removeStopped(engine, before);
  // The environment has the worker's token, so it isn't on the command line. Not over
  // stdin either: Node's is a socket, which the client can't open by a name.
  const folder = await mkdtemp(path.join(tmpdir(), "apex-update-"));
  let stdout: string;
  try {
    const file = path.join(folder, "env");
    await writeFile(file, envFile, { mode: 0o600 });
    ({ stdout } = await engine.run(
      ["create", "--name", next, "--pull", "never", ...options, "--env-file", file, reference, ...command],
      { timeoutMs: CREATE_TIMEOUT_MS }
    ));
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
  const fresh = stdout.trim().split(/\s+/).at(-1)!;
  try {
    for (const network of networks) await engine.run(["network", "connect", network, fresh]);
  } catch (error) {
    await engine.run(["rm", fresh]).catch(() => {});
    throw error;
  }

  log(`Stopping ${name}, which is ${old.Config.Env?.find((entry) => entry.startsWith("APEX_BUILD="))?.slice(11) ?? "an older build"}.`);
  try {
    await engine.run(["stop", "--time", String(STOP_SECONDS), old.Id], { timeoutMs: (STOP_SECONDS + 30) * 1000 });
    await engine.run(["rename", old.Id, before]);
    await engine.run(["rename", fresh, name]);
    await engine.run(["start", fresh]);
    log(`Started ${name} as ${build}.`);
    await connected(engine, fresh, connectMs, pollMs);
  } catch (error) {
    log(`It didn't work: ${errorText(error)}`);
    await goBack(engine, { old, name, fresh }, log);
    throw error;
  }
  log("It is connected. Deleting the old container and its image.");
  await engine.run(["rm", old.Id]).catch((error) => log(`Couldn't delete ${before}: ${errorText(error)}`));
  // The same image under two names, e.g. `latest` too: that one is somebody else's to use.
  const image = await inspectImage(engine, reference).catch(() => null);
  if (!image || image.id === oldImage.Id) return;
  for (const tag of oldImage.RepoTags ?? []) {
    // Not by force: a server on this machine may still use it.
    if (tag.startsWith(`${RELEASED_IMAGE}:`) && tag !== reference) await engine.run(["image", "rm", tag]).catch(() => {});
  }
}

/** Resolves once the worker in the container reached the server. */
async function connected(engine: ContainerEngine, id: string, timeoutMs: number, pollMs: number): Promise<void> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    await delay(pollMs);
    const container = await inspect<ContainerDetails>(engine, "container", id);
    const { stdout, stderr } = await engine.run(["logs", id]).catch(() => ({ stdout: "", stderr: "" }));
    const lines = `${stdout}\n${stderr}`.split(/\r?\n/).filter((line) => line.trim());
    const running = container?.State?.Running && !container.RestartCount;
    if (running && lines.some((line) => line.endsWith(` ${WORKER_CONNECTED}`))) return;
    const said = lines.length ? ` It said: ${lines.slice(-5).join(" | ").slice(-1_000)}` : "";
    if (!running) throw new Error(`The new container stopped.${said}`);
    if (Date.now() > end) throw new Error(`The new worker didn't reach the server within ${Math.round(timeoutMs / 1000)} s.${said}`);
  }
}

/** The old container is the worker again, whatever of the way to the new one was done. */
async function goBack(
  engine: ContainerEngine,
  { old, name, fresh }: { old: ContainerDetails; name: string; fresh: string },
  log: Log
): Promise<void> {
  await engine.run(["stop", "--time", "10", fresh]).catch(() => {});
  await engine.run(["rm", "--force", fresh]).catch((error) => log(`Couldn't delete the new container: ${errorText(error)}`));
  const now = await inspect<ContainerDetails>(engine, "container", old.Id).catch(() => null);
  if (now && nameOf(now) !== name) {
    await engine.run(["rename", old.Id, name]).catch((error) => log(`Couldn't rename the old container: ${errorText(error)}`));
  }
  await engine.run(["start", old.Id]);
  log(`${name} is the old container again.`);
}
