// The repository a workspace's image is built from: its newest commit, and a
// clone made for one build. Whoever may push there wrote it, so nothing in it
// may run here: no hooks, no filters of Git LFS, no submodules. The token is
// in git's environment for the one command, never in the clone.
import { mkdir, mkdtemp, readdir, realpath, rm, stat } from "node:fs/promises";
import path from "node:path";

import { GitError, runGit, type GitAuth } from "@apex/git";

const CLONE_TIMEOUT_MS = 10 * 60_000;
const LS_REMOTE_TIMEOUT_MS = 60_000;
/** Left by a crash: no build takes this long. */
const STALE_MS = 25 * 60 * 60_000;

/** Only settings given on the command line: they aren't written to the clone. */
const SAFE = [
  "filter.lfs.smudge=",
  "filter.lfs.process=",
  "filter.lfs.required=false",
  "submodule.recurse=false",
].flatMap((setting) => ["-c", setting]);

/** The server or the network is to blame, so the same may work later. */
export class NetworkError extends Error {}

export type ImageRepository = { url: string; auth: GitAuth | null; branch: string | null };

export type Checkout = {
  directory: string;
  commit: string;
  remove(): Promise<void>;
};

/** Where the clones go. Removes those a crash left behind. */
export async function prepareCheckouts(root: string): Promise<void> {
  await mkdir(root, { recursive: true, mode: 0o700 });
  for (const name of await readdir(root)) {
    const info = await stat(path.join(root, name)).catch(() => null);
    if (info && Date.now() - info.mtimeMs > STALE_MS) {
      await rm(path.join(root, name), { recursive: true, force: true }).catch(() => {});
    }
  }
}

/** The commit the branch is at now. */
export async function newestCommit(root: string, repository: ImageRepository, signal: AbortSignal): Promise<string> {
  const { branch } = repository;
  return withFolder(root, async (folder) => {
    const stdout = await git(["ls-remote", "--", repository.url, branch ? `refs/heads/${branch}` : "HEAD"], {
      folder,
      repository,
      timeoutMs: LS_REMOTE_TIMEOUT_MS,
      signal,
    });
    const commit = /^[0-9a-f]{40,64}(?=\t)/m.exec(stdout)?.[0];
    if (!commit) throw new Error(branch ? `The repository has no branch "${branch}".` : "The repository is empty.");
    return commit;
  });
}

/** A shallow clone of the branch, for one build. The caller removes it. */
export async function checkOut(root: string, repository: ImageRepository, signal: AbortSignal): Promise<Checkout> {
  const folder = await mkdtemp(path.join(root, "image-"));
  const remove = () => rm(folder, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  try {
    const clone = path.join(folder, "clone");
    const { branch } = repository;
    await git(
      [
        ...SAFE,
        "clone",
        "--depth=1",
        "--single-branch",
        "--no-tags",
        "--no-recurse-submodules",
        // Nothing of this machine's git templates, which may hold hooks.
        "--template=",
        ...(branch ? [`--branch=${branch}`] : []),
        "--",
        repository.url,
        clone,
      ],
      { folder, repository, timeoutMs: CLONE_TIMEOUT_MS, signal }
    );
    const commit = (await git(["rev-parse", "HEAD"], { folder, cwd: clone, timeoutMs: 10_000, signal })).trim();
    return { directory: await realpath(clone), commit, remove };
  } catch (err) {
    await remove();
    throw err;
  }
}

/** The Dockerfile and the context in a clone, relative to it and with links resolved. Rejects when one isn't in it. */
export async function findBuildFiles(directory: string, files: { dockerfile: string; context: string }) {
  const dockerfile = await inside(directory, files.dockerfile, "Dockerfile");
  const context = await inside(directory, files.context, "build context");
  if (!(await stat(path.join(directory, dockerfile))).isFile()) {
    throw new Error(`${files.dockerfile} isn't a file.`);
  }
  if (!(await stat(path.join(directory, context))).isDirectory()) {
    throw new Error(`The build context ${files.context} isn't a folder.`);
  }
  return { dockerfile, context };
}

/** Where `file` really is, relative to the clone. It may be a link, but not to anywhere outside. */
async function inside(directory: string, file: string, what: string): Promise<string> {
  let real: string;
  try {
    real = await realpath(path.resolve(directory, file));
  } catch {
    throw new Error(`The repository has no ${what} at ${file}.`);
  }
  const relative = path.relative(directory, real);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error(`The ${what} ${file} is outside the repository.`);
  }
  return relative || ".";
}

async function withFolder<T>(root: string, work: (folder: string) => Promise<T>): Promise<T> {
  const folder = await mkdtemp(path.join(root, "look-"));
  try {
    return await work(folder);
  } finally {
    await rm(folder, { recursive: true, force: true }).catch(() => {});
  }
}

type GitOptions = {
  /** This command's own, for an empty hooks directory. */
  folder: string;
  cwd?: string;
  repository?: ImageRepository;
  timeoutMs: number;
  signal: AbortSignal;
};

async function git(args: string[], { folder, cwd, repository, timeoutMs, signal }: GitOptions): Promise<string> {
  const hooksDir = path.join(folder, "no-hooks");
  await mkdir(hooksDir, { recursive: true });
  const auth = repository?.auth && { origin: new URL(repository.url).origin, ...repository.auth };
  try {
    const { stdout } = await runGit(args, { cwd: cwd ?? folder, hooksDir, timeoutMs, signal, ...(auth && { auth }) });
    return stdout;
  } catch (err) {
    if (!(err instanceof GitError) || signal.aborted) throw err;
    if (/\bENOENT\b/.test(err.message)) throw new Error("git isn't installed where the worker runs.");
    // No exit code: it was ended by the timeout.
    if (err.exitCode === null) throw new NetworkError("git took too long.");
    const message = err.message.split("\n").findLast((line) => line.startsWith("fatal:"))?.slice(6).trim() ?? err.message;
    if (isNetworkProblem(err.message)) throw new NetworkError(message);
    throw new Error(message);
  }
}

/** What git, Docker and Podman print when the network or a server failed, not the request. */
export function isNetworkProblem(message: string): boolean {
  return /could not resolve|no such host|temporary failure in name|connection (refused|reset|timed out)|network is unreachable|no route to host|failed to connect|couldn't connect|i\/o timeout|timed? ?out|tls handshake|unexpected eof|early eof|hung up unexpectedly|rpc failed|returned error: (429|5\d\d)|toomanyrequests|too many requests|(502|503|504) (bad gateway|service|gateway)|service unavailable|econnre/i.test(
    message
  );
}
