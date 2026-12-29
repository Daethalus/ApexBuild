// The merge queue's agent-facing side: the four merge
// tools' logic, next to the queue it drives and the result writers in
// `pull-requests.ts`.
//
// A merge is a row of `session_repositories` with a state and a target branch.
// An agent claims one before it touches the target — one merger per target at a
// time, which is the whole point: two at once push the same branch, the second
// push is refused, and its work is merged twice. A claim ends when the merger
// finishes the merge, releases it, or its run ends (`finishRun`).
import { and, asc, desc, eq, inArray, isNotNull, or, sql } from "drizzle-orm";

import type {
  ClaimMergeInput,
  FinishMergeInput,
  ListMergesInput,
  MergeEntry,
  ReleaseMergeInput,
} from "@apex/protocol/tools";
import type { SessionAutoMerge } from "@apex/protocol/git";

import type { Tx } from "./db/index.ts";
import { ciWatches, repositories, sessionRepositories, sessions } from "./db/schema.ts";
import { sessionRepositoryFor } from "./git-store.ts";
import { MERGE_CLAIM_STALE_MS, finishAutoMergeInTx } from "./pull-requests.ts";
import { appendEvents, lockSession } from "./sessions-store.ts";
import { ToolError, type ToolContext } from "./platform-tools/types.ts";

const ACTIVE: SessionAutoMerge["state"][] = ["pending", "merging", "conflict"];
/** The queue tools' default page: a batch of five subagents, twice. */
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;
const MAX_NOTE_CHARS = 2_000;
const singleLine = (value: string) => value.replace(/\s+/g, " ").trim();

type MergeRow = {
  sessionId: string;
  repositoryId: string;
  repository: string;
  defaultBranch: string;
  readOnly: boolean;
  source: string;
  sha: string | null;
  into: string | null;
  state: SessionAutoMerge["state"] | null;
  session: string;
  attempts: number;
  mergeSha: string | null;
  error: string | null;
  ci: MergeEntry["ci"];
  claimSessionId: string | null;
  claimAgent: string | null;
  claimAt: Date | null;
  claimSession: string | null;
  note: string | null;
  at: Date | string;
};

const rowSelection = {
  sessionId: sessionRepositories.sessionId,
  repositoryId: sessionRepositories.repositoryId,
  repository: repositories.name,
  defaultBranch: repositories.defaultBranch,
  readOnly: repositories.readOnly,
  source: sessionRepositories.branch,
  sha: sessionRepositories.pushedSha,
  into: sessionRepositories.autoMergeInto,
  state: sessionRepositories.autoMergeState,
  session: sessions.title,
  attempts: sessionRepositories.autoMergeAttempts,
  mergeSha: sessionRepositories.autoMergeSha,
  error: sessionRepositories.autoMergeError,
  ci: sql<MergeEntry["ci"]>`(select state from ${ciWatches} w where w.session_id = ${sessionRepositories.sessionId} and w.repository_id = ${sessionRepositories.repositoryId} and w.sha = ${sessionRepositories.pushedSha})`,
  claimSessionId: sessionRepositories.mergeClaimSessionId,
  claimAgent: sessionRepositories.mergeClaimAgent,
  claimAt: sessionRepositories.mergeClaimAt,
  claimSession: sql<string | null>`(select title from ${sessions} c where c.id = ${sessionRepositories.mergeClaimSessionId})`,
  note: sessionRepositories.mergeNote,
  at: sql<Date>`coalesce(${sessionRepositories.autoMergeAt}, ${sessionRepositories.updatedAt})`.mapWith(sessionRepositories.updatedAt),
};

/** A timestamp column or a raw SQL expression: both are dates once read. */
const asDate = (value: Date | string) => (value instanceof Date ? value : new Date(value));

/** The target a row merges into: what it recorded, or the default branch. */
const targetOf = (row: Pick<MergeRow, "into" | "defaultBranch">) => row.into ?? row.defaultBranch;

/** One row as the tools return it. */
function toEntry(row: MergeRow): MergeEntry {
  const into = targetOf(row);
  const claimLive =
    row.claimSessionId !== null &&
    row.claimAt !== null &&
    Date.now() - row.claimAt.getTime() < MERGE_CLAIM_STALE_MS;
  return {
    repository: row.repository,
    source: row.source,
    sha: row.sha ?? "",
    into,
    state: row.state ?? "pending",
    mode: into === row.defaultBranch ? "api" : "git",
    session: singleLine(row.session).slice(0, 200) || null,
    claimedBy: claimLive
      ? {
          agent: row.claimAgent ?? "ApexBuild",
          session: singleLine(row.claimSession ?? "").slice(0, 200),
          sessionId: row.claimSessionId!,
          since: row.claimAt!.toISOString(),
          note: row.note,
        }
      : null,
    ci: row.ci,
    attempts: row.attempts,
    mergeSha: row.mergeSha,
    error: row.error,
    updatedAt: asDate(row.at).toISOString(),
  };
}

/** A repository of the calling workspace, by name; `ToolError` when there is none. */
async function repositoryNamed(tx: Tx, ctx: ToolContext, name: string) {
  const clean = name.trim();
  if (!clean) throw new ToolError("`repository` is required: a repository's name in this workspace.");
  const [row] = await tx
    .select()
    .from(repositories)
    .where(
      and(
        eq(repositories.workspaceId, ctx.workspaceId),
        sql`lower(${repositories.name}) = lower(${clean})`
      )
    );
  if (!row) {
    const names = await tx
      .select({ name: repositories.name })
      .from(repositories)
      .where(eq(repositories.workspaceId, ctx.workspaceId))
      .orderBy(asc(repositories.name));
    throw new ToolError(
      names.length
        ? `This workspace has no repository named "${clean}". It has: ${names.map((r) => r.name).join(", ")}.`
        : "This workspace has no repositories. A person adds them in Workspace → Repositories."
    );
  }
  return row;
}

/** The merge row of `source` in a repository, whatever its state; `ToolError` when there is none. */
async function mergeRow(
  tx: Tx,
  ctx: ToolContext,
  repository: { id: string; name: string },
  source: string
) {
  const clean = source.trim();
  if (!clean) throw new ToolError("`source` is required: the branch whose work is merged.");
  const [row] = await tx
    .select(rowSelection)
    .from(sessionRepositories)
    .innerJoin(repositories, eq(repositories.id, sessionRepositories.repositoryId))
    .innerJoin(sessions, eq(sessions.id, sessionRepositories.sessionId))
    .where(
      and(
        eq(sessionRepositories.repositoryId, repository.id),
        eq(repositories.workspaceId, ctx.workspaceId),
        eq(sessionRepositories.branch, clean)
      )
    )
    // A conflict fixer works on the same branch from a row of its own with no
    // state: the merge is the row that has one.
    .orderBy(
      sql`${sessionRepositories.autoMergeState} is null`,
      desc(sessionRepositories.updatedAt)
    )
    .limit(1);
  if (!row) {
    throw new ToolError(
      `Nothing was pushed from a branch "${clean}" in ${repository.name}. list_merges shows what is queued.`
    );
  }
  return row;
}

/** Why a merge can't be taken now, as one sentence; `null` when it can. */
function blockedReason(row: MergeRow, ctx: ToolContext): string | null {
  if (row.state === "merged") {
    return `${row.source} was already merged into ${targetOf(row)}${row.mergeSha ? ` as ${row.mergeSha.slice(0, 7)}` : ""}: there is nothing to claim.`;
  }
  if (row.state === "blocked") {
    return `${row.source} → ${targetOf(row)} is blocked: ${row.error ?? "ApexBuild stopped merging it."} Nothing to claim; a new push queues it again.`;
  }
  if (row.state === "conflict" && row.claimSessionId !== ctx.sessionId) {
    return `${row.claimAgent ?? "A subagent"} is resolving the conflict of ${row.source} into ${targetOf(row)}${row.claimAt ? ` since ${row.claimAt.toISOString()}` : ""}${row.note ? ` (note: ${row.note})` : ""}. Wait for it, or finish_merge if you are it.`;
  }
  if (row.state === null) {
    return `Nothing is queued for ${row.source} in ${row.repository}. list_merges shows what is queued.`;
  }
  if (row.readOnly) {
    return `${row.repository} is read-only in this workspace, so ${row.source} → ${targetOf(row)} can't be merged. A workspace admin can turn that off in Workspace → Repositories.`;
  }
  return null;
}

/** A holder's claim is the caller's own, or one whose run ended long ago. */
function claimIsFree(row: MergeRow) {
  if (!row.claimSessionId) return true;
  if (!row.claimAt) return true;
  return Date.now() - row.claimAt.getTime() >= MERGE_CLAIM_STALE_MS;
}

/** The live claim on the same target branch, if somebody else holds it. */
async function otherHolder(
  tx: Tx,
  ctx: ToolContext,
  row: MergeRow
): Promise<MergeRow | null> {
  const into = targetOf(row);
  const rows = await tx
    .select(rowSelection)
    .from(sessionRepositories)
    .innerJoin(repositories, eq(repositories.id, sessionRepositories.repositoryId))
    .innerJoin(sessions, eq(sessions.id, sessionRepositories.sessionId))
    .where(
      and(
        eq(sessionRepositories.repositoryId, row.repositoryId),
        eq(sessionRepositories.autoMergeInto, into),
        inArray(sessionRepositories.autoMergeState, ["merging", "conflict"]),
        sql`${sessionRepositories.mergeClaimSessionId} is not null`
      )
    );
  return (
    rows.find(
      (other) =>
        other.sessionId !== row.sessionId &&
        other.claimSessionId !== ctx.sessionId &&
        !claimIsFree(other)
    ) ?? null
  );
}

/** Other merges queued into the same branch, for the claim's answer. */
async function queueInto(tx: Tx, row: MergeRow, excludeSessionId: string) {
  const rows = await tx
    .select(rowSelection)
    .from(sessionRepositories)
    .innerJoin(repositories, eq(repositories.id, sessionRepositories.repositoryId))
    .innerJoin(sessions, eq(sessions.id, sessionRepositories.sessionId))
    .where(
      and(
        eq(sessionRepositories.repositoryId, row.repositoryId),
        eq(sessionRepositories.autoMergeInto, targetOf(row)),
        inArray(sessionRepositories.autoMergeState, ACTIVE),
        sql`${sessionRepositories.sessionId} <> ${excludeSessionId}`
      )
    )
    .orderBy(asc(sessionRepositories.autoMergeAt));
  return rows.map(toEntry).map(({ source, sha, state, claimedBy }) => ({
    source,
    sha,
    state,
    claimedBy: claimedBy?.agent ?? null,
  }));
}

/** What the holder does next, by the way the merge has to be done. */
function claimSteps(entry: MergeEntry) {
  if (entry.mode === "api") {
    return `You hold the merge of ${entry.sha} (${entry.source}) into ${entry.into}, which is a default branch: ApexBuild merges it through GitHub's API and never pushes it. Make the source branch clean instead (fetch_repository, merge origin/${entry.into} into ${entry.source}, resolve, push ${entry.source}), then finish_merge with state "ready".`;
  }
  // A target that was never pushed starts at the source commit, so nothing is lost.
  const clone =
    entry.into === entry.source
      ? `clone ${entry.into}`
      : `clone ${entry.into} (clone_repository with branch "${entry.into}", and from "${entry.source}" when it doesn't exist on the host yet)`;
  return `You hold the merge of ${entry.sha} (${entry.source}) into ${entry.into}. In your working directory: ${clone}, merge ${entry.sha} into it, resolve any conflict there, push ${entry.into} with push_repository, then finish_merge with state "merged" and the merge commit. ApexBuild won't merge it again.`;
}

const noteOrNull = (note: string | undefined, field: string) => {
  const clean = note?.trim();
  if (!clean) return null;
  if (clean.length > MAX_NOTE_CHARS) {
    throw new ToolError(`\`${field}\` is longer than ${MAX_NOTE_CHARS} characters.`);
  }
  return clean;
};

/**
 * `list_merges`: the workspace's queue, one entry per branch merge, newest
 * queue entry first. `active` is what is queued, merging or in a conflict fix.
 */
export async function listMerges(tx: Tx, ctx: ToolContext, input: ListMergesInput) {
  const limit = Math.min(Math.max(input.limit ?? DEFAULT_LIMIT, 1), MAX_LIMIT);
  // A claimed row is in flight even when a push of its own branch cleared the
  // result: the merger holding it still needs to see it.
  const filters = [
    eq(repositories.workspaceId, ctx.workspaceId),
    or(
      isNotNull(sessionRepositories.autoMergeState),
      isNotNull(sessionRepositories.mergeClaimSessionId)
    ),
  ];
  if (input.repository?.trim()) {
    filters.push(sql`lower(${repositories.name}) = lower(${input.repository.trim()})`);
  }
  if (input.into?.trim()) {
    filters.push(eq(sessionRepositories.autoMergeInto, input.into.trim()));
  }
  const state = input.state ?? "active";
  if (state !== "all") {
    filters.push(
      or(
        inArray(sessionRepositories.autoMergeState, state === "active" ? ACTIVE : [state]),
        state === "active"
          ? isNotNull(sessionRepositories.mergeClaimSessionId)
          : undefined
      )!
    );
  }
  const rows = await tx
    .select(rowSelection)
    .from(sessionRepositories)
    .innerJoin(repositories, eq(repositories.id, sessionRepositories.repositoryId))
    .innerJoin(sessions, eq(sessions.id, sessionRepositories.sessionId))
    .where(and(...filters))
    .orderBy(desc(sessionRepositories.autoMergeAt), desc(sessionRepositories.updatedAt))
    .limit(limit + 1);
  const page = rows.slice(0, limit).map(toEntry);
  return JSON.stringify({
    merges: page,
    more: rows.length > limit,
    ...(!page.length && {
      note: "No merge matches. `state: \"all\"` includes finished and blocked ones.",
    }),
  });
}

/**
 * `claim_merge`: take a queued merge. One merger per target branch: a claim
 * held into the same branch is refused, naming the holder and its note.
 */
export async function claimMerge(tx: Tx, ctx: ToolContext, input: ClaimMergeInput) {
  const repository = await repositoryNamed(tx, ctx, input.repository);
  const found = await mergeRow(tx, ctx, repository, input.source);
  const blocked = blockedReason(found, ctx);
  if (blocked) throw new ToolError(blocked);
  const note = noteOrNull(input.note, "note");
  const into = targetOf(found);
  const owner = await lockSession(tx, found.sessionId);
  if (!owner || !owner.workspaceId) throw new ToolError("That merge's session is gone.");
  const [row] = await tx
    .select(rowSelection)
    .from(sessionRepositories)
    .innerJoin(repositories, eq(repositories.id, sessionRepositories.repositoryId))
    .innerJoin(sessions, eq(sessions.id, sessionRepositories.sessionId))
    .where(
      and(
        eq(sessionRepositories.sessionId, found.sessionId),
        eq(sessionRepositories.repositoryId, repository.id)
      )
    );
  if (!row) throw new ToolError("That merge is gone.");
  if (row.state !== "pending" && row.state !== "conflict") {
    throw new ToolError(blockedReason(row, ctx) ?? `That merge is ${row.state} now; nothing to claim.`);
  }

  const holder = await otherHolder(tx, ctx, row);
  if (holder) {
    throw new ToolError(
      `${holder.claimAgent ?? "Another agent"} is merging ${holder.source} into ${into} since ${holder.claimAt?.toISOString() ?? "just now"}${holder.note ? ` (note: ${holder.note})` : ""}. One merge per branch at a time: wait for it, then claim again.`
    );
  }

  const [next] = await tx
    .update(sessionRepositories)
    .set({
      autoMergeState: "merging",
      autoMergeAt: new Date(),
      ...(row.state === "conflict" && { conflictSubagentId: null, pullRequestMergeable: null }),
      mergeClaimSessionId: ctx.sessionId,
      mergeClaimAgent: ctx.agent.name,
      mergeClaimAt: new Date(),
      // The holder's own note, or what the last agent left for it.
      mergeNote: note ?? row.note,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(sessionRepositories.sessionId, row.sessionId),
        eq(sessionRepositories.repositoryId, row.repositoryId)
      )
    )
    .returning({ sessionId: sessionRepositories.sessionId });
  if (!next) throw new ToolError("That merge moved while you claimed it; try again.");
  const repositoryView = await sessionRepositoryFor(
    tx,
    row.sessionId,
    owner.workspaceId,
    row.repositoryId
  );
  if (repositoryView) {
    await appendEvents(tx, row.sessionId, [{ type: "repository-updated", repository: repositoryView }]);
  }

  const entry = toEntry({ ...row, state: "merging", claimSessionId: ctx.sessionId, claimAgent: ctx.agent.name, claimAt: new Date(), note: note ?? row.note });
  return JSON.stringify({
    merge: entry,
    queue: await queueInto(tx, row, row.sessionId),
    next: claimSteps(entry),
  });
}

/** The claiming session of a merge, or the fixer started for it: the only one that may finish it. */
async function assertHolder(tx: Tx, ctx: ToolContext, row: MergeRow) {
  if (row.claimSessionId === ctx.sessionId) return;
  if (row.claimSessionId && !claimIsFree(row)) {
    throw new ToolError(
      `${row.claimAgent ?? "Another agent"} is merging ${row.source} into ${targetOf(row)}${row.claimAt ? ` since ${row.claimAt.toISOString()}` : ""}${row.note ? ` (note: ${row.note})` : ""}. Only its own run can finish it.`
    );
  }
  throw new ToolError(
    `Nobody holds ${row.source} → ${targetOf(row)}: claim it first with claim_merge.`
  );
}

/**
 * `finish_merge`: how the claim ended. `merged` writes the work onto the
 * target (the merger pushed it), `ready` hands a default branch's merge back to
 * ApexBuild, `blocked` stops it with a reason. The claim ends either way.
 */
export async function finishMerge(tx: Tx, ctx: ToolContext, input: FinishMergeInput) {
  const repository = await repositoryNamed(tx, ctx, input.repository);
  const found = await mergeRow(tx, ctx, repository, input.source);
  const note = noteOrNull(input.note, "note");
  if (found.state === "merged" || found.state === "blocked") {
    throw new ToolError(`That merge already ended: ${found.state}${found.error ? ` (${found.error})` : ""}.`);
  }
  if (repository.readOnly && input.state !== "blocked") {
    throw new ToolError(
      `${repository.name} is read-only in this workspace, so its merges can't finish as "${input.state}". A workspace admin can turn that off in Workspace → Repositories, or finish_merge with state "blocked".`
    );
  }
  const owner = await lockSession(tx, found.sessionId);
  if (!owner || !owner.workspaceId) throw new ToolError("That merge's session is gone.");
  const [row] = await tx
    .select(rowSelection)
    .from(sessionRepositories)
    .innerJoin(repositories, eq(repositories.id, sessionRepositories.repositoryId))
    .innerJoin(sessions, eq(sessions.id, sessionRepositories.sessionId))
    .where(
      and(
        eq(sessionRepositories.sessionId, found.sessionId),
        eq(sessionRepositories.repositoryId, repository.id)
      )
    );
  if (!row) throw new ToolError("That merge is gone.");
  await assertHolder(tx, ctx, row);
  const into = targetOf(row);
  const mode = into === row.defaultBranch ? "api" : "git";
  const who = singleLine(ctx.agent.name).slice(0, 120);

  if (input.state === "merged") {
    if (mode === "api") {
      throw new ToolError(
        `${into} is a default branch: ApexBuild merges it through GitHub's API and never pushes it. Push the source branch ${row.source} once it is clean, then finish_merge with state "ready".`
      );
    }
    const sha = input.sha?.trim() || (await callerPushTo(tx, ctx, row.repositoryId, into));
    if (!sha) {
      throw new ToolError(
        `Give the merge commit in \`sha\`, or push ${into} first: finish_merge records what is on the target branch now.`
      );
    }
    const written = await finishAutoMergeInTx(
      tx,
      { sessionId: row.sessionId, repositoryId: row.repositoryId },
      {
        state: "merged",
        into,
        sha,
        note,
        pushedSha: row.sha ?? undefined,
        clearClaim: true,
        manager: await managerLanding(tx, row, sha),
      }
    );
    if (!written) {
      await requeue(tx, row, "The branch was pushed again while it was merging; queued for the new commit.");
      throw new ToolError(
        `${row.source} was pushed again while you were merging it, so what is on ${into} is that newer commit's. It is queued again; list_merges shows it.`
      );
    }
    return `Merged ${row.source} into ${into} as ${sha.slice(0, 7)} by ${who}. ApexBuild won't merge that work again.${note ? ` Note: ${note}` : ""}`;
  }

  if (input.state === "ready") {
    if (mode === "git") {
      throw new ToolError(
        `${into} isn't a default branch: merge ${row.source}'s commit into it, push it, then finish_merge with state "merged".`
      );
    }
    // The merger's own push to the source branch is what to merge now: the row
    // may still name the commit it was queued with (a fixer's push lands on its
    // own row, as `adoptConflictFixPush` knows).
    const pushed = await callerPushTo(tx, ctx, row.repositoryId, row.source);
    await tx
      .update(sessionRepositories)
      .set({
        autoMergeState: "pending",
        autoMergeAt: new Date(),
        autoMergeError: null,
        autoMergeInto: into,
        conflictSubagentId: null,
        mergeClaimSessionId: null,
        mergeClaimAgent: null,
        mergeClaimAt: null,
        mergeNote: note ?? "The source branch is clean; ApexBuild merges it.",
        ...(pushed && { pushedSha: pushed }),
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(sessionRepositories.sessionId, row.sessionId),
          eq(sessionRepositories.repositoryId, row.repositoryId)
        )
      );
    await announce(tx, row, owner.workspaceId);
    return `Queued ${row.source} into ${into} (by ${who}): ApexBuild merges it through GitHub's API.${note ? ` Note: ${note}` : ""}`;
  }

  const error = note ?? `Merging ${row.source} into ${into} didn't work.`;
  await finishAutoMergeInTx(
    tx,
    { sessionId: row.sessionId, repositoryId: row.repositoryId },
    { state: "blocked", into, error, note: error, pushedSha: row.sha ?? undefined, clearClaim: true }
  );
  return `Recorded ${row.source} → ${into} as blocked: ${error}`;
}

/**
 * `release_merge`: put a claimed merge back for the next agent, with a note
 * saying what it found. Its run is still going, so the platform doesn't take
 * the row yet (`sweepAutoMerges` skips a claim).
 */
export async function releaseMerge(tx: Tx, ctx: ToolContext, input: ReleaseMergeInput) {
  const repository = await repositoryNamed(tx, ctx, input.repository);
  const found = await mergeRow(tx, ctx, repository, input.source);
  const note = noteOrNull(input.note, "note");
  const owner = await lockSession(tx, found.sessionId);
  if (!owner || !owner.workspaceId) throw new ToolError("That merge's session is gone.");
  const [row] = await tx
    .select(rowSelection)
    .from(sessionRepositories)
    .innerJoin(repositories, eq(repositories.id, sessionRepositories.repositoryId))
    .innerJoin(sessions, eq(sessions.id, sessionRepositories.sessionId))
    .where(
      and(
        eq(sessionRepositories.sessionId, found.sessionId),
        eq(sessionRepositories.repositoryId, repository.id)
      )
    );
  if (!row) throw new ToolError("That merge is gone.");
  if (row.state === "merged" || row.state === "blocked") {
    throw new ToolError(`That merge already ended: ${row.state}.`);
  }
  await assertHolder(tx, ctx, row);
  await requeue(tx, row, note ?? "Released; queued for the next merger.");
  return `Released ${row.source} → ${targetOf(row)}: it is queued again.${note ? ` Note: ${note}` : ""}`;
}

/** Put a claimed row back in the queue and tell its panel. The claim is gone. */
async function requeue(tx: Tx, row: MergeRow, note: string) {
  await tx
    .update(sessionRepositories)
    .set({
      autoMergeState: "pending",
      autoMergeAt: new Date(),
      mergeClaimSessionId: null,
      mergeClaimAgent: null,
      mergeClaimAt: null,
      mergeNote: note,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(sessionRepositories.sessionId, row.sessionId),
        eq(sessionRepositories.repositoryId, row.repositoryId)
      )
    );
  const [owner] = await tx
    .select({ workspaceId: sessions.workspaceId })
    .from(sessions)
    .where(eq(sessions.id, row.sessionId));
  if (owner?.workspaceId) await announce(tx, row, owner.workspaceId);
}

async function announce(tx: Tx, row: MergeRow, workspaceId: string) {
  const repository = await sessionRepositoryFor(tx, row.sessionId, workspaceId, row.repositoryId);
  if (repository) {
    await appendEvents(tx, row.sessionId, [{ type: "repository-updated", repository }]);
  }
}

/** The caller's last push to the target branch: what `finish_merge` records when `sha` is absent. */
async function callerPushTo(tx: Tx, ctx: ToolContext, repositoryId: string, into: string) {
  const [row] = await tx
    .select({ sha: sessionRepositories.pushedSha, branch: sessionRepositories.branch })
    .from(sessionRepositories)
    .where(
      and(
        eq(sessionRepositories.sessionId, ctx.sessionId),
        eq(sessionRepositories.repositoryId, repositoryId)
      )
    );
  return row?.branch === into ? row.sha : null;
}

/**
 * Where a subagent's merge left its manager's branch: the manager's row moves
 * with it, through the same write the sweeper makes.
 */
async function managerLanding(tx: Tx, row: MergeRow, sha: string) {
  const [session] = await tx
    .select({ kind: sessions.kind, parentSessionId: sessions.parentSessionId })
    .from(sessions)
    .where(eq(sessions.id, row.sessionId));
  if (!session || session.kind !== "subagent" || !session.parentSessionId) return undefined;
  const into = targetOf(row);
  if (into === row.defaultBranch) return undefined;
  // The manager's own base branch, when it has a row: its next run restores from it.
  const [managerRow] = await tx
    .select({ baseBranch: sessionRepositories.baseBranch })
    .from(sessionRepositories)
    .where(
      and(
        eq(sessionRepositories.sessionId, session.parentSessionId),
        eq(sessionRepositories.repositoryId, row.repositoryId)
      )
    );
  return {
    sessionId: session.parentSessionId,
    branch: into,
    baseBranch: managerRow?.baseBranch ?? row.defaultBranch,
    sha,
  };
}
