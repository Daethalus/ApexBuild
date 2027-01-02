// Who may see and act in a session. Every query also checks the workspace;
// these rules add the per-member part. A module of its own, with no store
// imports, so the files store and the session store can both use it.
import { and, eq, inArray, ne, or, type SQL, sql } from "drizzle-orm";

import { type SessionRow, sessions } from "./db/schema.ts";

/**
 * The sessions a member of the workspace may read: their own; the sessions of
 * workflow nodes, which belong to their workflow (they run as its executor,
 * their owner's, whoever started the run); task sessions, which
 * belong to their task rather than to whoever started them; and the transcripts of the subagents those
 * two started.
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
        where parent.id = ${sessions.parentSessionId} and parent.kind in ('task', 'workflow')
      )`
    )
  )!;
}

/**
 * The workspace a session counts in, for numbers per workspace: null for a
 * director session, whose anchor is nobody's business (docs/architecture.md §11.4).
 */
export const countedWorkspace = sql<string | null>`case when ${sessions.kind} = 'director' then null else ${sessions.workspaceId} end`;

/** The sessions behind a user's numbers: everyone's in these workspaces of theirs, and their own director's. */
export const countedFor = (userId: string, workspaceIds: string[]): SQL =>
  or(
    and(ne(sessions.kind, "director"), inArray(sessions.workspaceId, workspaceIds)),
    and(eq(sessions.kind, "director"), eq(sessions.userId, userId))
  )!;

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
 * file, open a pull request): their own, and the sessions of the
 * tasks assigned to them. Everyone can read a task session; only its task's
 * assignee writes in it, and only a workflow's executor in its nodes'.
 * Callers still check the kind: subagent transcripts stay read-only.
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
