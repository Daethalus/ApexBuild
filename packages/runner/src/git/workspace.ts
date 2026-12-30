// The repositories of one run: restore them before the agent starts, offer
// the clone/fetch/push tools, and finalize (commit and push what is left)
// before the run ends. Network git runs here, in the runner, never in the
// agent's shell: the agent's shell has no credentials.
import { lstat, mkdtemp, readdir, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import type { AgentTool } from "@apex/agent";
import {
  borrowedFrom,
  checkClone,
  type CloneCheck,
  GitError,
  gitVersion,
  isRepositoryName,
  redact,
  runGit,
  webLinks,
  type GitAuth,
} from "@apex/git";
import {
  isBranchName,
  type GitAccessRequest,
  type GitAccessResponse,
  type GitStateReport,
} from "@apex/protocol/git";
import type { GitAssignment } from "@apex/protocol/runner";

import { type Backend, errorMessage } from "../backend.ts";
import { copyOf } from "./copies.ts";
import { BrokenCloneError, updateClone } from "./existing-clone.ts";
import { emptyClone, preparedFolder, takeOver } from "./prepared.ts";
import { gitTools } from "./tools.ts";

const CLONE_TIMEOUT_MS = 5 * 60_000;
const FETCH_TIMEOUT_MS = 2 * 60_000;
const PUSH_TIMEOUT_MS = 2 * 60_000;
const FINALIZE_TIMEOUT_MS = 3 * 60_000;
/** What an agent sees from one git tool result (the spec caps it at 4,000). */
const MAX_TOOL_OUTPUT_CHARS = 4_000;

/** Clones in the making. One that a killed run left is removed by the next. */
const UNFINISHED = ".apex-clone-";

const DAMAGED_COPY = "The worker's copy of the repository, from which it borrows, is damaged. It will be made again.";

type NetworkAuth = ({ origin: string } & GitAuth) | undefined;

type CloneState = {
  url: string;
  /** The worker's copy of the repository, which the clone may borrow from. Null: there is no such place. */
  copy: string | null;
  defaultBranch: string;
  branch: string;
  baseBranch: string;
};

export type GitWorkspaceOptions = {
  workdir: string;
  runId: string;
  /** The run's agent, named in the commits the runner makes for it. */
  agentName: string;
  git: GitAssignment;
  backend: Backend;
  /** What the agent panel shows while restoring and finalizing. */
  onStep?: (step: string) => void;
  log?: (...args: unknown[]) => void;
};

/** One run's clones. Created before the agent starts and closed after finalize. */
export class GitWorkspace {
  readonly available: boolean;
  readonly #workdir: string;
  readonly #runId: string;
  readonly #agentName: string;
  readonly #git: GitAssignment;
  readonly #backend: Backend;
  readonly #onStep: (step: string) => void;
  readonly #log: (...args: unknown[]) => void;
  readonly #clones = new Map<string, CloneState>();
  /** Whether git may borrow from a copy: asked once per run. */
  readonly #sound = new Map<string, Promise<boolean>>();
  /** One network operation at a time per repository. */
  readonly #locks = new Map<string, Promise<void>>();
  readonly #notes: string[] = [];
  #hooksDir: string | null = null;
  #finalStep: string | null = null;

  private constructor(
    options: GitWorkspaceOptions,
    available: boolean,
    hooksDir: string | null
  ) {
    this.#workdir = options.workdir;
    this.#runId = options.runId;
    this.#agentName = options.agentName;
    this.#git = options.git;
    this.#backend = options.backend;
    this.#onStep = options.onStep ?? (() => {});
    this.#log = options.log ?? (() => {});
    this.available = available;
    this.#hooksDir = hooksDir;
  }

  static async create(options: GitWorkspaceOptions): Promise<GitWorkspace> {
    prepareAgentGitEnvironment();
    const version = await gitVersion();
    const available =
      version !== null &&
      (version[0] > 2 || (version[0] === 2 && (version[1] > 31 || (version[1] === 31 && version[2] >= 0))));
    if (!available) {
      const found = version ? `git ${version.join(".")}` : "git";
      options.log?.(`${found} is not available; git tools are off.`);
      const workspace = new GitWorkspace(options, false, null);
      workspace.#notes.push(
        "git isn't available here, so repositories can't be cloned. Tell the user if the request needs one."
      );
      return workspace;
    }
    const hooksDir = await mkdtemp(path.join(tmpdir(), "apex-git-hooks-"));
    return new GitWorkspace(options, true, hooksDir);
  }

  /** Extra text for the agent's environment: restore failures or a missing git. */
  environmentNote(): string {
    return this.#notes.join("\n\n");
  }

  /** What finalize last reported for the agent panel, if anything. */
  get finalStep(): string | null {
    return this.#finalStep;
  }

  /**
   * The folders in the working directory that hold the session's work: its
   * clones, also one that couldn't be restored, and what was moved aside for a
   * new one. Clones the agent made by itself aren't among them.
   */
  async folders(): Promise<string[]> {
    const own = [...new Set([...this.#git.restore.map((entry) => entry.repository), ...this.#clones.keys()])];
    const isOwn = (name: string) => own.includes(name) || own.includes(name.replace(/\.old(-\d+)?$/, ""));
    // When it can't be read they all count, and the check of them says so.
    return readdir(this.#workdir).then((names) => names.filter(isOwn), () => own);
  }

  /** The clone/fetch/push tools, or none when git isn't available. */
  tools(): AgentTool[] {
    if (!this.available) return [];
    return gitTools({
      clone: (input, signal) => this.#tool(() => this.#cloneTool(input, signal)),
      fetch: (input, signal) => this.#tool(() => this.#fetchTool(input, signal)),
      push: (input, signal) => this.#tool(() => this.#pushTool(input, signal)),
    });
  }

  /**
   * Clone the session's repositories before the agent starts, or bring the
   * clones its last run left up to date without losing local work.
   */
  async restore(signal: AbortSignal): Promise<void> {
    if (!this.available) return;
    for (const name of await readdir(this.#workdir).catch(() => [])) {
      if (name.startsWith(UNFINISHED)) await rm(path.join(this.#workdir, name), { recursive: true, force: true }).catch(() => {});
    }
    for (const entry of this.#git.restore) {
      if (signal.aborted) break;
      await this.#withLock(entry.repository, async () => {
        try {
          const access = await this.#backend.gitAccess(
            { repository: entry.repository, access: "read" },
            signal
          );
          if (!access.ok) throw new Error(access.error);
          const { id, url, defaultBranch } = access.repository;
          const dir = path.join(this.#workdir, entry.repository);
          const state = { url, copy: copyOf(id), defaultBranch, branch: entry.branch, baseBranch: entry.baseBranch };
          if ((await exists(dir)) && (await this.#restoreExisting(entry.repository, state, signal, this.#auth(access)))) {
            return;
          }
          const note = await this.#clone(entry.repository, state, signal, this.#auth(access));
          await this.#configureUser(dir);
          this.#clones.set(entry.repository, state);
          if (note) this.#notes.push(`./${entry.repository} is a new clone. ${note}`);
        } catch (err) {
          const message = shortError(err);
          this.#notes.push(`Couldn't restore ${entry.repository}: ${message}.`);
          this.#log(`Couldn't restore ${entry.repository}:`, message);
        }
      });
    }
  }

  /**
   * Go on with what the last run left at `./name`. False when that is no
   * usable clone: it was moved aside then, and a new one can take its place.
   */
  async #restoreExisting(name: string, state: CloneState, signal: AbortSignal, auth: NetworkAuth): Promise<boolean> {
    const dir = path.join(this.#workdir, name);
    const check = await this.#check(dir, state);
    let problem = check.ok ? null : check.problem;
    if (problem && problem !== DAMAGED_COPY && (await this.#isCloneOf(dir, state.url))) {
      // Whole, with the agent's work in it, but with settings that could run code here.
      this.#clones.set(name, state);
      this.#notes.push(
        `./${name} is there from this session's last run, but it wasn't updated and can't be pushed as it is: ${problem}`
      );
      return true;
    }
    if (!problem) {
      this.#onStep(`Updating ${name}`);
      try {
        const note = await updateClone({
          dir,
          branch: state.branch,
          run: (args, options) =>
            this.#run(args, dir, FETCH_TIMEOUT_MS, signal, options?.network ? auth : undefined),
          checkOutFresh: () => this.#checkout(dir, state.branch, state.baseBranch, state.defaultBranch, signal, auth),
          signal,
        });
        // The local default branch, for comparing with it. Only when it can simply move on.
        const { defaultBranch } = state;
        await this.#run(
          ["fetch", ".", `refs/remotes/origin/${defaultBranch}:refs/heads/${defaultBranch}`],
          dir,
          FETCH_TIMEOUT_MS,
          signal
        ).catch(() => {});
        await this.#configureUser(dir);
        this.#clones.set(name, state);
        if (note) this.#notes.push(`./${name} is there from this session's last run. ${note}`);
        return true;
      } catch (err) {
        // Unknown how far it came, so the run's end commits nothing there by itself.
        if (!(err instanceof BrokenCloneError)) throw err;
        problem = shortError(err);
      }
    }
    const aside = await this.#freeName(`${name}.old`);
    await rename(dir, path.join(this.#workdir, aside));
    this.#log(`Moved ./${name} to ./${aside}: ${problem}`);
    this.#notes.push(
      `What earlier runs left at ./${name} is no usable clone of ${state.url} any more, so it was moved to ./${aside} and the repository is cloned again. Nothing in it was deleted: look there for work that is missing.`
    );
    return false;
  }

  /** That git can't run anything in it, and reads only it and the worker's copy of the same repository. */
  async #check(dir: string, { url, copy }: Pick<CloneState, "url" | "copy">): Promise<CloneCheck> {
    const check = await checkClone(dir, {
      workdir: this.#workdir,
      url,
      ...(this.#hooksDir && { hooksDir: this.#hooksDir }),
      ...(copy && { mayBorrow: (objects) => path.normalize(objects) === path.join(copy, "objects") }),
    });
    if (!check.ok || !copy || !(await exists(copy)) || !(await borrowedFrom(path.join(dir, ".git"))).length) return check;
    return (await this.#isSound(copy)) ? check : { ok: false, problem: DAMAGED_COPY };
  }

  /**
   * That a copy has what its branches point to. Without that, git must never
   * borrow from it: a fetch looks at the copy's branches, misses the object,
   * fetches it, for which it looks at the copy's branches… thousands of
   * processes within seconds.
   */
  #isSound(copy: string): Promise<boolean> {
    let sound = this.#sound.get(copy);
    if (!sound) {
      // Reads each object's type. The copy is no partial clone, so nothing is fetched for that.
      sound = this.#run([`--git-dir=${copy}`, "for-each-ref", "--format=%(objecttype)"], this.#workdir, 30_000, new AbortController().signal).then(
        () => true,
        (err) => {
          this.#log("The worker's copy of a repository can't be used:", shortError(err));
          return false;
        }
      );
      this.#sound.set(copy, sound);
    }
    return sound;
  }

  /** By its own word. Reading that can't run anything. */
  async #isCloneOf(dir: string, url: string): Promise<boolean> {
    const real = (target: string) => lstat(target).then((info) => info.isDirectory(), () => false);
    if (!(await real(dir)) || !(await real(path.join(dir, ".git")))) return false;
    const { signal } = new AbortController();
    const read = (key: string) =>
      this.#run(["config", "--local", "--get-all", key], dir, 10_000, signal).then(({ stdout }) => stdout.trim(), () => "");
    const plain = (value: string) => value.replace(/\/+$/, "");
    return plain(await read("remote.origin.url")) === plain(url);
  }

  async #freeName(wanted: string): Promise<string> {
    for (let i = 1; ; i++) {
      const name = i === 1 ? wanted : `${wanted}-${i}`;
      if (!(await exists(path.join(this.#workdir, name)))) return name;
    }
  }

  /**
   * Commit leftovers and push every clone before the backend closes the run.
   * Runs even after a cancel or timeout; it has its own budget and doesn't
   * reuse the agent's stop signal.
   */
  async finalize(): Promise<void> {
    if (!this.available || !this.#clones.size) return;
    const signal = AbortSignal.timeout(FINALIZE_TIMEOUT_MS);
    const report: GitStateReport["repositories"] = [];

    for (const [name, state] of this.#clones) {
      await this.#withLock(name, async () => {
        try {
          const dir = path.join(this.#workdir, name);
          const check = await this.#check(dir, state);
          if (!check.ok) {
            this.#log(`Skipping finalize of ${name}:`, check.problem);
            this.#finalStep = `Couldn't push ${name}: ${check.problem}`;
            this.#onStep(this.#finalStep);
            report.push({
              repository: name,
              branch: state.branch,
              baseBranch: state.baseBranch,
              pushedSha: null,
            });
            return;
          }
          const read = await this.#backend.gitAccess({ repository: name, access: "read" });
          if (!read.ok) throw new Error(read.error);
          const { url, defaultBranch } = read.repository;
          let branch = await this.#currentBranch(dir, signal);
          if (!branch) {
            this.#finalStep = `Couldn't push ${name}: HEAD is detached`;
            this.#onStep(this.#finalStep);
            report.push({
              repository: name,
              branch: state.branch,
              baseBranch: state.baseBranch,
              pushedSha: null,
            });
            return;
          }

          const dirty = await this.#isDirty(dir, signal);
          const head = await this.#head(dir, signal);
          const remote = await this.#refSha(dir, `refs/remotes/origin/${branch}`, signal);
          if (branch === defaultBranch && (dirty || (head && head !== remote))) {
            const target = await this.#finalizeBranch(dir, signal);
            await this.#run(["switch", "-c", target], dir, FETCH_TIMEOUT_MS, signal);
            branch = target;
            this.#onStep(`Moved ${name} to ${branch}`);
          }

          let pushedSha: string | null = null;
          if (await this.#isDirty(dir, signal)) {
            await this.#run(["add", "-A"], dir, FETCH_TIMEOUT_MS, signal);
            await this.#run(
              [
                "commit",
                "-m",
                `WIP from ${this.#agentName} (ApexBuild run ${this.#runId})`,
              ],
              dir,
              FETCH_TIMEOUT_MS,
              signal,
              undefined,
              this.#git.author
            );
          }

          const newHead = await this.#head(dir, signal);
          const pushed = await this.#refSha(
            dir,
            `refs/remotes/origin/${branch}`,
            signal
          );
          if (branch !== defaultBranch && newHead && newHead !== pushed) {
            const write = await this.#backend.gitAccess({ repository: name, access: "write" });
            if (!write.ok) throw new Error(write.error);
            this.#onStep(`Pushing ${name} to ${branch}`);
            try {
              await this.#push(dir, branch, write, signal);
              pushedSha = (await this.#head(dir, signal)) ?? null;
              this.#finalStep = `Pushed ${name} to ${branch}`;
              this.#onStep(this.#finalStep);
            } catch (err) {
              const message = pushFailure(err);
              this.#log(`Couldn't push ${name}:`, message);
              this.#finalStep = `Couldn't push ${name}: ${message}`;
              this.#onStep(this.#finalStep);
            }
          }
          report.push({
            repository: name,
            branch,
            baseBranch: state.baseBranch,
            pushedSha,
          });
        } catch (err) {
          const message = shortError(err);
          this.#log(`Couldn't finalize ${name}:`, message);
          this.#finalStep = `Couldn't push ${name}: ${message}`;
          this.#onStep(this.#finalStep);
          report.push({
            repository: name,
            branch: state.branch,
            baseBranch: state.baseBranch,
            pushedSha: null,
          });
        }
      });
    }

    if (report.length) await this.#backend.reportGitState({ repositories: report });
  }

  /** Remove the hooks directory. Safe to call more than once. */
  async close(): Promise<void> {
    if (this.#hooksDir) {
      await rm(this.#hooksDir, { recursive: true, force: true }).catch(() => {});
      this.#hooksDir = null;
    }
  }

  async #cloneTool(input: Record<string, unknown>, signal: AbortSignal): Promise<string> {
    const name = repositoryName(input.repository);
    const branchInput = optionalBranch(input.branch);
    const fromInput = optionalBranch(input.from);
    return this.#withLock(name, async () => {
      const access = await this.#backend.gitAccess({ repository: name, access: "read" }, signal);
      if (!access.ok) throw new Error(access.error);
      const { id, url, defaultBranch } = access.repository;
      const copy = copyOf(id);
      const dir = path.join(this.#workdir, name);
      if (await exists(dir)) {
        const check = await this.#check(dir, { url, copy });
        if (!check.ok) {
          throw new Error(`./${name} exists and isn't a clone of ${url}.`);
        }
        const branch = (await this.#currentBranch(dir, signal)) ?? branchInput ?? defaultBranch;
        await this.#configureUser(dir);
        const dirty = await this.#isDirty(dir, signal);
        this.#clones.set(name, {
          url,
          copy,
          defaultBranch,
          branch,
          baseBranch: fromInput ?? defaultBranch,
        });
        return `./${name} is already cloned on ${branch} (${dirty ? "uncommitted changes" : "clean"}). Nothing changed.`;
      }
      const branch = branchInput ?? this.#git.workBranch;
      await this.#validBranch(branch);
      const baseBranch = fromInput ?? defaultBranch;
      await this.#validBranch(baseBranch);
      const state = { url, copy, defaultBranch, branch, baseBranch };
      const note = await this.#clone(name, state, signal, this.#auth(access));
      await this.#configureUser(dir);
      this.#clones.set(name, state);
      await this.#backend.reportGitState({
        repositories: [{ repository: name, branch, baseBranch, pushedSha: null }],
      });
      return `Cloned ${name} into ./${name} on ${branch}, from ${baseBranch}.${note ? ` ${note}` : ""}`;
    });
  }

  async #fetchTool(input: Record<string, unknown>, signal: AbortSignal): Promise<string> {
    const name = repositoryName(input.repository);
    return this.#withLock(name, async () => {
      const access = await this.#backend.gitAccess({ repository: name, access: "read" }, signal);
      if (!access.ok) throw new Error(access.error);
      const dir = path.join(this.#workdir, name);
      await this.#requireClone(name, dir, access.repository);
      const before = await this.#remoteRefs(dir, signal);
      await this.#run(
        ["fetch", "--prune", "origin"],
        dir,
        FETCH_TIMEOUT_MS,
        signal,
        this.#auth(access)
      );
      const after = await this.#remoteRefs(dir, signal);
      const changed = [...new Set([...before.keys(), ...after.keys()])]
        .filter((ref) => before.get(ref) !== after.get(ref))
        .sort();
      return changed.length
        ? `Fetched ${name}. Changed:\n${changed.map((ref) => `- ${ref}`).join("\n")}`
        : `${name} is up to date.`;
    });
  }

  async #pushTool(input: Record<string, unknown>, signal: AbortSignal): Promise<string> {
    const name = repositoryName(input.repository);
    const message =
      input.message === undefined
        ? undefined
        : typeof input.message === "string"
          ? input.message.trim()
          : (() => {
              throw new Error("`message` must be a string.");
            })();
    return this.#withLock(name, async () => {
      const access = await this.#backend.gitAccess({ repository: name, access: "write" }, signal);
      if (!access.ok) throw new Error(access.error);
      const { id, url, defaultBranch } = access.repository;
      const dir = path.join(this.#workdir, name);
      await this.#requireClone(name, dir, access.repository);
      const branch = await this.#currentBranch(dir, signal);
      if (!branch) throw new Error("HEAD is detached. Check out a branch before pushing.");
      if (branch === defaultBranch) {
        throw new Error(
          `push_repository doesn't push ${defaultBranch}. Create a branch (git switch -c ${this.#git.workBranch}) and push again.`
        );
      }
      await this.#validBranch(branch);

      if (await this.#isDirty(dir, signal)) {
        await this.#run(["add", "-A"], dir, PUSH_TIMEOUT_MS, signal);
        await this.#run(
          ["commit", "-m", message || `Changes from ${this.#agentName}`],
          dir,
          PUSH_TIMEOUT_MS,
          signal,
          undefined,
          this.#git.author
        );
      }

      const commits = await this.#commitsToPush(dir, branch, defaultBranch, signal);
      try {
        await this.#push(dir, branch, access, signal);
      } catch (err) {
        throw new Error(pushFailure(err));
      }
      const head = (await this.#head(dir, signal)) ?? "";
      await this.#backend.reportGitState({
        repositories: [
          {
            repository: name,
            branch,
            baseBranch: this.#clones.get(name)?.baseBranch ?? defaultBranch,
            pushedSha: head || null,
          },
        ],
      });
      this.#clones.set(name, {
        url,
        copy: copyOf(id),
        defaultBranch,
        branch,
        baseBranch: this.#clones.get(name)?.baseBranch ?? defaultBranch,
      });

      const links = webLinks(url, branch, defaultBranch);
      const short = head.slice(0, 7);
      return [
        `Pushed ${commits} ${commits === 1 ? "commit" : "commits"} to ${branch} (${short}).`,
        ...(links ? [`Branch: ${links.branch}`, ...(links.compare ? [`Open a pull request: ${links.compare}`] : [])] : []),
      ].join("\n");
    });
  }

  /** Returns what the agent should know about it, if anything. */
  async #clone(name: string, state: CloneState, signal: AbortSignal, auth: NetworkAuth): Promise<string | null> {
    const { url, copy, defaultBranch, branch, baseBranch } = state;
    let note: string | null = null;
    this.#onStep(`Cloning ${name}`);
    // It gets its name when it is complete: the directory may outlive a run
    // that is killed here, and half a clone looks like one with deleted files.
    const parent = await mkdtemp(path.join(this.#workdir, UNFINISHED));
    const dir = path.join(parent, name);
    try {
      const clone = async (...options: string[]) => {
        await this.#run(
          ["clone", "--filter=blob:none", "--no-checkout", ...options, "--", url, dir],
          this.#workdir,
          CLONE_TIMEOUT_MS,
          signal,
          auth
        );
        const prepared = await this.#takeOverPrepared(name, dir, state, signal, auth);
        note = prepared.note;
        if (!prepared.done) await this.#checkout(dir, branch, baseBranch, defaultBranch, signal, auth);
      };
      if (copy && (await exists(copy)) && (await this.#isSound(copy))) {
        try {
          await clone("--reference", copy);
        } catch (err) {
          if (signal.aborted) throw err;
          // Perhaps the copy's fault. If not, this fails too, and says why.
          this.#log(`Couldn't clone ${name} from the worker's copy, downloading all of it:`, shortError(err));
          await rm(dir, { recursive: true, force: true });
          await clone();
        }
      } else {
        await clone();
      }
      await moveTo(dir, path.join(this.#workdir, name));
      return note;
    } finally {
      await rm(parent, { recursive: true, force: true }).catch(() => {});
    }
  }

  /**
   * Start a new clone from the folder that the workspace's image has for the
   * repository. Not `done`: there is none, or it can't be used, and the clone is
   * still without files.
   */
  async #takeOverPrepared(
    name: string,
    dir: string,
    { branch, baseBranch, defaultBranch }: CloneState,
    signal: AbortSignal,
    auth: NetworkAuth
  ): Promise<{ done: boolean; note: string | null }> {
    const folder = await preparedFolder(name);
    const start = folder && (await this.#startOf(dir, branch, baseBranch, defaultBranch, signal));
    if (!start) return { done: false, note: null };
    this.#onStep(`Copying ${name} from the workspace's image`);
    try {
      const note = await takeOver(folder, {
        dir,
        start,
        signal,
        run: (args) => this.#run(args, dir, FETCH_TIMEOUT_MS, signal),
        checkOut: () => this.#checkout(dir, branch, baseBranch, defaultBranch, signal, auth, ["--force"]),
      });
      return { done: true, note };
    } catch (err) {
      if (signal.aborted) throw err;
      const reason = shortError(err);
      this.#log(`Couldn't use the image's folder for ${name}:`, reason);
      await emptyClone(dir);
      return {
        done: false,
        note: `This workspace's image has a folder ready for it, which couldn't be used: ${reason}. So this is an ordinary clone, without packages or build output.`,
      };
    }
  }

  /** The ref that `#checkout` takes the files from. Null: the repository is empty. */
  async #startOf(
    dir: string,
    branch: string,
    baseBranch: string,
    defaultBranch: string,
    signal: AbortSignal
  ): Promise<string | null> {
    // A branch the host doesn't have (a typo, or one renamed since) still
    // starts from real code: the remote's HEAD is its default branch.
    const refs = [branch, baseBranch, defaultBranch, "HEAD"].map((each) => `refs/remotes/origin/${each}`);
    for (const ref of new Set(refs)) if (await this.#hasRef(dir, ref, signal)) return ref;
    return null;
  }

  /** Check out `branch`, creating it from `baseBranch` (or the default) when it is new. */
  async #checkout(
    dir: string,
    branch: string,
    baseBranch: string,
    defaultBranch: string,
    signal: AbortSignal,
    auth: NetworkAuth,
    options: readonly string[] = []
  ): Promise<void> {
    await this.#validBranch(branch);
    const start = await this.#startOf(dir, branch, baseBranch, defaultBranch, signal);
    if (start === `refs/remotes/origin/${branch}`) {
      await this.#run(
        ["checkout", ...options, "-B", branch, "--track", `origin/${branch}`],
        dir,
        FETCH_TIMEOUT_MS,
        signal,
        auth
      );
      return;
    }
    if (start) {
      await this.#run(["checkout", ...options, "-B", branch, start], dir, FETCH_TIMEOUT_MS, signal, auth);
      return;
    }
    // An empty repository: start the first branch on an unborn HEAD.
    await this.#run(["checkout", "--orphan", branch], dir, FETCH_TIMEOUT_MS, signal);
  }

  async #configureUser(dir: string) {
    await this.#run(["config", "user.name", this.#git.author.name], dir, 10_000, AbortSignal.timeout(10_000));
    await this.#run(["config", "user.email", this.#git.author.email], dir, 10_000, AbortSignal.timeout(10_000));
  }

  async #push(
    dir: string,
    branch: string,
    access: Extract<GitAccessResponse, { ok: true }>,
    signal: AbortSignal
  ): Promise<void> {
    await this.#run(
      ["push", "--porcelain", "-u", "origin", `HEAD:refs/heads/${branch}`],
      dir,
      PUSH_TIMEOUT_MS,
      signal,
      this.#auth(access)
    );
  }

  async #requireClone(name: string, dir: string, { id, url }: { id?: string; url: string }) {
    if (!(await exists(dir))) throw new Error(`Clone ${name} first with clone_repository.`);
    const check = await this.#check(dir, { url, copy: copyOf(id) });
    if (!check.ok) throw new Error(check.problem);
  }

  async #finalizeBranch(dir: string, signal: AbortSignal): Promise<string> {
    const base = this.#git.workBranch;
    if (!(await this.#hasRef(dir, `refs/heads/${base}`, signal))) return base;
    const suffix = this.#runId.slice(0, 6);
    const candidate = `${base}-${suffix}`;
    if (!(await this.#hasRef(dir, `refs/heads/${candidate}`, signal))) return candidate;
    return `${candidate}-${Date.now().toString(36)}`;
  }

  async #commitsToPush(
    dir: string,
    branch: string,
    defaultBranch: string,
    signal: AbortSignal
  ): Promise<number> {
    const upstream = `refs/remotes/origin/${branch}`;
    const base = `refs/remotes/origin/${defaultBranch}`;
    const range = (await this.#hasRef(dir, upstream, signal))
      ? `${upstream}..HEAD`
      : (await this.#hasRef(dir, base, signal))
        ? `${base}..HEAD`
        : "HEAD";
    const { stdout } = await this.#run(["rev-list", "--count", range], dir, 30_000, signal);
    const count = Number(stdout.trim());
    return Number.isFinite(count) ? count : 0;
  }

  async #isDirty(dir: string, signal: AbortSignal): Promise<boolean> {
    const { stdout } = await this.#run(["status", "--porcelain"], dir, 30_000, signal);
    return stdout.trim().length > 0;
  }

  async #head(dir: string, signal: AbortSignal): Promise<string | null> {
    return this.#refSha(dir, "HEAD", signal);
  }

  async #refSha(dir: string, ref: string, signal: AbortSignal): Promise<string | null> {
    try {
      const { stdout } = await this.#run(
        ["rev-parse", "--verify", "--quiet", ref],
        dir,
        30_000,
        signal
      );
      return stdout.trim() || null;
    } catch {
      return null;
    }
  }

  async #hasRef(dir: string, ref: string, signal: AbortSignal): Promise<boolean> {
    return (await this.#refSha(dir, ref, signal)) !== null;
  }

  async #currentBranch(dir: string, signal: AbortSignal): Promise<string | null> {
    try {
      const { stdout } = await this.#run(
        ["symbolic-ref", "--quiet", "--short", "HEAD"],
        dir,
        30_000,
        signal
      );
      return stdout.trim() || null;
    } catch {
      return null;
    }
  }

  async #remoteRefs(dir: string, signal: AbortSignal): Promise<Map<string, string>> {
    const { stdout } = await this.#run(
      ["for-each-ref", "--format=%(refname) %(objectname)", "refs/remotes/origin"],
      dir,
      30_000,
      signal
    );
    const refs = new Map<string, string>();
    for (const line of stdout.split(/\r?\n/)) {
      const [ref, sha] = line.trim().split(" ");
      if (ref && sha) refs.set(ref, sha);
    }
    return refs;
  }

  async #validBranch(branch: string): Promise<void> {
    // The same rules as `check-ref-format`, before asking git itself (below).
    if (!isBranchName(branch)) throw new Error(`"${branch}" isn't a valid branch name.`);
    await this.#run(["check-ref-format", "--branch", branch], this.#workdir, 10_000, AbortSignal.timeout(10_000));
  }

  async #run(
    args: string[],
    cwd: string,
    timeoutMs: number,
    signal: AbortSignal,
    auth?: NetworkAuth,
    author?: { name: string; email: string }
  ): Promise<{ stdout: string; stderr: string }> {
    return runGit(args, {
      cwd,
      hooksDir: this.#hooksDir!,
      timeoutMs,
      signal,
      ...(auth && { auth }),
      ...(author && { author }),
    });
  }

  #auth(access: Extract<GitAccessResponse, { ok: true }>): NetworkAuth {
    if (!access.auth) return undefined;
    return { origin: originOf(access.repository.url), ...access.auth };
  }

  #tool(fn: () => Promise<string>): Promise<{ text: string; isError: boolean }> {
    const limit = (text: string) =>
      text.length > MAX_TOOL_OUTPUT_CHARS
        ? `${text.slice(0, MAX_TOOL_OUTPUT_CHARS)}\n… (${text.length - MAX_TOOL_OUTPUT_CHARS} more characters)`
        : text;
    return fn().then(
      (text) => ({ text: limit(text), isError: false }),
      (err) => ({ text: limit(errorMessage(err)), isError: true })
    );
  }

  async #withLock<T>(name: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.#locks.get(name) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chain = previous.then(() => gate);
    this.#locks.set(name, chain);
    await previous.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
      if (this.#locks.get(name) === chain) this.#locks.delete(name);
    }
  }
}

/**
 * The environment the agent's shell inherits: git never prompts, and no
 * credential helper answers, so a shell `git fetch` fails at once instead of
 * waiting for the host's Git Credential Manager or keychain. Guarded mode
 * recognises this setting by its content (`credentialEnvNames`).
 */
export function prepareAgentGitEnvironment() {
  // The count below ends the use of any the runner was started with, but their
  // values, perhaps passwords, would stay for every command to see.
  for (const name of Object.keys(process.env)) {
    if (/^GIT_CONFIG_(KEY|VALUE)_\d+$/i.test(name)) delete process.env[name];
  }
  process.env.GIT_TERMINAL_PROMPT = "0";
  process.env.GCM_INTERACTIVE = "never";
  process.env.GIT_CONFIG_COUNT = "1";
  process.env.GIT_CONFIG_KEY_0 = "credential.helper";
  process.env.GIT_CONFIG_VALUE_0 = "";
}

function repositoryName(value: unknown): string {
  if (!isRepositoryName(value)) {
    throw new Error("`repository` must be a repository name from list_repositories.");
  }
  return value;
}

function optionalBranch(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value.trim()) throw new Error("A branch name must be text.");
  return value.trim();
}

const exists = (target: string) =>
  lstat(target).then(
    () => true,
    () => false
  );

/** `rename`, again when Windows still looks at the new files. */
async function moveTo(from: string, to: string): Promise<void> {
  for (let tries = 1; ; tries++) {
    try {
      return await rename(from, to);
    } catch (err) {
      const { code } = err as NodeJS.ErrnoException;
      if (process.platform !== "win32" || tries > 10 || !["EPERM", "EACCES", "EBUSY"].includes(code ?? "")) throw err;
      await new Promise((resolve) => setTimeout(resolve, 100 * tries));
    }
  }
}

/** Error text for a log line or the environment: redacted and bounded. */
const shortError = (err: unknown) => {
  const message = redact(errorMessage(err), []);
  return message.length > 1_000 ? `${message.slice(0, 1_000)}…` : message;
};

const originOf = (url: string) => {
  const parsed = new URL(url);
  return `${parsed.protocol}//${parsed.host}`;
};

/**
 * The refs a push was refused for, as `git push --porcelain` reports them:
 * `!<TAB>from:to<TAB>[remote rejected] (reason)`. Porcelain mode writes these
 * to stdout, so stderr alone says only "failed to push some refs".
 */
function rejectedRefs(err: unknown): string[] {
  const stdout = err instanceof GitError ? err.stdout : "";
  return stdout
    .split(/\r?\n/)
    .filter((line) => line.startsWith("!\t"))
    .map((line) => line.split("\t").slice(2).join(" ").trim())
    .filter(Boolean);
}

/**
 * GitHub refuses a push that changes `.github/workflows` unless the token may
 * change workflows: a GitHub App token needs `workflows: write`, a personal
 * access token or OAuth token the `workflow` scope.
 */
const WORKFLOW_REFUSAL = /refusing to allow an? (.+?) to create or update workflow `([^`]+)`/i;

/** Turn git's rejection into the sentence the agent should relay. */
export function pushFailure(err: unknown): string {
  const stderr = errorMessage(err);
  const rejections = rejectedRefs(err);
  const message = rejections.length ? `${rejections.join("\n")}\n${stderr}` : stderr;

  const workflow = WORKFLOW_REFUSAL.exec(message);
  if (workflow) {
    const [, actor, file] = workflow;
    const why = /github app/i.test(actor)
      ? `the user's GitHub connection doesn't let agents change workflow files. They can turn on "Agents may change workflow files" in Settings → Git access (edit the GitHub connection)`
      : `the user's access token can't change workflow files. Give it "Workflows: Read and write" (fine-grained token) or the workflow scope (classic token) on GitHub`;
    return `GitHub refused the push because it changes ${file} (workflow changes merged in from another branch count too), and ${why}; then push again. Tell the user.`;
  }
  if (/non-fast-forward|fetch first|\[rejected\]|updates were rejected|remote contains work/i.test(message)) {
    return "The remote branch has commits you don't have. Run fetch_repository, rebase or merge, then push again.";
  }
  return message;
}
