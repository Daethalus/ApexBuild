// The account-level director: one `director_agents` row
// per user, its runtime chain, and the user's director sessions.
//
// A director session is a normal session with `kind = 'director'`; its
// `workspace_id` is only an anchor (the user's first workspace when they have
// one), and is null for an account that hasn't created or joined one yet.
// Every director query filters by `user_id` and `kind = 'director'`, never by
// workspace membership. The runs are normal director runs: `sandbox: false`,
// no git assignment, no files and the platform tools only (runs.ts and
// agent-environment.ts).
import { and, desc, eq, isNull, sql } from "drizzle-orm";

import type { RuntimeChoice, RuntimeInfo } from "@apex/protocol/agents";
import { AGENT_LIMITS } from "@apex/protocol/agents";
import type { DirectorAgent, DirectorSessionSummary } from "@apex/protocol/director";
import type { AssignedAgent } from "@apex/protocol/runner";
import {
  DEFAULT_SESSION_AUTONOMY,
  type ChatMessage,
  type ChatRequest,
  type RunInfo,
  type SessionAutonomy,
  type SessionDetail,
  type SessionEvent,
} from "@apex/protocol/sessions";

import { directorEnvironment } from "./agent-environment.ts";
import { db, isUniqueViolation, isUuid } from "./db/index.ts";
import { directorAgents, type DirectorAgentRow, sessions } from "./db/schema.ts";
import { toolSpecsFor } from "./platform-tools/registry.ts";
import { getRuntimes, parseChain, resolveChain } from "./runtimes.ts";
import { FILES_ONLY_PROMPT, queueRun } from "./runs.ts";
import {
  appendEvents,
  deleteSession,
  DIRECTOR_SESSION_TITLE,
  directorAutoTitle,
  getSession,
  isPlaceholderTitle,
  loadMessages,
  lockSession,
  messageTitleSource,
  newMessageId,
} from "./sessions-store.ts";
import { openEscalationCount } from "./escalations-store.ts";
import { cancelRun } from "./runs.ts";
import { firstWorkspace } from "./workspaces-store.ts";

/** A bad request to the director API, with its HTTP status. */
export class DirectorError extends Error {
  readonly status: number;
  
  constructor(
    message: string,
    status: number
  ) {
    super(message);
    this.status = status;
    this.name = "DirectorError";
  }
}

/** What a new director is called, until its owner renames it. */
const DEFAULT_DIRECTOR_NAME = "Director";

/**
 * What a new director is told, before its owner edits it in Settings →
 * Director. It is the user's delegate, not a workspace member or a superuser.
 */
export const DEFAULT_DIRECTOR_INSTRUCTIONS = `You are my director: the account-level agent I talk to from my ApexBuild home. You look after every workspace I can open, and you act as me through the platform tools, never beyond my own access.

How to work:
- Start from the facts. Use the platform tools to read workspaces, tasks, sessions, run issues and escalations before you answer. Never invent a workspace id, a session id or a number.
- Say what you found and what you did, naming the workspace. Then say what you need from me.
- Follow this session's autonomy level (the environment states it): ask before destructive actions (deleting an agent or a task, removing a member, changing a role) when it is Ask first; when it is Automatic approval, go ahead and say what you did.
- You have no shell, no filesystem and no git. The platform tools are the only way you can act; never claim to have read or run anything yourself.
- When something needs my decision, give me the options and your recommendation in the reply.

Your replies are rendered as GitHub-flavored Markdown on the account home.`;

/** The runtime chain a new director starts with: the catalog's first runtime and model. */
function defaultRuntimes(catalog: RuntimeInfo[]): RuntimeChoice[] {
  for (const runtime of catalog) {
    const model = runtime.models[0];
    if (model) return [{ runtime: runtime.id, model: model.id }];
  }
  // No worker has reported a runtime yet: keep an empty chain, which the
  // settings page asks the user to fill in once one does.
  return [];
}

/** The row as the API sees it, with the chain's problems resolved like `agents-store.toDefinition`. */
function toDirector(row: DirectorAgentRow, catalog: RuntimeInfo[]): DirectorAgent {
  return {
    id: row.id,
    name: row.name,
    instructions: row.instructions,
    runtimes: row.runtimes,
    issues: resolveChain(row.runtimes, catalog).issues,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/**
 * The signed-in user's director, created on first read with a default
 * prompt and the catalog's first runnable model. One per account.
 */
export async function getOrCreateDirector(userId: string): Promise<DirectorAgent> {
  const catalog = await getRuntimes();
  const [existing] = await db()
    .select()
    .from(directorAgents)
    .where(eq(directorAgents.userId, userId));
  if (existing) return toDirector(existing, catalog);

  const [inserted] = await db()
    .insert(directorAgents)
    .values({
      userId,
      name: DEFAULT_DIRECTOR_NAME,
      instructions: DEFAULT_DIRECTOR_INSTRUCTIONS,
      runtimes: defaultRuntimes(catalog),
    })
    // Two first reads can race: the unique index keeps one row, and the loser
    // reads it below.
    .onConflictDoNothing({ target: directorAgents.userId })
    .returning();
  if (inserted) return toDirector(inserted, catalog);

  const [row] = await db()
    .select()
    .from(directorAgents)
    .where(eq(directorAgents.userId, userId));
  return toDirector(row!, catalog);
}

type DirectorInput = {
  name?: string;
  instructions?: string;
  runtimes?: RuntimeChoice[];
};

/** Validate a `PATCH /api/director` body. Updates may leave fields out. */
function parseDirectorInput(body: unknown, catalog: RuntimeInfo[]): DirectorInput {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new DirectorError("Invalid JSON body", 400);
  }
  const b = body as Record<string, unknown>;
  const input: DirectorInput = {};

  if (b.name !== undefined) {
    if (typeof b.name !== "string") throw new DirectorError("`name` must be a string", 400);
    const name = b.name.replace(/\s+/g, " ").trim();
    if (!name) throw new DirectorError("`name` can't be empty", 400);
    if (name.length > AGENT_LIMITS.name) {
      throw new DirectorError(`\`name\` is too long (at most ${AGENT_LIMITS.name} characters)`, 400);
    }
    input.name = name;
  }

  if (b.instructions !== undefined) {
    if (typeof b.instructions !== "string") {
      throw new DirectorError("`instructions` must be a string", 400);
    }
    // Postgres text can't hold U+0000.
    const instructions = b.instructions.replaceAll("\u0000", "").trim();
    if (!instructions) throw new DirectorError("`instructions` can't be empty", 400);
    if (instructions.length > AGENT_LIMITS.instructions) {
      throw new DirectorError(
        `\`instructions\` is too long (at most ${AGENT_LIMITS.instructions} characters)`,
        400
      );
    }
    input.instructions = instructions;
  }

  if (b.runtimes !== undefined) {
    const chain = parseChain(b.runtimes, AGENT_LIMITS.runtimes, catalog);
    if (typeof chain === "string") throw new DirectorError(chain, 400);
    input.runtimes = chain;
  }

  return input;
}

/** Apply a `UpdateDirectorRequest` body to the user's director. */
export async function updateDirector(userId: string, body: unknown): Promise<DirectorAgent> {
  const catalog = await getRuntimes();
  const input = parseDirectorInput(body, catalog);
  // Settings edits the row its GET created; this also covers a PATCH that
  // arrives first.
  await getOrCreateDirector(userId);
  const [row] = await db()
    .update(directorAgents)
    .set({ ...input, updatedAt: sql`now()` })
    .where(eq(directorAgents.userId, userId))
    .returning();
  return toDirector(row!, catalog);
}

/** A director session row as the API lists it. */
function toDirectorSummary(
  row: Pick<
    typeof sessions.$inferSelect,
    | "id"
    | "archivedAt"
    | "pinnedAt"
    | "title"
    | "createdAt"
    | "updatedAt"
    | "activeRun"
    | "lastRun"
    | "autonomy"
  >
): DirectorSessionSummary {
  const active = row.activeRun ?? null;
  const failed = !active && row.lastRun?.status === "failed";
  return {
    id: row.id,
    archivedAt: row.archivedAt?.toISOString() ?? null,
    pinnedAt: row.pinnedAt?.toISOString() ?? null,
    title: row.title,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    status: active ? (active.status === "queued" ? "queued" : "running") : failed ? "failed" : "idle",
    waiting: active?.waiting ?? null,
    error: failed ? (row.lastRun?.error ?? "The last run failed.") : null,
    autonomy: row.autonomy,
  };
}

/**
 * A new director session. Its anchor is the user's first workspace when they
 * have one, and null when they don't: a director is account-level, so it
 * works before any workspace exists. Every director query still filters by
 * owner and kind. Inserted directly, so no workspace workflow fires for it.
 */
export async function createDirectorSession(
  userId: string,
  autonomy: SessionAutonomy = DEFAULT_SESSION_AUTONOMY
): Promise<DirectorSessionSummary> {
  const anchor = await firstWorkspace(userId);
  // A session always has a director to talk to, even when Settings was never
  // opened.
  await getOrCreateDirector(userId);
  const [row] = await db()
    .insert(sessions)
    .values({
      title: DIRECTOR_SESSION_TITLE,
      workspaceId: anchor?.id ?? null,
      userId,
      kind: "director",
      autonomy,
    })
    .returning({
      id: sessions.id,
      archivedAt: sessions.archivedAt,
      pinnedAt: sessions.pinnedAt,
      title: sessions.title,
      createdAt: sessions.createdAt,
      updatedAt: sessions.updatedAt,
      activeRun: sessions.activeRun,
      lastRun: sessions.lastRun,
      autonomy: sessions.autonomy,
    });
  return toDirectorSummary(row);
}

/** The user's director sessions, newest first. */
export async function listDirectorSessions(userId: string, includeArchived = false): Promise<DirectorSessionSummary[]> {
  const rows = await db()
    .select({
      id: sessions.id,
      archivedAt: sessions.archivedAt,
      pinnedAt: sessions.pinnedAt,
      title: sessions.title,
      createdAt: sessions.createdAt,
      updatedAt: sessions.updatedAt,
      activeRun: sessions.activeRun,
      lastRun: sessions.lastRun,
      autonomy: sessions.autonomy,
    })
    .from(sessions)
    .where(and(eq(sessions.userId, userId), eq(sessions.kind, "director"), includeArchived ? undefined : isNull(sessions.archivedAt)))
    .orderBy(desc(sessions.updatedAt));
  return rows.map(toDirectorSummary);
}

/** The anchor workspace of one of the user's director sessions, or null when there is no such session. */
async function directorSessionAnchor(
  sessionId: string,
  userId: string
): Promise<{ workspaceId: string | null } | null> {
  if (!isUuid(sessionId)) return null;
  const [row] = await db()
    .select({ workspaceId: sessions.workspaceId })
    .from(sessions)
    .where(
      and(
        eq(sessions.id, sessionId),
        eq(sessions.userId, userId),
        eq(sessions.kind, "director")
      )
    );
  return row ?? null;
}

/**
 * One director session with its messages, as the workspace chat API returns a
 * chat. The owner and kind are checked first; the snapshot then reads the
 * session with its anchor workspace, if it has one.
 */
export async function getDirectorSession(
  sessionId: string,
  userId: string
): Promise<SessionDetail | null> {
  const anchor = await directorSessionAnchor(sessionId, userId);
  if (!anchor) return null;
  return getSession(sessionId, userId, anchor.workspaceId);
}

/** Delete one of the user's director sessions, its runs and its files. */
export async function deleteDirectorSession(sessionId: string, userId: string): Promise<boolean> {
  const anchor = await directorSessionAnchor(sessionId, userId);
  if (!anchor) return false;
  return (await deleteSession(sessionId, userId, anchor.workspaceId)) === "deleted";
}

/**
 * Stop the director session's active run (and anything a run started): the
 * same "Stop all" the workspace chat uses, after the owner-and-kind check.
 */
export async function stopDirectorRun(sessionId: string, userId: string): Promise<boolean> {
  const anchor = await directorSessionAnchor(sessionId, userId);
  if (!anchor) return false;
  const [row] = await db()
    .select({ activeRun: sessions.activeRun })
    .from(sessions)
    .where(
      and(
        eq(sessions.id, sessionId),
        eq(sessions.userId, userId),
        eq(sessions.kind, "director")
      )
    );
  if (!row) return false;
  // A director has no subagents to stop: cancel its active run, if any.
  if (row.activeRun) {
    await cancelRun(row.activeRun.id, anchor.workspaceId, userId).catch(() => null);
  }
  return true;
}

/** Open escalations the user may see or act on across their workspaces. */
export async function countOpenEscalations(userId: string): Promise<number> {
  return openEscalationCount(userId);
}

/** A run's agent, built from the director row: it never gets a sandbox machine. */
function assignDirector(row: DirectorAgentRow, catalog: RuntimeInfo[]): AssignedAgent | null {
  const { runtimes } = resolveChain(row.runtimes, catalog);
  if (!runtimes.length) return null;
  return {
    id: row.id,
    name: row.name,
    instructions: row.instructions,
    runtimes,
    sandbox: false,
  };
}

const CLIENT_MESSAGE_ID = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Record the user's turn in a director session, then queue its run: role
 * `director`, `sandbox: false`, the director environment and the director
 * platform tools. The run is claimed by a worker like any other. Files are
 * refused: a director has no filesystem.
 */
export async function startDirectorRun(
  sessionId: string,
  body: ChatRequest,
  userId: string
): Promise<RunInfo> {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new DirectorError("Invalid JSON body", 400);
  }
  // Check the session before touching the caller's director row: another
  // account's id is a 404 and creates nothing.
  if (!(await directorSessionAnchor(sessionId, userId))) {
    throw new DirectorError("Session not found", 404);
  }
  // A run always has a director to build its assignment from; settings may
  // never have been opened.
  await getOrCreateDirector(userId);

  let queued: RunInfo | undefined;

  try {
    await db().transaction(async (tx) => {
      const session = await lockSession(tx, sessionId);
      if (!session || session.kind !== "director" || session.userId !== userId) {
        throw new DirectorError("Session not found", 404);
      }
      if (session.activeRun) {
        throw new DirectorError("A reply is already in progress for this session", 409);
      }

      const [row] = await tx
        .select()
        .from(directorAgents)
        .where(eq(directorAgents.userId, userId));
      const agent = row ? assignDirector(row, await getRuntimes(tx)) : null;
      if (!agent) {
        throw new DirectorError(
          "Your director can't run: choose a runtime and model in Settings → Director.",
          409
        );
      }

      const history = await loadMessages(tx, sessionId);
      const events: SessionEvent[] = [];
      const enqueue = (prompt: string, generateTitle: boolean) =>
        queueRun(tx, {
          session,
          prompt,
          events,
          agent,
          role: "director",
          trigger: "user",
          environment: directorEnvironment(session.autonomy),
          tools: toolSpecsFor("director"),
          generateTitle,
        });

      if (body.regenerate) {
        const lastUser = history.findLast((m) => m.role === "user");
        if (!lastUser) throw new DirectorError("Nothing to regenerate", 400);
        const prompt =
          lastUser.versions[0] || (lastUser.attachments?.length ? FILES_ONLY_PROMPT : "");
        const last = history.at(-1);
        if (last?.role === "assistant") {
          events.push({ type: "message-removed", messageId: last.id });
        }
        queued = await enqueue(
          prompt,
          history.filter((m) => m.role === "user").length === 1 &&
            isPlaceholderTitle(session.title, messageTitleSource(lastUser))
        );
        return;
      }

      const text = typeof body.message === "string" ? body.message.trim() : "";
      // A director has no files: refusing them is clearer than attaching
      // nothing.
      if (body.attachments !== undefined && (!Array.isArray(body.attachments) || body.attachments.length)) {
        throw new DirectorError("The director doesn't take files.", 400);
      }
      if (!text) throw new DirectorError("`message` is required", 400);

      let id = newMessageId();
      if (body.messageId !== undefined) {
        if (
          typeof body.messageId !== "string" ||
          !CLIENT_MESSAGE_ID.test(body.messageId) ||
          history.some((m) => m.id === body.messageId)
        ) {
          throw new DirectorError("`messageId` is invalid or already used", 400);
        }
        id = body.messageId;
      }

      // The first message names the session right away; the agent's own title
      // replaces it once the runner reports one.
      const message: ChatMessage = { id, role: "user", versions: [text] };
      const title = directorAutoTitle(session.title, messageTitleSource(message));
      if (title) events.push({ type: "session-updated", title });
      events.push({ type: "message-added", message });

      queued = await enqueue(text, !!title);
      // A user message starts a fresh automatic-continuation budget, like a
      // workspace chat. Directors don't spawn subagents today, but the field
      // belongs to the session.
      await tx.update(sessions).set({ autoWakes: 0, archivedAt: null }).where(eq(sessions.id, sessionId));
    });
  } catch (err) {
    // `runs_one_active_per_session_idx`: another run is already in progress.
    if (isUniqueViolation(err)) {
      throw new DirectorError("A reply is already in progress for this session", 409);
    }
    throw err;
  }

  return queued!;
}

export type DirectorSessionChange =
  | { pinned: boolean }
  | { archived: boolean }
  | { autonomy: SessionAutonomy };

export async function updateDirectorSession(
  id: string,
  userId: string,
  change: DirectorSessionChange
): Promise<boolean> {
  if (!isUuid(id)) return false;
  if ("autonomy" in change) {
    return db().transaction(async (tx) => {
      const session = await lockSession(tx, id);
      if (!session || session.userId !== userId || session.kind !== "director") return false;
      if (session.autonomy === change.autonomy) return true;
      await tx.update(sessions).set({ autonomy: change.autonomy }).where(eq(sessions.id, id));
      await appendEvents(tx, id, [{ type: "autonomy-updated", autonomy: change.autonomy }]);
      return true;
    });
  }
  const [row] = await db()
    .update(sessions)
    .set("pinned" in change
      ? { pinnedAt: change.pinned ? new Date() : null }
      : { archivedAt: change.archived ? new Date() : null }
    )
    .where(and(eq(sessions.id, id), eq(sessions.userId, userId), eq(sessions.kind, "director")))
    .returning({ id: sessions.id });
  return Boolean(row);
}
