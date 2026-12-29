// Waiting for GitHub Actions before a merge (Workspace → Repositories,
// `workspaces.wait_for_ci`).
//
// When a session's work is finished, its pushed commit gets a watch
// (`ci_watches`). The sweeper asks GitHub how the commit's workflows go until
// they are done:
//
// - all passed, or none runs on the branch: a queued merge into the default
//   branch goes on (`heldByCi` held it until now);
// - one failed: the merge is blocked, and the session's manager is started
//   with the failed jobs and the end of their logs. What it pushes gets a watch
//   of its own. A failure is reported as soon as its workflow ends, without
//   waiting for the others.
//
// A failed watch goes on for a day, less often: when somebody runs the workflow
// again on GitHub and it passes, the merge is queued again.
//
// The watch belongs to a commit. Once the branch has another one it says
// nothing any more, so nobody has to clear it. Subagents' branches aren't
// watched: their work is, once it is on the manager's branch.
import { and, asc, eq, isNotNull, isNull, like, lte, sql } from "drizzle-orm";

import { isManagerSessionKind, type CiFailureReport } from "@apex/protocol/sessions";

import { ciFailureMessage } from "./agent-environment.ts";
import { db, fromNow, type Tx } from "./db/index.ts";
import {
  type CiFailure,
  ciWatches,
  repositories,
  type RepositoryRow,
  sessionRepositories,
  sessions,
  type SessionRow,
  type WatchedCiRun,
  workspaces,
} from "./db/schema.ts";
import { repositoryApiToken, sessionRepositoryFor } from "./git-store.ts";
import { GitStoreError } from "./git-store-error.ts";
import {
  failedJobs,
  jobLogExcerpt,
  listWorkflowRuns,
  type WorkflowRun,
  workflowTriggers,
} from "./github-actions.ts";
import { GitHubAppError, type GitHubApiToken, type GitHubRepositoryRef } from "./github-app.ts";
import { SecretError } from "./secrets.ts";
import { appendEvents, lockSession, newMessageId } from "./sessions-store.ts";

/** How often a commit's workflows are looked at while they run. */
const CHECK_MS = 15_000;
/** After a failure: only a re-run on GitHub changes something. */
const FAILED_CHECK_MS = 2 * 60_000;
/** After GitHub couldn't be reached. */
const RETRY_MS = 60_000;
/**
 * GitHub creates a push's runs a moment after it, and doesn't say when it has
 * them all: "all passed" counts only this long after the watch began.
 */
export const CI_SETTLE_MS = 60_000;
/** A workflow that takes longer counts as failed. GitHub stops a job after as long. */
export const CI_TIMEOUT_MS = 6 * 60 * 60_000;
/** How long after a failure a re-run is still noticed. */
const CI_FORGET_MS = 24 * 60 * 60_000;
/** Watches one sweep looks at; the next tick takes the rest. */
const CHECK_BATCH = 8;
/** Failed jobs of one workflow whose logs are read; the rest are only named. */
const MAX_JOB_LOGS = 3;

/** How every reason to block a merge starts, to know it again when the workflows pass. */
const BLOCKED_PREFIX = "GitHub Actions ";

type WatchRow = typeof ciWatches.$inferSelect;

/**
 * A merge into the default branch that has to wait: the workspace waits for
 * GitHub Actions, and the commit's workflows haven't passed.
 */
export const heldByCi = sql`exists (
  select 1 from ${sessions} hs
  join ${workspaces} hw on hw.id = hs.workspace_id
  where hs.id = ${sessionRepositories.sessionId}
    and hs.kind <> 'subagent'
    and hw.wait_for_ci
    and not exists (
      select 1 from ${ciWatches} cw
      where cw.session_id = ${sessionRepositories.sessionId}
        and cw.repository_id = ${sessionRepositories.repositoryId}
        and cw.sha = ${sessionRepositories.pushedSha}
        and cw.state = 'passed'
    )
)`;

/**
 * Watch the commit a session pushed last, if its workspace waits for GitHub
 * Actions. A watch the commit already has goes on as it is, unless `again`:
 * more workflows started on it. `announce` tells the session's open tabs, for
 * a caller that doesn't.
 */
export async function startCiWatch(
  tx: Tx,
  sessionId: string,
  repositoryId: string,
  options: { again?: boolean; announce?: boolean } = {}
): Promise<void> {
  const [row] = await tx
    .select({
      sha: sessionRepositories.pushedSha,
      workspaceId: workspaces.id,
      waitForCi: workspaces.waitForCi,
      watched: ciWatches.sha,
    })
    .from(sessionRepositories)
    .innerJoin(sessions, eq(sessions.id, sessionRepositories.sessionId))
    .innerJoin(workspaces, eq(workspaces.id, sessions.workspaceId))
    .leftJoin(
      ciWatches,
      and(
        eq(ciWatches.sessionId, sessionRepositories.sessionId),
        eq(ciWatches.repositoryId, sessionRepositories.repositoryId)
      )
    )
    .where(
      and(
        eq(sessionRepositories.sessionId, sessionId),
        eq(sessionRepositories.repositoryId, repositoryId)
      )
    );
  if (!row?.waitForCi || !row.sha) return;
  if (row.watched === row.sha && !options.again) return;
  const begin = {
    sha: row.sha,
    state: "waiting" as const,
    error: null,
    prepared: false,
    startedAt: new Date(),
    checkAt: new Date(),
  };
  await tx
    .insert(ciWatches)
    .values({ sessionId, repositoryId, ...begin })
    .onConflictDoUpdate({
      target: [ciWatches.sessionId, ciWatches.repositoryId],
      // The same commit keeps its runs: they say which failures were reported.
      set: row.watched === row.sha ? begin : { ...begin, runs: [], failures: null },
    });
  if (options.announce) await announce(tx, sessionId, row.workspaceId, repositoryId);
}

async function announce(tx: Tx, sessionId: string, workspaceId: string, repositoryId: string) {
  const repository = await sessionRepositoryFor(tx, sessionId, workspaceId, repositoryId);
  if (repository) {
    await appendEvents(tx, sessionId, [{ type: "repository-updated", repository }]);
  }
}

/**
 * Look at the commits whose turn it is, block the merges whose workflows
 * failed, and tell the managers. Called every second.
 */
export async function sweepCiWatches(): Promise<void> {
  // One sweep at a time: GitHub may take longer than a tick.
  const state = globalThis as unknown as { __apexCiSweeping?: boolean };
  if (state.__apexCiSweeping) return;
  state.__apexCiSweeping = true;
  try {
    await watchHeldMerges();
    const due = await db()
      .select()
      .from(ciWatches)
      .where(lte(ciWatches.checkAt, new Date()))
      .orderBy(asc(ciWatches.checkAt))
      .limit(CHECK_BATCH);
    await Promise.all(
      due.map((watch) =>
        checkWatch(watch).catch(async (err) => {
          // A bug or a database error: the merge stays held, and it is tried again.
          console.error(`[ci-watch] Checking ${watch.sha} of session ${watch.sessionId} failed:`, err);
          await db()
            .update(ciWatches)
            .set({ checkAt: fromNow(RETRY_MS) })
            .where(isWatch(watch));
        })
      )
    );
    await blockFailedMerges();
    await reportFailures();
  } finally {
    state.__apexCiSweeping = false;
  }
}

const isWatch = (watch: Pick<WatchRow, "sessionId" | "repositoryId" | "sha">) =>
  and(
    eq(ciWatches.sessionId, watch.sessionId),
    eq(ciWatches.repositoryId, watch.repositoryId),
    eq(ciWatches.sha, watch.sha)
  );

/**
 * Queued merges that wait for a commit nobody watches yet: a merger resolved a
 * conflict on the branch, or the setting was turned on while they waited.
 */
async function watchHeldMerges() {
  const rows = await db()
    .select({
      sessionId: sessionRepositories.sessionId,
      repositoryId: sessionRepositories.repositoryId,
    })
    .from(sessionRepositories)
    .where(
      and(
        eq(sessionRepositories.autoMergeState, "pending"),
        isNotNull(sessionRepositories.pushedSha),
        heldByCi,
        sql`not exists (
          select 1 from ${ciWatches} w
          where w.session_id = ${sessionRepositories.sessionId}
            and w.repository_id = ${sessionRepositories.repositoryId}
            and w.sha = ${sessionRepositories.pushedSha}
        )`
      )
    );
  for (const row of rows) {
    await db().transaction((tx) =>
      startCiWatch(tx, row.sessionId, row.repositoryId, { announce: true })
    );
  }
}

// ---------------------------------------------------------------------------
// One look at a commit

type Watched = {
  session: SessionRow & { workspaceId: string };
  repository: RepositoryRow;
  branch: string;
  autoMerge: boolean;
};

/** What a watch is about, or null when it isn't needed any more. */
async function watchedBy(watch: WatchRow): Promise<Watched | null> {
  const [row] = await db()
    .select({
      session: sessions,
      repository: repositories,
      branch: sessionRepositories.branch,
      pushedSha: sessionRepositories.pushedSha,
      pullRequestState: sessionRepositories.pullRequestState,
      autoMergeState: sessionRepositories.autoMergeState,
      autoMerge: workspaces.autoMerge,
      waitForCi: workspaces.waitForCi,
    })
    .from(sessionRepositories)
    .innerJoin(sessions, eq(sessions.id, sessionRepositories.sessionId))
    .innerJoin(repositories, eq(repositories.id, sessionRepositories.repositoryId))
    .innerJoin(workspaces, eq(workspaces.id, sessions.workspaceId))
    .where(
      and(
        eq(sessionRepositories.sessionId, watch.sessionId),
        eq(sessionRepositories.repositoryId, watch.repositoryId)
      )
    );
  if (!row?.waitForCi || row.pushedSha !== watch.sha) return null;
  // Merged some other way, by a person for example.
  if (row.pullRequestState === "merged" || row.autoMergeState === "merged") return null;
  const { workspaceId } = row.session;
  if (!workspaceId || !isManagerSessionKind(row.session.kind)) return null;
  return { ...row, session: { ...row.session, workspaceId } };
}

/** What a look at GitHub found: the columns to write. */
type Outcome = Partial<
  Pick<WatchRow, "state" | "runs" | "error" | "failures" | "prepared" | "startedAt" | "checkAt">
>;

async function checkWatch(watch: WatchRow): Promise<void> {
  const watched = await watchedBy(watch);
  if (!watched) {
    await db().delete(ciWatches).where(isWatch(watch));
    return;
  }
  let outcome: Outcome;
  try {
    outcome = await look(watch, watched);
  } catch (err) {
    if (
      !(err instanceof GitHubAppError || err instanceof GitStoreError || err instanceof SecretError)
    ) {
      throw err;
    }
    outcome = unreadable(watch, watched, err);
  }
  await store(watch, watched, outcome);
}

const passed = (runs: WatchedCiRun[] = []): Outcome => ({
  state: "passed",
  runs,
  error: null,
  failures: null,
  checkAt: null,
});

async function look(watch: WatchRow, watched: Watched): Promise<Outcome> {
  const { session, repository, branch } = watched;
  const { parseGitHubUrl, openPullRequestForCi, PullRequestError } = await import("./pull-requests.ts");
  let ref: GitHubRepositoryRef;
  try {
    ref = parseGitHubUrl(repository.url);
  } catch (err) {
    // Not on github.com, so it has no GitHub Actions.
    if (err instanceof PullRequestError) return passed();
    throw err;
  }
  if (repository.readOnly || branch === repository.defaultBranch) return passed();

  const auth: GitHubApiToken = {
    token: await repositoryApiToken(session.userId, repository, { actions: "read", contents: "read" }),
  };

  let startedAt = watch.startedAt;
  if (!watch.prepared) {
    const triggers = await workflowTriggers(auth, { ...ref, sha: watch.sha });
    if (!triggers.push && !triggers.pullRequest) return passed();
    // An automatic merge needs no pull request, but these workflows do: without
    // one they would never run, and the merge would go on untested. With
    // automatic merge off, the person who merges opens it.
    if (triggers.pullRequest && watched.autoMerge) {
      const token = await repositoryApiToken(session.userId, repository, {
        pull_requests: "write",
        contents: "read",
      });
      try {
        await openPullRequestForCi({ token }, { session, repository, branch });
      } catch (err) {
        // The branch has nothing the default branch doesn't: nothing to test.
        if (err instanceof GitHubAppError && /nothing to merge/.test(err.message)) return passed();
        throw err;
      }
      startedAt = new Date();
    }
  }

  const found = await listWorkflowRuns(auth, { ...ref, sha: watch.sha, branch });
  const known = new Map(watch.runs.map((run) => [run.id, run]));
  // Somebody ran a workflow again: the wait begins again.
  if (found.some((run) => run.attempt > (known.get(run.id)?.attempt ?? run.attempt))) {
    startedAt = new Date();
  }
  const age = Date.now() - startedAt.getTime();
  const late = age >= CI_TIMEOUT_MS;
  const runs = found.map((run): WatchedCiRun => {
    const before = known.get(run.id);
    const status = run.status === "running" && late ? "failed" : run.status;
    return {
      id: run.id,
      attempt: run.attempt,
      name: run.name,
      url: run.url,
      status,
      ...(status === "failed" &&
        before?.reported &&
        before.attempt === run.attempt && { reported: true }),
    };
  });

  const common = { runs, error: null, prepared: true, startedAt };
  if (runs.some((run) => run.status === "failed")) {
    const failures = watch.failures ?? [];
    for (const run of runs) {
      if (run.status !== "failed" || run.reported) continue;
      failures.push(await failureOf(auth, ref, found.find((f) => f.id === run.id)!));
      run.reported = true;
    }
    return {
      ...common,
      state: "failed",
      failures: failures.length ? failures : null,
      checkAt: runs.some((run) => run.status === "running")
        ? fromNow(CHECK_MS)
        : age < CI_FORGET_MS
          ? fromNow(FAILED_CHECK_MS)
          : null,
    };
  }
  if (age < CI_SETTLE_MS || runs.some((run) => run.status === "running")) {
    return { ...common, state: "waiting", failures: null, checkAt: fromNow(CHECK_MS) };
  }
  return { ...common, ...passed(runs) };
}

/**
 * GitHub's workflows couldn't be read. Trouble on the way is tried again; a
 * refusal is a person's to fix, so it blocks the merge and says why. It is
 * still looked at again, and goes on once the access is there.
 */
function unreadable(
  watch: WatchRow,
  watched: Watched,
  err: GitHubAppError | GitStoreError | SecretError
): Outcome {
  const age = Date.now() - watch.startedAt.getTime();
  const temporary = err instanceof GitHubAppError && (err.status === 429 || err.status >= 500);
  if (temporary && age < CI_TIMEOUT_MS) return { checkAt: fromNow(RETRY_MS) };
  const refused = err instanceof GitHubAppError && err.reason === "permissions";
  return {
    state: "failed",
    error: refused
      ? `${err.message.replace(/\.$/, "")}. The git access of the session's person to ${watched.repository.name} has to be allowed to read Actions.`
      : err.message,
    failures: null,
    checkAt: age < CI_FORGET_MS ? fromNow(FAILED_CHECK_MS) : null,
  };
}

/** A failed run's jobs, each with the end of its log. */
async function failureOf(
  auth: GitHubApiToken,
  ref: GitHubRepositoryRef,
  run: WorkflowRun
): Promise<CiFailure> {
  const failure: CiFailure = {
    workflow: run.name,
    url: run.url,
    conclusion:
      run.conclusion === null
        ? `not finished after ${CI_TIMEOUT_MS / 3_600_000} hours`
        : run.conclusion.replaceAll("_", " "),
    jobs: [],
  };
  if (run.conclusion === null) return failure;
  // What the run says is worth sending without them.
  const jobs = await failedJobs(auth, { ...ref, runId: run.id }).catch(() => []);
  failure.jobs = await Promise.all(
    jobs.map(async ({ id, name, url, step, stepEndedAt }, i) => ({
      name,
      url,
      step,
      log:
        i < MAX_JOB_LOGS
          ? await jobLogExcerpt(auth, { ...ref, jobId: id, until: stepEndedAt }).catch(() => null)
          : null,
    }))
  );
  return failure;
}

/** Write what a look found, unless the branch or the watch changed meanwhile. */
async function store(watch: WatchRow, { session }: Watched, outcome: Outcome) {
  const { markPending } = await import("./pull-requests.ts");
  await db().transaction(async (tx) => {
    await lockSession(tx, session.id);
    const [written] = await tx
      .update(ciWatches)
      .set(outcome)
      .where(
        and(
          isWatch(watch),
          // `startCiWatch` began it again.
          eq(ciWatches.startedAt, watch.startedAt)
        )
      )
      .returning();
    if (!written) return;

    // The workflows were run again and don't fail any more: the merge goes on.
    if (written.state !== "failed") {
      const [blocked] = await tx
        .select({ into: sessionRepositories.autoMergeInto })
        .from(sessionRepositories)
        .where(
          and(
            eq(sessionRepositories.sessionId, watch.sessionId),
            eq(sessionRepositories.repositoryId, watch.repositoryId),
            eq(sessionRepositories.pushedSha, watch.sha),
            eq(sessionRepositories.autoMergeState, "blocked"),
            like(sessionRepositories.autoMergeError, `${BLOCKED_PREFIX}%`)
          )
        );
      if (blocked?.into) {
        // Tells the panel as well.
        await markPending(tx, watch.sessionId, session.workspaceId, watch.repositoryId, blocked.into);
        return;
      }
    }
    if (shown(watch) !== shown(written)) {
      await announce(tx, watch.sessionId, session.workspaceId, watch.repositoryId);
    }
  });
}

/** What the session's panel shows of a watch, to say so only when it changes. */
const shown = ({ state, runs, error }: WatchRow) =>
  JSON.stringify([state, error, runs.map(({ name, status, url }) => [name, status, url])]);

// ---------------------------------------------------------------------------
// After a failure

/** Why a merge doesn't go on, for people. */
function blockedReason(watch: Pick<WatchRow, "sha" | "runs" | "error">): string {
  const commit = watch.sha.slice(0, 7);
  if (watch.error) return `${BLOCKED_PREFIX}can't be watched for ${commit}: ${watch.error}`;
  const names = watch.runs.filter((run) => run.status === "failed").map((run) => run.name);
  return `${BLOCKED_PREFIX}failed on ${commit}: ${[...new Set(names)].join(", ")}. It merges once a new push, or a re-run on GitHub, passes.`;
}

/** Queued merges whose commit failed: they end as blocked. */
async function blockFailedMerges() {
  const rows = await db()
    .select({ watch: ciWatches })
    .from(ciWatches)
    .innerJoin(
      sessionRepositories,
      and(
        eq(sessionRepositories.sessionId, ciWatches.sessionId),
        eq(sessionRepositories.repositoryId, ciWatches.repositoryId),
        eq(sessionRepositories.pushedSha, ciWatches.sha)
      )
    )
    .where(
      and(
        eq(ciWatches.state, "failed"),
        eq(sessionRepositories.autoMergeState, "pending"),
        isNull(sessionRepositories.mergeClaimSessionId),
        heldByCi
      )
    );
  if (!rows.length) return;
  const { finishAutoMergeInTx } = await import("./pull-requests.ts");
  for (const { watch } of rows) {
    await db().transaction((tx) =>
      finishAutoMergeInTx(tx, watch, {
        state: "blocked",
        error: blockedReason(watch),
        pushedSha: watch.sha,
      })
    );
  }
}

/** The failures no manager was told about, of commits that are still the branch's last. */
const unreported = and(
  isNotNull(ciWatches.failures),
  sql`exists (
    select 1 from ${sessionRepositories} r
    where r.session_id = ${ciWatches.sessionId}
      and r.repository_id = ${ciWatches.repositoryId}
      and r.pushed_sha = ${ciWatches.sha}
  )`
);

/** Tell the managers of idle sessions about failures; the others' turns come first. */
async function reportFailures() {
  const rows = await db()
    .selectDistinct({ sessionId: ciWatches.sessionId })
    .from(ciWatches)
    .innerJoin(sessions, eq(sessions.id, ciWatches.sessionId))
    .where(and(unreported, isNull(sessions.activeRun), isNull(sessions.archivedAt)));
  for (const { sessionId } of rows) {
    await reportFailuresTo(sessionId).catch((err) =>
      console.error(`[ci-watch] Telling session ${sessionId} failed:`, err)
    );
  }
}

async function reportFailuresTo(sessionId: string) {
  const { continueSession, hasActiveSubagents, mergesIntoSessionInFlight, wakeableSession } =
    await import("./subagents.ts");
  await db().transaction(async (tx) => {
    const session = await wakeableSession(tx, sessionId);
    if (!session) return;
    // More work is on its way to the branch, and gets a watch of its own.
    if (await hasActiveSubagents(tx, sessionId)) return;
    if (await mergesIntoSessionInFlight(tx, sessionId)) return;

    const rows = await tx
      .select({
        watch: ciWatches,
        repository: repositories.name,
        defaultBranch: repositories.defaultBranch,
        branch: sessionRepositories.branch,
        autoMerge: workspaces.autoMerge,
      })
      .from(ciWatches)
      .innerJoin(
        sessionRepositories,
        and(
          eq(sessionRepositories.sessionId, ciWatches.sessionId),
          eq(sessionRepositories.repositoryId, ciWatches.repositoryId)
        )
      )
      .innerJoin(repositories, eq(repositories.id, ciWatches.repositoryId))
      .innerJoin(sessions, eq(sessions.id, ciWatches.sessionId))
      .innerJoin(workspaces, eq(workspaces.id, sessions.workspaceId))
      .where(and(eq(ciWatches.sessionId, sessionId), unreported))
      .orderBy(asc(repositories.name));
    if (!rows.length) return;

    const commits = rows.map(({ watch, ...row }) => ({
      ...row,
      sha: watch.sha,
      failures: watch.failures ?? [],
      running: watch.runs.filter((run) => run.status === "running").map((run) => run.name),
    }));
    await continueSession(tx, session, (outcome) => {
      const ci: CiFailureReport = {
        failures: commits.flatMap(({ repository, branch, sha, failures }) =>
          failures.map(({ workflow, url, jobs }) => ({
            repository,
            branch,
            sha,
            workflow,
            url,
            jobs: jobs.map((job) => job.name),
          }))
        ),
        ...outcome,
      };
      const text = ciFailureMessage(commits);
      return {
        text,
        event: {
          type: "message-added",
          message: { id: newMessageId(), role: "user", versions: [text], kind: "ci-failure", ci },
        },
      };
    });
    for (const { watch } of rows) {
      await tx.update(ciWatches).set({ failures: null }).where(isWatch(watch));
    }
  });
}
