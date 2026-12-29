// A session's pull request: opening it on GitHub through the API, merging it,
// and handing a merge conflict to a subagent of the same session. Nothing here runs git: the branch must already be
// pushed, and a conflict is fixed by a worker agent in a child session that
// pushes the session's branch.
//
// The workspace's "automatic merge" setting lives here
// too: when a run finishes, its pushed branches are merged into the default
// branch through GitHub's branch-merge API, with no pull request. Conflicts
// start the same fixer, and a pull request is opened only when GitHub won't
// merge the branch directly.
//
// With the workspace's "wait for GitHub Actions" setting on, a merge into the
// default branch stays queued until the workflows on its commit have passed
// (`ci-watch.ts`), and exactly that commit is merged.
//
// The same queue merges a delegated subagent's branches into its manager's
// branch when it completes, whatever the setting. The
// default branch only moves for a chat session's branch: by a person, or by
// the setting.
//
// The panel's "Create pull request" and "Merge" buttons call this. The pull
// request lives on the session's `session_repositories` row, so a snapshot
// shows it, and `repository-updated` events keep every open tab in step.
import { and, asc, eq, inArray, isNotNull, lt, not, sql } from "drizzle-orm";

import type {
  SessionAutoMerge,
  SessionPullRequest,
  SessionRepository,
} from "@apex/protocol/git";
import {
  isManagerSessionKind,
  type MergePullRequestResponse,
  type PullRequestTargetInput,
} from "@apex/protocol/sessions";

import { heldByCi, startCiWatch } from "./ci-watch.ts";
import { ago, db, isUuid, type Tx } from "./db/index.ts";
import {
  repositories,
  sessionRepositories,
  sessions,
  subagents,
  type RepositoryRow,
  type SessionRow,
  type SubagentRow,
  workspaces,
} from "./db/schema.ts";
import {
  repositoryApiToken,
  sessionRepositoryFor,
  touchRepositoryAccess,
  withoutMergedPullRequest,
  workBranchFor,
} from "./git-store.ts";
import { GitStoreError } from "./git-store-error.ts";
import { writableBy } from "./session-access.ts";
import {
  branchSha,
  createBranch,
  createPullRequest,
  deleteBranch,
  findPullRequest,
  getPullRequest,
  GitHubAppError,
  type GitHubApiToken,
  type GitHubPermissions,
  type GitHubPullRequest,
  type GitHubRepositoryRef,
  hasConflicts,
  mergeBranch,
  type MergeMethod,
  type MergePullRequestResult,
  mergePullRequest,
} from "./github-app.ts";
import {
  appendEvents,
  DEFAULT_SESSION_TITLE,
  lockSession,
} from "./sessions-store.ts";
import {
  hasActiveSubagents,
  mergesIntoSessionInFlight,
  spawnMergeConflictSubagent,
  subagentView,
  SubagentError,
} from "./subagents.ts";

/** A problem for people, with the status the route returns. */
export class PullRequestError extends Error {
  readonly status: number;
  
  constructor(
    message: string,
    status: number
  ) {
    super(message);
    this.status = status;
    this.name = "PullRequestError";
  }
}

const NO_PUSH =
  "Nothing has been pushed from this session yet. The agent pushes as it works; once it does, try again.";
const NOT_GITHUB =
  "ApexBuild opens and merges pull requests through GitHub's API, so the repository has to be on github.com.";

/** What a target is, as one transaction read it. */
type Target = {
  session: SessionRow & { workspaceId: string };
  repository: RepositoryRow;
  branch: string;
  baseBranch: string;
  pushedSha: string | null;
  pullRequest: {
    number: number;
    state: SessionPullRequest["state"] | null;
    mergeable: boolean | null;
    conflictSubagentId: string | null;
  } | null;
};

/** The session's repository to work on: `repositoryId`, or the primary one (first by name). */
async function loadTarget(
  tx: Tx,
  sessionId: string,
  workspaceId: string,
  userId: string,
  repositoryId?: string
): Promise<Target> {
  if (!isUuid(sessionId)) throw new PullRequestError("Session not found", 404);
  if (repositoryId !== undefined && !isUuid(repositoryId)) {
    throw new PullRequestError("That repository isn't one this session works on.", 404);
  }
  const [session] = await tx
    .select()
    .from(sessions)
    .where(
      and(
        eq(sessions.id, sessionId),
        eq(sessions.workspaceId, workspaceId),
        writableBy(userId)
      )
    );
  if (!session) throw new PullRequestError("Session not found", 404);
  const sessionWorkspaceId = session.workspaceId;
  if (!sessionWorkspaceId) throw new PullRequestError("Session not found", 404);
  if (!isManagerSessionKind(session.kind)) {
    throw new PullRequestError("This conversation is read-only.", 409);
  }

  const rows = await tx
    .select({
      repository: repositories,
      branch: sessionRepositories.branch,
      baseBranch: sessionRepositories.baseBranch,
      pushedSha: sessionRepositories.pushedSha,
      number: sessionRepositories.pullRequestNumber,
      state: sessionRepositories.pullRequestState,
      mergeable: sessionRepositories.pullRequestMergeable,
      conflictSubagentId: sessionRepositories.conflictSubagentId,
    })
    .from(sessionRepositories)
    .innerJoin(repositories, eq(repositories.id, sessionRepositories.repositoryId))
    .where(
      and(
        eq(sessionRepositories.sessionId, sessionId),
        eq(repositories.workspaceId, workspaceId)
      )
    )
    .orderBy(asc(repositories.name));
  if (!rows.length) {
    throw new PullRequestError(
      "This session has no repository to open a pull request from.",
      400
    );
  }
  const row = repositoryId ? rows.find((r) => r.repository.id === repositoryId) : rows[0];
  if (!row) {
    throw new PullRequestError("That repository isn't one this session works on.", 404);
  }
  return {
    session: { ...session, workspaceId: sessionWorkspaceId },
    repository: row.repository,
    branch: row.branch,
    baseBranch: row.baseBranch,
    pushedSha: row.pushedSha,
    pullRequest:
      row.number !== null
        ? {
            number: row.number,
            state: row.state,
            mergeable: row.mergeable,
            conflictSubagentId: row.conflictSubagentId,
          }
        : null,
  };
}

/** `owner` and `repo` of a github.com repository URL. */
export function parseGitHubUrl(url: string): GitHubRepositoryRef {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new PullRequestError(NOT_GITHUB, 400);
  }
  const segments = parsed.pathname
    .replace(/\/+$/, "")
    .replace(/\.git$/, "")
    .split("/")
    .filter(Boolean);
  if (parsed.host !== "github.com" || segments.length !== 2) {
    throw new PullRequestError(NOT_GITHUB, 400);
  }
  return { owner: segments[0], repo: segments[1] };
}

/**
 * A token for the GitHub API on one repository, from the git access of the
 * session's person: whoever's work is opened or
 * merged. A GitHub App connection gets one minted with exactly
 * `permissions`; a stored token is used as it is, so it needs the scopes
 * itself. Throws `PullRequestError`.
 */
async function apiToken(
  repository: RepositoryRow,
  userId: string | null,
  permissions: GitHubPermissions
): Promise<GitHubApiToken> {
  try {
    const token = await repositoryApiToken(userId, repository, permissions);
    return { token };
  } catch (err) {
    if (err instanceof GitStoreError) throw new PullRequestError(err.message, err.status);
    if (err instanceof GitHubAppError) throw new PullRequestError(err.message, err.status);
    // A SecretError: the key that encrypted the token can't read it.
    throw new PullRequestError(
      `The access token for ${repository.name} can't be read with the current key${err instanceof Error ? `: ${err.message}` : ""}. Its owner can replace it in Settings → Git access.`,
      409
    );
  }
}

/** The pull request's title: the session's, which is generated from its first message. */
function titleOf(session: { title: string }, branch: string): string {
  const title = session.title.trim();
  return (title && title !== DEFAULT_SESSION_TITLE ? title : branch).slice(0, 200);
}

function bodyOf(session: { title: string }, branch: string): string {
  return `Opened by ApexBuild from the session "${titleOf(session, branch)}".\n\nThe branch \`${branch}\` was written by the agent in that session.`;
}

/**
 * Remember what GitHub said about the pull request and tell the panel. The
 * credential's `lastUsedAt` follows, like a git operation's.
 */
async function storePullRequest(
  target: { session: SessionRow & { workspaceId: string }; repository: RepositoryRow },
  pr: GitHubPullRequest,
  options: { opened?: boolean } = {}
): Promise<SessionRepository> {
  return db().transaction(async (tx) => {
    const session = await lockSession(tx, target.session.id);
    if (!session) {
      throw new PullRequestError("Session not found", 404);
    }
    await tx
      .update(sessionRepositories)
      .set({
        pullRequestNumber: pr.number,
        pullRequestUrl: pr.url,
        pullRequestTitle: pr.title,
        pullRequestState: pr.merged ? "merged" : pr.state,
        pullRequestMergeable: pr.mergeable,
        // The pull request is the result now: its card says merged.
        ...(pr.merged && {
          autoMergeState: null,
          autoMergeSha: null,
          autoMergeError: null,
        }),
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(sessionRepositories.sessionId, target.session.id),
          eq(sessionRepositories.repositoryId, target.repository.id)
        )
      );
    await touchRepositoryAccess(tx, session.userId, target.repository.id);
    // The workflows that run on pull requests start now, on the same commit.
    if (options.opened) {
      await startCiWatch(tx, target.session.id, target.repository.id, { again: true });
    }
    const repository = await sessionRepositoryFor(
      tx,
      target.session.id,
      target.session.workspaceId,
      target.repository.id
    );
    if (!repository) {
      throw new PullRequestError("That repository isn't one this session works on.", 404);
    }
    await appendEvents(tx, target.session.id, [{ type: "repository-updated", repository }]);
    return repository;
  });
}

/**
 * Open the session's pull request: `<branch>` into its base branch, titled
 * with the session's title. Opening one that exists (stored, or GitHub's
 * "already exists") returns the existing one instead of failing.
 */
export async function createSessionPullRequest(
  sessionId: string,
  workspaceId: string,
  userId: string,
  input: PullRequestTargetInput = {}
): Promise<SessionRepository> {
  const target = await db().transaction((tx) =>
    loadTarget(tx, sessionId, workspaceId, userId, input.repositoryId)
  );
  const { owner, repo } = parseGitHubUrl(target.repository.url);
  if (target.repository.readOnly) {
    throw new PullRequestError(
      `${target.repository.name} is read-only in this workspace, so ApexBuild won't open a pull request for it. A workspace admin can turn that off in Workspace → Repositories.`,
      409
    );
  }
  if (!target.pushedSha) throw new PullRequestError(NO_PUSH, 400);

  // Already opened: read it again (it may have been merged on GitHub) rather
  // than letting GitHub refuse a second one.
  if (target.pullRequest) {
    const auth = await apiToken(target.repository, target.session.userId, { pull_requests: "read" });
    const existing = await getPullRequest(auth, {
      owner,
      repo,
      number: target.pullRequest.number,
    }).catch((err: unknown) => {
      // Deleted on GitHub: forget it below and open a new one.
      if (err instanceof GitHubAppError && err.status === 404) return null;
      throw err;
    });
    if (existing) return storePullRequest(target, existing);
  }

  // GitHub's docs list only pull_requests for this, but without contents it
  // can't read the branches and refuses: "not all refs are readable".
  const auth = await apiToken(target.repository, target.session.userId, {
    pull_requests: "write",
    contents: "read",
  });
  let pr: GitHubPullRequest;
  try {
    pr = await createPullRequest(auth, {
      owner,
      repo,
      head: target.branch,
      base: target.baseBranch,
      title: titleOf(target.session, target.branch),
      body: bodyOf(target.session, target.branch),
    });
  } catch (err) {
    // "A pull request already exists for owner:branch": use that one.
    if (err instanceof GitHubAppError && err.status === 422) {
      const existing = await findPullRequest(auth, {
        owner,
        repo,
        head: target.branch,
        base: target.baseBranch,
      }).catch(() => null);
      if (existing) return storePullRequest(target, existing);
    }
    if (!(err instanceof GitHubAppError)) throw err;
    // The panel shows the message, but nothing else keeps it: log what was asked and what GitHub said.
    console.warn(
      `[pull-requests] GitHub didn't open ${owner}/${repo} ${target.branch} → ${target.baseBranch} (session ${target.session.id}, pushed ${target.pushedSha}): ${err.message}`
    );
    throw new PullRequestError(err.message, err.status);
  }
  return storePullRequest(target, pr, { opened: true });
}

/** The methods to try, in GitHub's default order: a repository may allow only one. */
const MERGE_METHODS: MergeMethod[] = ["merge", "squash", "rebase"];

async function mergeWithFallback(
  auth: GitHubApiToken,
  request: GitHubRepositoryRef & { number: number; sha?: string }
): Promise<MergePullRequestResult> {
  let last: MergePullRequestResult | null = null;
  for (const method of MERGE_METHODS) {
    const result = await mergePullRequest(auth, { ...request, method });
    last = result;
    if (result.merged || result.reason !== "blocked") return result;
    // "Merge method merge commits are not allowed on this repository."
    if (!/not allowed|not permitted|merge method/i.test(result.message)) return result;
  }
  return last!;
}

/**
 * Delete a branch whose work just merged, when the repository asks for it
 * (Workspace → Repositories). Nothing is lost: the
 * commits are in the branch it merged into, and the session's next push
 * recreates the branch when it has new work.
 *
 * Cleanup never turns a merge into a failure: a refusal is logged and the
 * branch stays. `sha` guards the delete: a branch that moved after the merge
 * is somebody's new work, not a leftover.
 */
async function deleteMergedBranch(
  auth: GitHubApiToken,
  repository: RepositoryRow,
  merged: { branch: string; sha: string | null }
): Promise<boolean> {
  if (!repository.deleteBranchAfterMerge || repository.readOnly) return false;
  let owner: string;
  let repo: string;
  try {
    ({ owner, repo } = parseGitHubUrl(repository.url));
  } catch {
    // Not on github.com: the merge paths that get here already said so.
    return false;
  }
  try {
    // Without the merged commit there is nothing to compare the branch with:
    // deleting it would be a guess at what it holds.
    if (!merged.sha) return false;
    const tip = await branchSha(auth, { owner, repo, branch: merged.branch });
    // Gone already, or the token can't see it: nothing to clean up.
    if (tip === null) return false;
    if (tip !== merged.sha) {
      console.error(
        `[branch-cleanup] ${repository.name}: ${merged.branch} moved after the merge, so it stays.`
      );
      return false;
    }
    const result = await deleteBranch(auth, { owner, repo, branch: merged.branch });
    if (result.deleted) return true;
    if (result.reason === "blocked") {
      console.error(
        `[branch-cleanup] ${repository.name}: ${merged.branch} stays: ${result.message}`
      );
    }
    return false;
  } catch (err) {
    console.error(
      `[branch-cleanup] Deleting ${merged.branch} of ${repository.name} failed:`,
      err
    );
    return false;
  }
}

/**
 * Merge the session's pull request, or start the subagent that fixes its
 * conflicts. Merging again when the subagent has pushed completes it.
 */
export async function mergeSessionPullRequest(
  sessionId: string,
  workspaceId: string,
  userId: string,
  input: PullRequestTargetInput = {}
): Promise<MergePullRequestResponse> {
  const target = await db().transaction((tx) =>
    loadTarget(tx, sessionId, workspaceId, userId, input.repositoryId)
  );
  if (!target.pullRequest) {
    throw new PullRequestError("This session has no pull request yet. Open one first.", 400);
  }
  const { owner, repo } = parseGitHubUrl(target.repository.url);
  if (target.repository.readOnly) {
    throw new PullRequestError(
      `${target.repository.name} is read-only in this workspace, so ApexBuild won't merge changes into it. A workspace admin can turn that off in Workspace → Repositories.`,
      409
    );
  }
  const auth = await apiToken(target.repository, target.session.userId, {
    pull_requests: "write",
    contents: "write",
  });
  const pr = await getPullRequest(auth, { owner, repo, number: target.pullRequest.number });

  if (pr.merged) {
    const repository = await storePullRequest(target, pr);
    const deleted = await deleteMergedBranch(auth, target.repository, {
      branch: target.branch,
      sha: target.pushedSha,
    });
    return {
      repository,
      merged: true,
      conflict: false,
      message: `Pull request #${pr.number} was already merged.${deleted ? ` Deleted the branch ${target.branch}.` : ""}`,
      subagent: null,
    };
  }
  if (pr.state !== "open") {
    await storePullRequest(target, pr);
    throw new PullRequestError(
      `Pull request #${pr.number} is closed on GitHub. Reopen it there, or open a new one from another branch.`,
      409
    );
  }
  if (hasConflicts(pr)) {
    return startConflictFixForPerson(target, pr, "The branch conflicts with the base branch.");
  }

  const result = await mergeWithFallback(auth, { owner, repo, number: pr.number });
  if (result.merged) {
    const repository = await storePullRequest(target, { ...pr, state: "closed", merged: true });
    const deleted = await deleteMergedBranch(auth, target.repository, {
      branch: target.branch,
      sha: target.pushedSha,
    });
    return {
      repository,
      merged: true,
      conflict: false,
      message: `Merged pull request #${pr.number}${result.sha ? ` as ${result.sha.slice(0, 7)}` : ""}.${deleted ? ` Deleted the branch ${target.branch}.` : ""}`,
      subagent: null,
    };
  }
  if (result.reason !== "conflict") throw new PullRequestError(result.message, 409);

  // GitHub's 405 doesn't say whether the branches conflict or a rule blocks
  // the merge; read the pull request once more before starting an agent.
  const fresh = await getPullRequest(auth, { owner, repo, number: pr.number }).catch(() => null);
  if (fresh && !hasConflicts(fresh)) {
    await storePullRequest(target, fresh).catch(() => null);
    throw new PullRequestError(result.message, 409);
  }
  return startConflictFixForPerson(target, fresh ?? pr, result.message);
}

/** A repository a conflict fixer works on, with its session. */
type ConflictFixTarget = {
  /** The session whose row (and branch) it is. */
  session: SessionRow & { workspaceId: string };
  repository: RepositoryRow;
  branch: string;
  /** The branch merged into `branch`: the default branch, or the manager's. */
  baseBranch: string;
  /**
   * The chat session the fixer is a subagent of, when that isn't `session`:
   * for a subagent's merge into its manager's branch, the manager's session.
   */
  parent?: SessionRow;
};

type ConflictFixOutcome = {
  repository: SessionRepository;
  subagent: Awaited<ReturnType<typeof subagentView>>;
  started: boolean;
};

/**
 * Start the subagent that resolves the conflict (or reuse the one still
 * working on it). With `automatic`, the row is marked as an automatic merge
 * conflict and the attempt is counted. One fixer per session and repository
 * at a time: a second Merge click while it runs doesn't start another agent.
 */
async function startConflictFix(
  target: ConflictFixTarget,
  pr: GitHubPullRequest | null,
  options: { automatic?: boolean } = {}
): Promise<ConflictFixOutcome> {
  return db().transaction(async (tx) => {
    await lockSession(tx, target.session.id);
    const [row] = await tx
      .select({
        conflictSubagentId: sessionRepositories.conflictSubagentId,
        autoMergeAttempts: sessionRepositories.autoMergeAttempts,
      })
      .from(sessionRepositories)
      .where(
        and(
          eq(sessionRepositories.sessionId, target.session.id),
          eq(sessionRepositories.repositoryId, target.repository.id)
        )
      );
    if (!row) {
      throw new PullRequestError("That repository isn't one this session works on.", 404);
    }

    let current: SubagentRow | null = null;
    let reused = false;
    if (row.conflictSubagentId) {
      const [found] = await tx
        .select()
        .from(subagents)
        .where(eq(subagents.id, row.conflictSubagentId));
      if (found && (found.status === "queued" || found.status === "running")) {
        current = found;
        reused = true;
      }
    }

    if (!current && options.automatic && row.autoMergeAttempts >= MAX_AUTO_MERGE_ATTEMPTS) {
      throw new PullRequestError(
        `Automatic merge stopped: ${target.branch} still conflicts with ${target.baseBranch} after ${MAX_AUTO_MERGE_ATTEMPTS} attempts. Merge it by hand, or push a fix and run again.`,
        409
      );
    }

    if (!current) {
      let spawned: SubagentRow;
      // Subagents are one level deep: a subagent's conflict is fixed by
      // another subagent of its manager, which reports to that manager.
      const parent = target.parent ?? target.session;
      try {
        spawned = await spawnMergeConflictSubagent(tx, {
          parent,
          repository: {
            id: target.repository.id,
            name: target.repository.name,
            branch: target.branch,
            baseBranch: target.baseBranch,
          },
          pullRequest: pr ? { number: pr.number, url: pr.url } : null,
          manager: parent.agent?.manager.name ?? "ApexBuild",
        });
      } catch (err) {
        // No worker agent, or too many subagents: people need the reason.
        if (err instanceof SubagentError) throw new PullRequestError(err.message, err.status);
        throw err;
      }
      await tx
        .update(sessionRepositories)
        .set({
          conflictSubagentId: spawned.id,
          pullRequestMergeable: pr ? false : null,
          // The fixer is the merge's holder now: the
          // platform doesn't touch the row, and another merger waits.
          mergeClaimSessionId: spawned.sessionId,
          mergeClaimAgent: spawned.agentName,
          mergeClaimAt: new Date(),
          ...(options.automatic && {
            autoMergeState: "conflict",
            autoMergeInto: target.baseBranch,
            autoMergeError: null,
            autoMergeAt: new Date(),
            autoMergeAttempts: sql`${sessionRepositories.autoMergeAttempts} + 1`,
          }),
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(sessionRepositories.sessionId, target.session.id),
            eq(sessionRepositories.repositoryId, target.repository.id)
          )
        );
      current = spawned;
    } else if (options.automatic) {
      // The row already points at the running fixer; keep the panel's state in step.
      await tx
        .update(sessionRepositories)
        .set({
          autoMergeState: "conflict",
          autoMergeInto: target.baseBranch,
          autoMergeError: null,
          autoMergeAt: new Date(),
        })
        .where(
          and(
            eq(sessionRepositories.sessionId, target.session.id),
            eq(sessionRepositories.repositoryId, target.repository.id)
          )
        );
    }

    const repository = await sessionRepositoryFor(
      tx,
      target.session.id,
      target.session.workspaceId,
      target.repository.id
    );
    if (!repository) {
      throw new PullRequestError("That repository isn't one this session works on.", 404);
    }
    if (!reused) {
      await appendEvents(tx, target.session.id, [{ type: "repository-updated", repository }]);
    }
    return {
      repository,
      subagent: await subagentView(tx, current),
      started: !reused,
    };
  });
}

/** The human Merge button's answer when GitHub's branch, or the PR, conflicts. */
async function startConflictFixForPerson(
  target: Target,
  pr: GitHubPullRequest,
  why: string
): Promise<MergePullRequestResponse> {
  const outcome = await startConflictFix(target, pr);
  return {
    repository: outcome.repository,
    merged: false,
    conflict: true,
    message: outcome.started
      ? `${why} Started a subagent to fix it: it merges ${target.baseBranch} into ${target.branch} and pushes. Merge again when it finishes.`
      : `${why} A subagent is already fixing it; merge again when it finishes.`,
    subagent: outcome.subagent,
  };
}

// ---------------------------------------------------------------------------
// Automatic merge (Workspace → Repositories)

/** How many conflict fixers one pushed commit may start before auto-merge gives up. */
export const MAX_AUTO_MERGE_ATTEMPTS = 3;
/** How many repositories one sweep claims; the next tick takes the rest. */
const AUTO_MERGE_BATCH = 4;
/** A `merging` row older than this is requeued: the backend that claimed it stopped. */
const AUTO_MERGE_STALE_MS = 10 * 60_000;
/**
 * An agent's claim older than this is free again:
 * its run ended without finishing the merge, or it stopped talking. A merger's
 * run is the normal end of a claim (`releaseMergeClaimsForSession`).
 */
export const MERGE_CLAIM_STALE_MS = 30 * 60_000;

/**
 * Called when a session's work is finished: mark the repositories it pushed
 * for the sweeper, and start watching GitHub Actions on them when the
 * workspace waits for it (with automatic merge off too: a failure is worth
 * hearing about before a person merges).
 *
 * - A chat session (a manager's run finished): into the default branch, only
 *   when the workspace has automatic merge on.
 * - A delegated subagent's session (it completed): into its manager's branch,
 *   always.
 *
 * Nothing happens when the last result is still current or while a conflict
 * fixer runs.
 */
export async function queueAutoMergeForSession(
  tx: Tx,
  sessionId: string,
  workspaceId: string
): Promise<void> {
  const [session] = await tx
    .select({ kind: sessions.kind, parentSessionId: sessions.parentSessionId })
    .from(sessions)
    .where(eq(sessions.id, sessionId));
  if (session?.kind === "subagent") {
    return queueMergeIntoManager(tx, sessionId, session.parentSessionId, workspaceId);
  }
  if (!session || !isManagerSessionKind(session.kind)) return;

  const [workspace] = await tx
    .select({ autoMerge: workspaces.autoMerge, waitForCi: workspaces.waitForCi })
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId));
  if (!workspace?.autoMerge && !workspace?.waitForCi) return;

  // A run can end while its subagents still work on the same branch. Their
  // pushes show up when the manager's next run finishes (or a fixer adopts
  // one); merging now would land half the work.
  if (await hasActiveSubagents(tx, sessionId)) return;
  // Finished subagents whose branches are still being merged into this one:
  // the wake that follows those merges queues the default branch's.
  if (await mergesIntoSessionInFlight(tx, sessionId)) return;

  const rows = await tx
    .select({
      repositoryId: repositories.id,
      branch: sessionRepositories.branch,
      defaultBranch: repositories.defaultBranch,
      readOnly: repositories.readOnly,
      pushedSha: sessionRepositories.pushedSha,
      state: sessionRepositories.autoMergeState,
      conflictSubagentId: sessionRepositories.conflictSubagentId,
      pullRequestState: sessionRepositories.pullRequestState,
    })
    .from(sessionRepositories)
    .innerJoin(repositories, eq(repositories.id, sessionRepositories.repositoryId))
    .where(
      and(
        eq(sessionRepositories.sessionId, sessionId),
        eq(repositories.workspaceId, workspaceId)
      )
    );
  const ids = rows
    .filter(
      (row) =>
        row.pushedSha !== null &&
        row.branch !== row.defaultBranch &&
        // Null means new work: recordGitState clears the result on a new push.
        row.state === null &&
        !row.conflictSubagentId &&
        row.pullRequestState !== "merged"
    )
    .map((row) => row.repositoryId);
  if (!ids.length) return;

  for (const row of rows.filter((r) => ids.includes(r.repositoryId))) {
    if (workspace.waitForCi && !row.readOnly) {
      await startCiWatch(tx, sessionId, row.repositoryId, { announce: !workspace.autoMerge });
    }
    if (!workspace.autoMerge) continue;
    await markPending(tx, sessionId, workspaceId, row.repositoryId, row.defaultBranch);
  }
}

/** Queue one repository of a session for the sweeper and tell the panel. */
export async function markPending(
  tx: Tx,
  sessionId: string,
  workspaceId: string,
  repositoryId: string,
  into: string
) {
  await tx
    .update(sessionRepositories)
    .set({
      autoMergeState: "pending",
      autoMergeInto: into,
      autoMergeError: null,
      autoMergeAt: new Date(),
    })
    .where(
      and(
        eq(sessionRepositories.sessionId, sessionId),
        eq(sessionRepositories.repositoryId, repositoryId)
      )
    );
  const repository = await sessionRepositoryFor(tx, sessionId, workspaceId, repositoryId);
  if (repository) {
    await appendEvents(tx, sessionId, [{ type: "repository-updated", repository }]);
  }
}

/**
 * A delegated subagent completed: queue every branch it pushed for a merge
 * into its manager's branch. A conflict fixer's push isn't queued here: it
 * belongs to the branch it fixed, which `adoptConflictFixPush` requeues.
 * Failed and cancelled work stays on the subagent's branch.
 */
async function queueMergeIntoManager(
  tx: Tx,
  sessionId: string,
  parentSessionId: string | null,
  workspaceId: string
): Promise<void> {
  if (!parentSessionId) return;
  const [subagent] = await tx
    .select({ status: subagents.status, spawnedByRunId: subagents.spawnedByRunId })
    .from(subagents)
    .where(eq(subagents.sessionId, sessionId));
  if (!subagent || subagent.spawnedByRunId === null || subagent.status !== "completed") return;

  const rows = await tx
    .select({
      repositoryId: repositories.id,
      branch: sessionRepositories.branch,
      defaultBranch: repositories.defaultBranch,
      pushedSha: sessionRepositories.pushedSha,
      state: sessionRepositories.autoMergeState,
      conflictSubagentId: sessionRepositories.conflictSubagentId,
    })
    .from(sessionRepositories)
    .innerJoin(repositories, eq(repositories.id, sessionRepositories.repositoryId))
    .where(
      and(
        eq(sessionRepositories.sessionId, sessionId),
        eq(repositories.workspaceId, workspaceId)
      )
    );
  for (const row of rows) {
    if (
      row.pushedSha === null ||
      row.branch === row.defaultBranch ||
      row.state !== null ||
      row.conflictSubagentId
    ) {
      continue;
    }
    const into = await managerBranchFor(tx, parentSessionId, row.repositoryId, row.defaultBranch);
    await markPending(tx, sessionId, workspaceId, row.repositoryId, into);
  }
}

/**
 * The branch a subagent's work lands on: the manager session's branch in that
 * repository, or the branch it would get (`apex/<id>`) when it has none yet.
 * Never the default branch: that one only moves when a person merges, or with
 * the workspace's automatic merge on.
 */
async function managerBranchFor(
  tx: Tx,
  managerSessionId: string,
  repositoryId: string,
  defaultBranch: string
): Promise<string> {
  const [row] = await tx
    .select({ branch: sessionRepositories.branch })
    .from(sessionRepositories)
    .where(
      and(
        eq(sessionRepositories.sessionId, managerSessionId),
        eq(sessionRepositories.repositoryId, repositoryId)
      )
    );
  return row && row.branch !== defaultBranch ? row.branch : workBranchFor(managerSessionId);
}

/**
 * Merge the repositories whose runs finished, one at a time, every second.
 * Safe to overlap: a row is claimed with a conditional update,
 * and the merge calls GitHub outside any transaction.
 */
export async function sweepAutoMerges(): Promise<void> {
  // One sweep at a time in this instance: a slow GitHub call must not stack
  // ticks, and the run-lease sweeper starts this without waiting for it.
  const state = globalThis as unknown as { __apexAutoMergeSweeping?: boolean };
  if (state.__apexAutoMergeSweeping) return;
  state.__apexAutoMergeSweeping = true;
  try {
    await sweepAutoMergesOnce();
  } finally {
    state.__apexAutoMergeSweeping = false;
  }
}

async function sweepAutoMergesOnce(): Promise<void> {
  // Give back rows whose backend stopped in the middle of a merge, and claims
  // whose agent stopped: the row is somebody else's then.
  await db()
    .update(sessionRepositories)
    .set({ autoMergeState: "pending", autoMergeAt: new Date() })
    .where(
      and(
        eq(sessionRepositories.autoMergeState, "merging"),
        sql`${sessionRepositories.mergeClaimSessionId} is null`,
        lt(
          sessionRepositories.autoMergeAt,
          ago(AUTO_MERGE_STALE_MS)
        )
      )
    );
  await db()
    .update(sessionRepositories)
    .set({
      autoMergeState: "pending",
      autoMergeAt: new Date(),
      mergeClaimSessionId: null,
      mergeClaimAgent: null,
      mergeClaimAt: null,
      mergeNote: "The claim expired; it is queued again.",
    })
    .where(
      and(
        eq(sessionRepositories.autoMergeState, "merging"),
        isNotNull(sessionRepositories.mergeClaimSessionId),
        lt(
          sessionRepositories.mergeClaimAt,
          ago(MERGE_CLAIM_STALE_MS)
        )
      )
    );

  for (let i = 0; i < AUTO_MERGE_BATCH; i++) {
    const claim = await claimAutoMerge();
    if (!claim) return;
    try {
      await autoMergeRepository(claim.sessionId, claim.repositoryId);
    } catch (err) {
      // A bug or a database error: don't leave the row stuck in `merging`.
      console.error(
        `[auto-merge] Merging ${claim.repositoryId} of session ${claim.sessionId} failed:`,
        err
      );
      await finishAutoMerge(
        { sessionId: claim.sessionId, repositoryId: claim.repositoryId },
        { state: "blocked", error: messageOf(err) }
      ).catch((storeError) =>
        console.error("[auto-merge] Recording the failure failed:", storeError)
      );
    }
  }
}

/**
 * A subagent's row whose manager branch can't take a merge right now: the
 * manager has a run (its sandbox would push over the merge, and the runner
 * never force-pushes), or a conflict fixer is working on the manager's branch.
 * Such rows stay `pending` until that ends.
 */
const managerBusy = sql`exists (
  select 1 from ${sessions} c
  join ${sessions} p on p.id = c.parent_session_id
  where c.id = ${sessionRepositories.sessionId}
    and c.kind = 'subagent'
    and (
      p.active_run is not null
      or exists (
        select 1 from ${sessionRepositories} m
        where m.session_id = p.id
          and m.repository_id = ${sessionRepositories.repositoryId}
          and (m.conflict_subagent_id is not null or m.merge_claim_session_id is not null)
      )
    )
)`;

/**
 * Somebody is merging into this row's target right now: an agent claimed a
 * merge into the same branch. A claim older than
 * `MERGE_CLAIM_STALE_MS` is free and doesn't hold anything up.
 */
const targetHeld = sql`exists (
  select 1 from ${sessionRepositories} h
  where h.repository_id = ${sessionRepositories.repositoryId}
    and h.auto_merge_into = ${sessionRepositories.autoMergeInto}
    and h.merge_claim_session_id is not null
    and h.merge_claim_at > now() - ${MERGE_CLAIM_STALE_MS}
)`;

/** The next pending repository, claimed so no other backend takes it too. */
async function claimAutoMerge(): Promise<{ sessionId: string; repositoryId: string } | null> {
  const [pending] = await db()
    .select({
      sessionId: sessionRepositories.sessionId,
      repositoryId: sessionRepositories.repositoryId,
    })
    .from(sessionRepositories)
    .where(
      and(
        eq(sessionRepositories.autoMergeState, "pending"),
        // An agent is merging this one: never both.
        sql`${sessionRepositories.mergeClaimSessionId} is null`,
        not(targetHeld),
        not(managerBusy),
        // Its workflows haven't passed: `ci-watch.ts` looks after it.
        not(heldByCi)
      )
    )
    .orderBy(asc(sessionRepositories.autoMergeAt), asc(sessionRepositories.sessionId))
    .limit(1);
  if (!pending) return null;
  const claimed = await db()
    .update(sessionRepositories)
    .set({ autoMergeState: "merging", autoMergeAt: new Date() })
    .where(
      and(
        eq(sessionRepositories.sessionId, pending.sessionId),
        eq(sessionRepositories.repositoryId, pending.repositoryId),
        eq(sessionRepositories.autoMergeState, "pending")
      )
    )
    .returning({
      sessionId: sessionRepositories.sessionId,
      repositoryId: sessionRepositories.repositoryId,
    });
  return claimed[0] ?? null;
}

/**
 * One automatic merge, from a claimed row: `POST /merges` into the default
 * branch, the conflict fixer when GitHub reports a conflict, and the pull
 * request fallback when GitHub blocks a direct update.
 */
async function autoMergeRepository(sessionId: string, repositoryId: string): Promise<void> {
  const [data] = await db()
    .select({
      session: sessions,
      repository: repositories,
      autoMerge: workspaces.autoMerge,
      waitForCi: workspaces.waitForCi,
      branch: sessionRepositories.branch,
      baseBranch: sessionRepositories.baseBranch,
      pushedSha: sessionRepositories.pushedSha,
      pullRequestNumber: sessionRepositories.pullRequestNumber,
      pullRequestState: sessionRepositories.pullRequestState,
      conflictSubagentId: sessionRepositories.conflictSubagentId,
    })
    .from(sessionRepositories)
    .innerJoin(sessions, eq(sessions.id, sessionRepositories.sessionId))
    .innerJoin(repositories, eq(repositories.id, sessionRepositories.repositoryId))
    .innerJoin(workspaces, eq(workspaces.id, sessions.workspaceId))
    .where(
      and(
        eq(sessionRepositories.sessionId, sessionId),
        eq(sessionRepositories.repositoryId, repositoryId)
      )
    );
  if (!data) return;
  const sessionWorkspaceId = data.session.workspaceId;
  if (!sessionWorkspaceId) return;
  const session = { ...data.session, workspaceId: sessionWorkspaceId };
  const { repository } = data;
  const target = { session, repository };
  const clear = async () => {
    await finishAutoMerge(target, { state: null, pushedSha: data.pushedSha ?? undefined });
  };

  // Read-only in the workspace (Workspace → Repositories): nothing merges into it.
  if (repository.readOnly) {
    await finishAutoMerge(target, {
      state: "blocked",
      error: `${repository.name} is read-only in this workspace, so ApexBuild won't merge into it. A workspace admin can turn that off in Workspace → Repositories.`,
      pushedSha: data.pushedSha ?? undefined,
    });
    return;
  }

  // A subagent's work goes to its manager's branch, whatever the setting.
  if (session.kind === "subagent") return autoMergeIntoManager({ ...data, session });
  if (!data.autoMerge || !isManagerSessionKind(session.kind)) return clear();
  if (!data.pushedSha || data.branch === repository.defaultBranch) return clear();
  const pushedSha = data.pushedSha;
  // Merged through the pull request by a person: nothing to do.
  if (data.pullRequestState === "merged") return clear();
  if (data.conflictSubagentId) {
    await finishAutoMerge(target, { state: "conflict", pushedSha });
    return;
  }

  const blocked = async (error: string) => {
    await finishAutoMerge(target, { state: "blocked", error, pushedSha: pushedSha });
  };

  let owner: string;
  let repo: string;
  try {
    ({ owner, repo } = parseGitHubUrl(repository.url));
  } catch (err) {
    return blocked(messageOf(err));
  }

  let auth: GitHubApiToken;
  try {
    auth = await apiToken(repository, session.userId, {
      contents: "write",
      pull_requests: "write",
    });
  } catch (err) {
    return blocked(messageOf(err));
  }

  let result;
  try {
    result = await mergeBranch(auth, {
      owner,
      repo,
      base: repository.defaultBranch,
      // The commit whose workflows passed, even if something pushed the branch since.
      head: data.waitForCi ? pushedSha : data.branch,
      commitMessage: `Merge ${data.branch} into ${repository.defaultBranch}`,
    });
  } catch (err) {
    // Network, rate-limit and GitHub-server errors.
    return blocked(messageOf(err));
  }

  if (result.merged) {
    const pr = data.pullRequestNumber
      ? await getPullRequest(auth, { owner, repo, number: data.pullRequestNumber }).catch(() => null)
      : null;
    const stored = await finishAutoMerge(target, {
      state: "merged",
      sha: result.sha,
      // GitHub marks it merged a moment after its commits are in the base branch.
      pr: pr && { ...pr, state: "closed", merged: true },
      pushedSha: pushedSha,
    });
    // The branch is done once its commits are in the default branch.
    if (stored) {
      await deleteMergedBranch(auth, repository, { branch: data.branch, sha: pushedSha });
    }
    return;
  }

  if (result.reason === "conflict") {
    try {
      await startConflictFix(
        {
          session,
          repository,
          branch: data.branch,
          baseBranch: repository.defaultBranch,
        },
        null,
        { automatic: true }
      );
    } catch (err) {
      return blocked(messageOf(err));
    }
    return;
  }

  // GitHub won't update the branch directly (branch protection, checks,
  // reviews). A pull request is the only way left; if that can't merge
  // either, its state and message tell the person what to do.
  const fallback = await mergeThroughPullRequest(auth, {
    session,
    repository,
    branch: data.branch,
    baseBranch: repository.defaultBranch,
    directMessage: result.message,
    ...(data.waitForCi && { sha: pushedSha }),
  });
  if (fallback.state === "merged") {
    const stored = await finishAutoMerge(target, {
      state: "merged",
      sha: fallback.sha,
      pr: fallback.pr,
      pushedSha: pushedSha,
    });
    if (stored) {
      await deleteMergedBranch(auth, repository, { branch: data.branch, sha: pushedSha });
    }
    return;
  }
  if (fallback.state === "conflict") {
    try {
      await startConflictFix(
        {
          session,
          repository,
          branch: data.branch,
          baseBranch: repository.defaultBranch,
        },
        fallback.pr,
        { automatic: true }
      );
    } catch (err) {
      await finishAutoMerge(target, {
        state: "blocked",
        error: messageOf(err),
        pr: fallback.pr,
        pushedSha: pushedSha,
      });
      return;
    }
    return;
  }
  await finishAutoMerge(target, {
    state: "blocked",
    error: fallback.message,
    pr: fallback.pr,
    pushedSha: pushedSha,
  });
}

/**
 * A claimed subagent row: merge the branch it pushed into its manager's
 * branch. The same GitHub call as the default
 * branch's, with the pushed commit as the head; a manager branch that was
 * never pushed is created at that commit instead. A conflict starts the same
 * fixer, which merges the manager's branch into the subagent's and pushes,
 * after which the merge is retried. There is no pull request fallback: a
 * session branch has no review to go through.
 */
async function autoMergeIntoManager(data: {
  session: SessionRow & { workspaceId: string };
  repository: RepositoryRow;
  branch: string;
  baseBranch: string;
  pushedSha: string | null;
  conflictSubagentId: string | null;
}): Promise<void> {
  const { session, repository, branch } = data;
  const target = { session, repository };
  const [manager] = session.parentSessionId
    ? await db().select().from(sessions).where(eq(sessions.id, session.parentSessionId))
    : [];
  if (
    !manager ||
    !isManagerSessionKind(manager.kind) ||
    !data.pushedSha ||
    branch === repository.defaultBranch
  ) {
    await finishAutoMerge(target, { state: null, pushedSha: data.pushedSha ?? undefined });
    return;
  }
  const pushedSha = data.pushedSha;
  if (data.conflictSubagentId) {
    await finishAutoMerge(target, { state: "conflict", pushedSha });
    return;
  }

  const [current = null] = await db()
    .select({
      branch: sessionRepositories.branch,
      baseBranch: sessionRepositories.baseBranch,
      pushedSha: sessionRepositories.pushedSha,
      conflictSubagentId: sessionRepositories.conflictSubagentId,
    })
    .from(sessionRepositories)
    .where(
      and(
        eq(sessionRepositories.sessionId, manager.id),
        eq(sessionRepositories.repositoryId, repository.id)
      )
    );
  // The claim skips busy managers; one may have started a run since.
  if (manager.activeRun || current?.conflictSubagentId) {
    return requeueQuietly(session.id, repository.id);
  }

  const into =
    current && current.branch !== repository.defaultBranch ? current.branch : workBranchFor(manager.id);
  const landed = (sha: string | null) =>
    finishAutoMerge(target, {
      state: "merged",
      into,
      sha,
      pushedSha,
      manager: {
        sessionId: manager.id,
        branch: into,
        baseBranch: current?.baseBranch ?? data.baseBranch,
        // 204 (already in the branch) leaves the manager's commit as it was.
        sha: sha ?? current?.pushedSha ?? pushedSha,
      },
    });
  const blocked = async (why: string) => {
    await finishAutoMerge(target, {
      state: "blocked",
      into,
      error: `${branch} wasn't merged into ${into}: ${why}`,
      pushedSha,
    });
  };

  // The subagent pushed the manager's branch itself: nothing to merge.
  if (branch === into) {
    await landed(pushedSha);
    return;
  }

  let owner: string;
  let repo: string;
  try {
    ({ owner, repo } = parseGitHubUrl(repository.url));
  } catch {
    return blocked(
      "ApexBuild merges branches through GitHub's API, and this repository isn't on github.com."
    );
  }
  let auth: GitHubApiToken;
  try {
    auth = await apiToken(repository, session.userId, { contents: "write" });
  } catch (err) {
    return blocked(messageOf(err));
  }

  const merge = () =>
    mergeBranch(auth, {
      owner,
      repo,
      base: into,
      // The commit the subagent pushed, not its branch name: exactly the work
      // it reported, even if something pushed the branch since.
      head: pushedSha,
      commitMessage: `Merge ${branch} into ${into}`,
    });

  // Its work is in the manager's branch now: the subagent's branch is done.
  const land = async (sha: string | null) => {
    if (await landed(sha)) {
      await deleteMergedBranch(auth, repository, { branch, sha: pushedSha });
    }
  };

  try {
    let result = await merge();
    if (!result.merged && result.reason === "missing") {
      // The manager's branch was never pushed: start it at the subagent's
      // commit, which is what merging into a branch from the same base gives.
      const created = await createBranch(auth, { owner, repo, branch: into, sha: pushedSha });
      if (created.created) return land(pushedSha);
      if (created.reason === "blocked") return blocked(created.message);
      // Someone created it in between: merge into it after all.
      result = await merge();
    }
    if (result.merged) return land(result.sha);
    if (result.reason === "conflict") {
      try {
        await startConflictFix(
          { session, repository, branch, baseBranch: into, parent: manager },
          null,
          { automatic: true }
        );
      } catch (err) {
        return blocked(messageOf(err));
      }
      return;
    }
    return blocked(result.message);
  } catch (err) {
    // Network, rate-limit and GitHub-server errors.
    return blocked(messageOf(err));
  }
}

/** Put a claimed row back in the queue without telling anyone: nothing changed. */
async function requeueQuietly(sessionId: string, repositoryId: string) {
  await db()
    .update(sessionRepositories)
    .set({ autoMergeState: "pending", autoMergeAt: new Date() })
    .where(
      and(
        eq(sessionRepositories.sessionId, sessionId),
        eq(sessionRepositories.repositoryId, repositoryId),
        eq(sessionRepositories.autoMergeState, "merging")
      )
    );
}

type AutoMergeTarget = {
  session: SessionRow;
  repository: RepositoryRow;
  branch: string;
  baseBranch: string;
  directMessage: string;
  /** Merge only this commit; without it, whatever the branch is. */
  sha?: string;
};

type PullRequestFallback =
  | { state: "merged"; sha: string | null; pr: GitHubPullRequest }
  | { state: "conflict"; pr: GitHubPullRequest; message: string }
  | { state: "blocked"; pr: GitHubPullRequest | null; message: string };

/** The open pull request of a session's branch, opened when there is none. */
async function findOrOpenPullRequest(
  auth: GitHubApiToken,
  target: Pick<AutoMergeTarget, "session" | "repository" | "branch" | "baseBranch">
): Promise<GitHubPullRequest> {
  const { owner, repo } = parseGitHubUrl(target.repository.url);
  const find = () =>
    findPullRequest(auth, {
      owner,
      repo,
      head: target.branch,
      base: target.baseBranch,
    }).catch(() => null);
  const existing = await find();
  if (existing) return existing;
  try {
    return await createPullRequest(auth, {
      owner,
      repo,
      head: target.branch,
      base: target.baseBranch,
      title: titleOf(target.session, target.branch),
      body: bodyOf(target.session, target.branch),
    });
  } catch (err) {
    // "A pull request already exists for owner:branch": use that one.
    const other = err instanceof GitHubAppError && err.status === 422 ? await find() : null;
    if (other) return other;
    throw err;
  }
}

/**
 * Open the pull request that a branch's workflows need to run at all, when
 * they run on pull requests (`ci-watch.ts`). The merge itself still goes
 * directly to the default branch, which closes it as merged.
 */
export async function openPullRequestForCi(
  auth: GitHubApiToken,
  target: { session: SessionRow & { workspaceId: string }; repository: RepositoryRow; branch: string }
): Promise<void> {
  const pr = await findOrOpenPullRequest(auth, {
    ...target,
    baseBranch: target.repository.defaultBranch,
  });
  await storePullRequest(target, pr);
}

/**
 * The pull request path, used only when GitHub won't merge the branch
 * directly: find (or open) the session's pull request, then merge it.
 */
async function mergeThroughPullRequest(
  auth: GitHubApiToken,
  target: AutoMergeTarget
): Promise<PullRequestFallback> {
  const { owner, repo } = parseGitHubUrl(target.repository.url);
  let pr: GitHubPullRequest;
  try {
    pr = await findOrOpenPullRequest(auth, target);
  } catch (err) {
    return {
      state: "blocked",
      pr: null,
      message: `${target.directMessage} Opening a pull request didn't work either: ${messageOf(err)}`,
    };
  }

  if (pr.merged) return { state: "merged", sha: null, pr };
  if (hasConflicts(pr)) {
    return { state: "conflict", pr, message: "The branch conflicts with the base branch." };
  }
  const result = await mergeWithFallback(auth, { owner, repo, number: pr.number, sha: target.sha });
  if (result.merged) return { state: "merged", sha: result.sha || null, pr };
  if (result.reason === "conflict") return { state: "conflict", pr, message: result.message };
  return { state: "blocked", pr, message: result.message };
}

/**
 * What a merge's result write needs. Exported for
 * the merge tools, which write through the same function as the sweeper.
 */
export type MergeResultValues = {
  state: SessionAutoMerge["state"] | null;
  /** The branch merged into; left as it is when not given. */
  into?: string;
  sha?: string | null;
  error?: string | null;
  pr?: GitHubPullRequest | null;
  /** When set, only write if this is still the pushed commit (a newer push wins). */
  pushedSha?: string;
  manager?: ManagerLanding;
  /** End the merge's claim in the same write. */
  clearClaim?: boolean;
  /** The holder's note to keep on the row. */
  note?: string | null;
};

async function finishAutoMerge(
  target: { sessionId: string; repositoryId: string } | { session: SessionRow; repository: RepositoryRow },
  values: MergeResultValues
): Promise<boolean> {
  const sessionId = "sessionId" in target ? target.sessionId : target.session.id;
  const repositoryId = "repositoryId" in target ? target.repositoryId : target.repository.id;
  return db().transaction((tx) => finishAutoMergeInTx(tx, { sessionId, repositoryId }, values));
}

/** `finishAutoMerge` inside a transaction the caller already has (the merge tools' call). */
export async function finishAutoMergeInTx(
  tx: Tx,
  target: { sessionId: string; repositoryId: string },
  values: MergeResultValues
): Promise<boolean> {
  const { sessionId, repositoryId } = target;
  // Session before session_repositories, like every writer (runs.ts).
  const session = await lockSession(tx, sessionId);
  if (!session || !session.workspaceId) return false;

  const [updated] = await tx
    .update(sessionRepositories)
    .set({
      autoMergeState: values.state,
      ...(values.into !== undefined
        ? { autoMergeInto: values.into }
        : values.state === null && { autoMergeInto: null }),
      autoMergeSha: values.sha ?? null,
      autoMergeError: values.error ?? null,
      autoMergeAt: new Date(),
      ...(values.clearClaim && {
        mergeClaimSessionId: null,
        mergeClaimAgent: null,
        mergeClaimAt: null,
        conflictSubagentId: null,
      }),
      ...(values.note !== undefined && { mergeNote: values.note }),
      ...(values.pr && {
        pullRequestNumber: values.pr.number,
        pullRequestUrl: values.pr.url,
        pullRequestTitle: values.pr.title,
        pullRequestState: values.pr.merged ? "merged" : values.pr.state,
        pullRequestMergeable: values.pr.mergeable,
      }),
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(sessionRepositories.sessionId, sessionId),
        eq(sessionRepositories.repositoryId, repositoryId),
        values.pushedSha !== undefined
          ? eq(sessionRepositories.pushedSha, values.pushedSha)
          : undefined
      )
    )
    .returning({ sessionId: sessionRepositories.sessionId });
  if (!updated) return false;

  await touchRepositoryAccess(tx, session.userId, repositoryId);
  const repository = await sessionRepositoryFor(
    tx,
    sessionId,
    session.workspaceId,
    repositoryId
  );
  if (repository) {
    await appendEvents(tx, sessionId, [{ type: "repository-updated", repository }]);
  }
  if (values.manager) {
    await recordManagerLanding(tx, values.manager, repositoryId, session.workspaceId);
  }
  return true;
}

/** Where a subagent's merge left its manager's branch. */
export type ManagerLanding = {
  sessionId: string;
  branch: string;
  baseBranch: string;
  /** The manager branch's commit now. */
  sha: string;
};

/**
 * The manager's row follows its branch: the next run restores it, and
 * the default branch's merge uses the commit. New commits make the
 * manager's own merge result stale, as a push of its own would
 * (`recordGitState`). Locks the manager's session after the subagent's,
 * child before parent like every writer.
 */
async function recordManagerLanding(
  tx: Tx,
  landing: ManagerLanding,
  repositoryId: string,
  workspaceId: string
) {
  const manager = await lockSession(tx, landing.sessionId);
  if (!manager) return;
  const where = and(
    eq(sessionRepositories.sessionId, landing.sessionId),
    eq(sessionRepositories.repositoryId, repositoryId)
  );
  const [existing] = await tx
    .select({ branch: sessionRepositories.branch, pushedSha: sessionRepositories.pushedSha })
    .from(sessionRepositories)
    .where(where);
  if (!existing) {
    await tx.insert(sessionRepositories).values({
      sessionId: landing.sessionId,
      repositoryId,
      branch: landing.branch,
      baseBranch: landing.baseBranch,
      pushedSha: landing.sha,
    });
  } else if (existing.branch !== landing.branch || existing.pushedSha !== landing.sha) {
    await tx
      .update(sessionRepositories)
      .set({
        branch: landing.branch,
        pushedSha: landing.sha,
        ...withoutMergedPullRequest,
        pullRequestMergeable: null,
        autoMergeState: null,
        autoMergeInto: null,
        autoMergeSha: null,
        autoMergeError: null,
        autoMergeAttempts: 0,
        autoMergeAt: null,
        updatedAt: new Date(),
      })
      .where(where);
  } else {
    return;
  }
  const repository = await sessionRepositoryFor(tx, landing.sessionId, workspaceId, repositoryId);
  if (repository) {
    await appendEvents(tx, landing.sessionId, [{ type: "repository-updated", repository }]);
  }
}

/**
 * An agent's merge, given back by the platform:
 * the claim's run ended without finishing it, so the row is queued again for
 * another merger. Locks each owning session before touching its row, like
 * every writer (runs.ts).
 */
export async function releaseMergeClaimsForSession(tx: Tx, sessionId: string): Promise<void> {
  const claimed = await tx
    .select({
      sessionId: sessionRepositories.sessionId,
      repositoryId: sessionRepositories.repositoryId,
    })
    .from(sessionRepositories)
    .where(
      and(
        eq(sessionRepositories.mergeClaimSessionId, sessionId),
        inArray(sessionRepositories.autoMergeState, ["merging", "conflict"])
      )
    );
  const bySession = new Map<string, string[]>();
  for (const row of claimed) {
    bySession.set(row.sessionId, [...(bySession.get(row.sessionId) ?? []), row.repositoryId]);
  }
  for (const [ownerSessionId, repositoryIds] of bySession) {
    const owner = await lockSession(tx, ownerSessionId);
    if (!owner || !owner.workspaceId) continue;
    for (const repositoryId of repositoryIds) {
      const [released] = await tx
        .update(sessionRepositories)
        .set({
          autoMergeState: "pending",
          autoMergeAt: new Date(),
          mergeClaimSessionId: null,
          mergeClaimAgent: null,
          mergeClaimAt: null,
          mergeNote: "The merger's run ended before it finished; it is queued again.",
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(sessionRepositories.sessionId, ownerSessionId),
            eq(sessionRepositories.repositoryId, repositoryId),
            eq(sessionRepositories.mergeClaimSessionId, sessionId)
          )
        )
        .returning({ sessionId: sessionRepositories.sessionId });
      if (!released) continue;
      const repository = await sessionRepositoryFor(
        tx,
        ownerSessionId,
        owner.workspaceId,
        repositoryId
      );
      if (repository) {
        await appendEvents(tx, ownerSessionId, [{ type: "repository-updated", repository }]);
      }
    }
  }
}

const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));
