// Watchdog escalations: the durable queue of workspace
// problems that need a person's or a director's decision. The watchdog
// (`watchdog.ts`) is the only producer; this file is what the landing page,
// the overview and the director tools read, and what resolves or hands one to
// a director session.
//
// Every query is scoped to the caller through `workspace_members`, like the
// rest of the app: a user only ever sees the escalations of workspaces they
// can open, and only an admin (or the owner of the session that had the
// problem) may resolve one.
import { and, desc, eq, inArray, isNull, or, sql, type SQL } from "drizzle-orm";

import type {
  Escalation,
  EscalationSeverity,
  EscalationSource,
  EscalationStatus,
} from "@apex/protocol/director";

import { sessionHref } from "../lib/workspaces/links.ts";
import { isWorkspaceAdmin } from "../lib/workspaces/types.ts";

import { db, isUuid, type Tx } from "./db/index.ts";
import {
  escalations,
  type EscalationRow,
  sessions,
  workspaceMembers,
  workspaces,
} from "./db/schema.ts";

/** One page of escalations when the caller doesn't ask for a size. */
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
/** Statuses that still need someone: what the overview and the badge count. */
export const OPEN_ESCALATION_STATUSES = ["open", "in_progress"] as const;
/** A resolved or dismissed escalation stays closed this long for its source
 *  key; a problem that comes back after that reopens the same row. */
export const ESCALATION_COOLDOWN_MS = 24 * 60 * 60_000;
const RESOLVED_STATUSES = ["resolved", "dismissed"] as const;

const clip = (text: string, max: number) =>
  text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1)).trimEnd()}…`;

/** One escalation the watchdog wants to record, deduplicated by its source key. */
export type NewEscalation = {
  workspaceId: string;
  source: EscalationSource;
  /** Stable per problem: `<run id>:<issue kind>` or `<run id>:failed`. */
  sourceKey: string;
  /** Later runs with the same key join this escalation (`watchdog.ts`). */
  groupKey?: string | null;
  severity?: EscalationSeverity;
  title: string;
  body?: string;
  /** The session that had the problem, for the landing page's deep link. */
  sessionId?: string | null;
};

/** What `listEscalations` filters by. */
export type EscalationFilter = {
  /** One status, or `all` (the default) for every status. */
  status?: EscalationStatus | "all";
  /** Only this workspace (the caller must still be a member). */
  workspaceId?: string;
  /** 1–200, default 50. */
  limit?: number;
};

/**
 * Insert one escalation, deduplicated by `(source, source_key)`: the unique
 * index means a second sweep does nothing.
 * Returns the row when it was inserted, null when it already existed.
 */
export async function recordEscalation(
  input: NewEscalation,
  tx?: Tx
): Promise<EscalationRow | null> {
  const [row] = await (tx ?? db())
    .insert(escalations)
    .values({
      workspaceId: input.workspaceId,
      source: input.source,
      sourceKey: input.sourceKey,
      groupKey: input.groupKey ?? null,
      severity: input.severity ?? "warning",
      title: clip(input.title, 200),
      body: input.body ?? "",
      sessionId: input.sessionId ?? null,
    })
    .onConflictDoNothing()
    .returning();
  return row ?? null;
}

/**
 * Reopen a resolved or dismissed escalation whose problem came back after the
 * cooldown: same row and key, open again, and ready for
 * the watchdog to notify. `refresh` replaces the text when the new occurrence
 * says something different. Null when it is not resolved/dismissed (an open
 * one stays open, nothing to do).
 */
export async function reopenEscalation(
  id: string,
  refresh: {
    severity?: EscalationSeverity;
    title?: string;
    body?: string;
    sessionId?: string | null;
  } = {},
  tx?: Tx
): Promise<EscalationRow | null> {
  if (!isUuid(id)) return null;
  const [row] = await (tx ?? db())
    .update(escalations)
    .set({
      status: "open",
      resolution: "",
      ...(refresh.severity && { severity: refresh.severity }),
      ...(refresh.title && { title: clip(refresh.title, 200) }),
      ...(refresh.body !== undefined && { body: refresh.body }),
      ...(refresh.sessionId !== undefined && { sessionId: refresh.sessionId }),
      updatedAt: new Date(),
    })
    .where(and(eq(escalations.id, id), inArray(escalations.status, [...RESOLVED_STATUSES])))
    .returning();
  return row ?? null;
}

/**
 * The escalations that already exist for these source keys, whatever their
 * status. The watchdog reads them in one query to decide what is new, what is
 * in its cooldown and what may reopen.
 */
export async function escalationsForKeys(
  keys: { source: EscalationSource; sourceKey: string }[],
  tx?: Tx
): Promise<EscalationRow[]> {
  const sourceKeys = [...new Set(keys.map((key) => key.sourceKey))];
  if (!sourceKeys.length) return [];
  const rows = await (tx ?? db())
    .select()
    .from(escalations)
    .where(inArray(escalations.sourceKey, sourceKeys));
  const wanted = new Set(keys.map((key) => `${key.source}\u0000${key.sourceKey}`));
  return rows.filter((row) => wanted.has(`${row.source}\u0000${row.sourceKey}`));
}

/** The columns every read returns: the escalation plus the workspace it is in. */
const joined = {
  id: escalations.id,
  workspaceId: escalations.workspaceId,
  workspaceName: workspaces.name,
  workspaceSlug: workspaces.slug,
  source: escalations.source,
  severity: escalations.severity,
  title: escalations.title,
  body: escalations.body,
  status: escalations.status,
  directorSessionId: escalations.directorSessionId,
  sessionId: escalations.sessionId,
  createdAt: escalations.createdAt,
  updatedAt: escalations.updatedAt,
};

type JoinedRow = {
  id: string;
  workspaceId: string;
  workspaceName: string;
  workspaceSlug: string;
  source: EscalationSource;
  severity: EscalationSeverity;
  title: string;
  body: string;
  status: EscalationStatus;
  directorSessionId: string | null;
  sessionId: string | null;
  createdAt: Date;
  updatedAt: Date;
};

/**
 * The first turn a director gets for an escalation: the facts, the link to the
 * affected session and what the watchdog already saw. It is a normal user
 * message in the director session, labelled because it comes from the platform.
 * `workers` compares the workers around that time (`worker-comparison.ts`).
 */
export function escalationBrief(escalation: Escalation, workers = ""): string {
  const lines = [
    `[Watchdog] An escalation needs your attention in "${escalation.workspace.name}".`,
    "",
    `**${escalation.title}**`,
    "",
    escalation.body || "(no details)",
    "",
    `Workspace: ${escalation.workspace.name} (/${escalation.workspace.slug})`,
    escalation.sessionId
      ? `Session: ${sessionHref(escalation.sessionId)}`
      : null,
    `Severity: ${escalation.severity}`,
    `Escalation: ${escalation.id}`,
    "",
    ...(workers ? [workers, ""] : []),
    "Read the session and its run issues first, then choose: retry the run, tell the user with notify_user, or resolve the escalation with what you found. Ask before anything destructive.",
  ].filter((line): line is string => line !== null);
  return lines.join("\n");
}

const toEscalation = (row: JoinedRow): Escalation => ({
  id: row.id,
  workspace: { id: row.workspaceId, name: row.workspaceName, slug: row.workspaceSlug },
  source: row.source,
  severity: row.severity,
  title: row.title,
  body: row.body,
  status: row.status,
  directorSessionId: row.directorSessionId,
  sessionId: row.sessionId,
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
});

/** The caller's membership of the escalation's workspace, as a subquery. */
const memberOf = (userId: string) =>
  inArray(
    escalations.workspaceId,
    db()
      .select({ workspaceId: workspaceMembers.workspaceId })
      .from(workspaceMembers)
      .where(eq(workspaceMembers.userId, userId))
  );

/**
 * Which escalations a member may see: the workspace-owned ones (no session),
 * their own session's, and every one in a workspace they administer. Another
 * member's chat is private even from the escalation list.
 */
const visibleTo = (userId: string): SQL =>
  or(
    isNull(escalations.sessionId),
    inArray(
      escalations.sessionId,
      db()
        .select({ id: sessions.id })
        .from(sessions)
        .where(eq(sessions.userId, userId))
    ),
    inArray(
      escalations.workspaceId,
      db()
        .select({ workspaceId: workspaceMembers.workspaceId })
        .from(workspaceMembers)
        .where(
          and(eq(workspaceMembers.userId, userId), eq(workspaceMembers.role, "admin"))
        )
    )
  )!;

/** Escalations matching `where`, newest first, joined to their workspace and
 *  limited to the caller's workspaces. */
async function queryEscalations(
  userId: string,
  where: (SQL | undefined)[],
  limit: number,
  tx?: Tx
): Promise<Escalation[]> {
  const take = Math.min(Math.max(Math.floor(limit) || DEFAULT_LIMIT, 1), MAX_LIMIT);
  const rows = await (tx ?? db())
    .select(joined)
    .from(escalations)
    .innerJoin(workspaces, eq(workspaces.id, escalations.workspaceId))
    .where(and(memberOf(userId), visibleTo(userId), ...where))
    .orderBy(desc(escalations.createdAt), desc(escalations.id))
    .limit(take);
  return rows.map(toEscalation);
}

/** The caller's escalations across every workspace they belong to, newest first. */
export async function listEscalations(
  userId: string,
  filter: EscalationFilter = {}
): Promise<Escalation[]> {
  const where: (SQL | undefined)[] = [];
  if (filter.status && filter.status !== "all") {
    where.push(eq(escalations.status, filter.status));
  }
  if (filter.workspaceId) {
    if (!isUuid(filter.workspaceId)) return [];
    where.push(eq(escalations.workspaceId, filter.workspaceId));
  }
  return queryEscalations(userId, where, filter.limit ?? DEFAULT_LIMIT);
}

/** One escalation, when the caller can open its workspace. */
export async function getEscalation(
  userId: string,
  id: string,
  tx?: Tx
): Promise<Escalation | null> {
  if (!isUuid(id)) return null;
  const [row] = await queryEscalations(userId, [eq(escalations.id, id)], 1, tx);
  return row ?? null;
}

/** What the landing page's overview shows: the escalations still needing
 *  someone (`open` and `in_progress`), newest first. */
export async function escalationsForOverview(
  userId: string,
  limit = 5
): Promise<Escalation[]> {
  return queryEscalations(
    userId,
    [inArray(escalations.status, [...OPEN_ESCALATION_STATUSES])],
    limit
  );
}

/** How many of the caller's escalations still need someone, across their workspaces. */
export async function openEscalationCount(userId: string): Promise<number> {
  const [row] = await db()
    .select({ count: sql<number>`count(*)` })
    .from(escalations)
    .where(
      and(
        memberOf(userId),
        visibleTo(userId),
        inArray(escalations.status, [...OPEN_ESCALATION_STATUSES])
      )
    );
  return row?.count ?? 0;
}

/**
 * Resolve or dismiss one escalation. The caller must be able to open its
 * workspace, and either be an admin of it or own the session that had the
 * problem: a member can close what happened in their own chat, an admin can
 * close anything. Null when the escalation doesn't exist or the caller may
 * not touch it.
 */
export async function resolveEscalation(
  userId: string,
  id: string,
  status: Extract<EscalationStatus, "resolved" | "dismissed">,
  note = ""
): Promise<Escalation | null> {
  if (!isUuid(id)) return null;
  const [access] = await db()
    .select({
      role: workspaceMembers.role,
      sessionUserId: sessions.userId,
    })
    .from(escalations)
    .innerJoin(
      workspaceMembers,
      and(
        eq(workspaceMembers.workspaceId, escalations.workspaceId),
        eq(workspaceMembers.userId, userId)
      )
    )
    .leftJoin(sessions, eq(sessions.id, escalations.sessionId))
    .where(eq(escalations.id, id));
  if (!access) return null;
  if (!isWorkspaceAdmin(access.role) && access.sessionUserId !== userId) return null;

  const [row] = await db()
    .update(escalations)
    .set({ status, resolution: clip(note, 2_000), updatedAt: new Date() })
    .where(and(eq(escalations.id, id), memberOf(userId)))
    .returning({ id: escalations.id });
  return row ? getEscalation(userId, id) : null;
}

/**
 * Attach the director session that took this escalation. The session is created elsewhere (the director API); this only
 * records the handoff, and moves an `open` escalation to `in_progress` so the
 * landing page shows it is being worked on. Null when the caller is not a
 * member of the escalation's workspace.
 */
export async function attachDirectorSession(
  userId: string,
  escalationId: string,
  directorSessionId: string | null
): Promise<Escalation | null> {
  if (!isUuid(escalationId)) return null;
  const [row] = await db()
    .update(escalations)
    .set({
      directorSessionId,
      updatedAt: new Date(),
      status: sql`case when ${escalations.status} = 'open' then 'in_progress' else ${escalations.status} end`,
    })
    .where(
      and(
        eq(escalations.id, escalationId),
        memberOf(userId),
        visibleTo(userId)
      )
    )
    .returning({ id: escalations.id });
  return row ? getEscalation(userId, escalationId) : null;
}
