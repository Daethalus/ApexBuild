// Who may see and act in a session. Every query also checks the workspace;
// these rules add the per-member part. A module of its own, with no store
// imports, so the files store and the session store can both use it.
import { and, eq, ne, or, type SQL, sql } from "drizzle-orm";

import { type SessionRow, sessions } from "./db/schema.ts";

/**
 * The sessions a member of the workspace may read: their own; workflow node
 * transcripts, which belong to their workflow (they run as its executor,
 * docs/user-ownership.md, whoever started the run); task sessions, which
 * belong to their task rather than to whoever started them; and the transcripts of the subagents a task
 * session started.
 */
export function readableBy(userId: string): SQL {
  return or(
    eq(sessions.userId, userId),
    eq(sessions.kind, "workflow"),
    eq(sessions.kind, "task"),
    and(
      eq(sessions.kind, "subagent"),
      sql`exists (
        select 1 from ${sessions} parent
        where parent.id = ${sessions.parentSessionId} and parent.kind = 'task'
      )`
    )
  )!;
}

/**
 * A task session's task's assignee, for a query on `sessions`: the one member
 * who writes in it. The column is spelled out:
 * Drizzle leaves a column of a single-table select unqualified.
 */
export const taskAssigneeOf = sql<string | null>`(
  select t.assignee_user_id from tasks t where t.id = "sessions"."task_id"
)`;

/**
 * The sessions a member may act in (send a message, stop a run, attach a
 * file, open a pull request, deploy): their own, and the sessions of the
 * tasks assigned to them. Everyone can read a task session; only its task's
 * assignee writes in it. Callers still check the
 * kind: subagent and workflow transcripts stay read-only.
 */
export function writableBy(userId: string): SQL {
  return or(
    and(eq(sessions.userId, userId), ne(sessions.kind, "task")),
    and(eq(sessions.kind, "task"), sql`${taskAssigneeOf} = ${userId}`)
  )!;
}

/**
 * `writableBy` for a row already read. A task session needs its task's
 * assignee (`taskAssigneeOf`) in `taskAssigneeId`.
 */
export const canWrite = (
  session: Pick<SessionRow, "userId" | "kind"> & { taskAssigneeId?: string | null },
  userId: string
) => (session.kind === "task" ? session.taskAssigneeId === userId : session.userId === userId);

/**
 * The sessions whose deploys a member may start, stop and open, and whose
 * preview link they may make public: their own, every task session's (a
 * task's deploys belong to the workspace, whoever is assigned), and every
 * branch deploy of the workspace (kind `deploy`, docs/branch-deploys.md).
 * Only the deploy routes use this: nobody writes in a `deploy` session.
 */
export function deployableBy(userId: string): SQL {
  return or(eq(sessions.userId, userId), eq(sessions.kind, "task"), eq(sessions.kind, "deploy"))!;
}

/** `deployableBy` for a row already read. */
export const canDeploy = (session: Pick<SessionRow, "userId" | "kind">, userId: string) =>
  session.userId === userId || session.kind === "task" || session.kind === "deploy";
