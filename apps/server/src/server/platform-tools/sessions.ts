// Session tools: read-only search of this workspace's sessions. Sessions
// belong to users, but their info is shared read-only across the workspace,
// so both roles may read any session in it — including other users' chats and
// subagent transcripts — and may never write. The workspace comes from the
// calling run (never tool input), which is what keeps the reads scoped.
import { and, asc, desc, eq, inArray, ne, or, sql, type SQL } from "drizzle-orm";

import type {
  GetSessionInput,
  SearchSessionsInput,
} from "@apex/protocol/tools";

import { isUuid, type Tx } from "../db/index.ts";
import { messages, type MessageRow, sessions } from "../db/schema.ts";
import { listRunIssues, tail } from "../run-issues.ts";
import { ToolError, type ToolContext } from "./types.ts";
import type { RunIssue } from "@apex/protocol/run-issues";

/** Longest message text one message contributes to a `get_session` result. */
const MAX_MESSAGE_CHARS = 4_000;
/** Excerpt length around a search match, on one line. */
const EXCERPT_CHARS = 240;
/** Message rows examined for excerpts, so a broad query stays bounded. */
const MAX_EXCERPT_ROWS = 300;
/** Run issues the first page of `get_session` shows, newest first. */
const MAX_TOOL_ISSUES = 8;
/** Console tail one issue contributes; the full record is in the admin API. */
const ISSUE_OUTPUT_CHARS = 1_200;
/** Default page sizes, chosen with the 20k-character tool result cap in mind. */
const DEFAULT_SEARCH_LIMIT = 20;
const DEFAULT_READ_LIMIT = 50;

const json = (value: unknown) => JSON.stringify(value);

/** `value` matched literally by LIKE/ILIKE (backslash is Postgres's default escape). */
const escapeLike = (value: string) => value.replace(/[\\%_]/g, "\\$&");

/** Postgres text can't hold NUL; strip it before it reaches a query. */
const noNul = (value: string) => value.replaceAll("\0", "");

/**
 * `true` when one of the message's versions matches ILIKE `${like}`. `versions`
 * is a jsonb array of strings, so the match sees the plain text of each version
 * (jsonb's escaped rendering would be wrong).
 */
function versionMatches(column: typeof messages.versions, like: string): SQL {
  return sql`exists (
    select 1 from jsonb_array_elements_text(${column}) as v(text) where v.text ilike ${like}
  )`;
}

export const sessionTools = {
  /**
   * List this workspace's chat sessions, newest first, optionally filtered by
   * a query that matches titles or message text. Read-only.
   */
  async searchSessions(ctx: ToolContext, input: SearchSessionsInput, tx: Tx) {
    const query = noNul(input.query?.trim() ?? "");
    const limit = input.limit ?? DEFAULT_SEARCH_LIMIT;
    const like = query ? `%${escapeLike(query)}%` : "";

    // Chats and task sessions: the conversations people have with managers.
    const filters: SQL[] = [
      eq(sessions.workspaceId, ctx.workspaceId),
      inArray(sessions.kind, ["chat", "task"]),
    ];
    if (like) {
      // Correlated with the outer `sessions` row: `messages` is the subquery's
      // own table, so the version match below reads that row's versions.
      const matches =
        or(
          sql`${sessions.title} ilike ${like}`,
          sql`exists (
            select 1 from ${messages}
            where ${messages.sessionId} = ${sessions.id} and ${versionMatches(messages.versions, like)}
          )`
        )!;
      filters.push(matches);
    }
    const where = and(...filters);

    const [rows, [count]] = await Promise.all([
      tx
        .select({
          id: sessions.id,
          title: sessions.title,
          createdAt: sessions.createdAt,
          updatedAt: sessions.updatedAt,
        })
        .from(sessions)
        .where(where)
        .orderBy(desc(sessions.updatedAt), desc(sessions.id))
        .limit(limit),
      tx.select({ total: sql<number>`count(*)` }).from(sessions).where(where),
    ]);

    if (!rows.length) {
      return query
        ? `No session in this workspace matches "${query}".`
        : "This workspace has no chat sessions yet.";
    }

    // Message counts, and for a query the excerpts around its first matches.
    const ids = rows.map((r) => r.id);
    const [counts, matched] = await Promise.all([
      tx
        .select({ sessionId: messages.sessionId, total: sql<number>`count(*)` })
        .from(messages)
        .where(inArray(messages.sessionId, ids))
        .groupBy(messages.sessionId),
      like
        ? tx
            .select({
              sessionId: messages.sessionId,
              position: messages.position,
              versions: messages.versions,
            })
            .from(messages)
            .where(and(inArray(messages.sessionId, ids), versionMatches(messages.versions, like)))
            .orderBy(asc(messages.position))
            .limit(MAX_EXCERPT_ROWS)
        : Promise.resolve([]),
    ]);
    const totals = new Map(counts.map((c) => [c.sessionId, c.total]));
    const excerpt = new Map<string, string>();
    for (const row of matched) {
      if (excerpt.has(row.sessionId)) continue;
      const text = excerptOf(row, query);
      if (text) excerpt.set(row.sessionId, text);
    }

    return json({
      sessions: rows.map((r) => ({
        id: r.id,
        title: r.title,
        createdAt: r.createdAt.toISOString(),
        updatedAt: r.updatedAt.toISOString(),
        messages: totals.get(r.id) ?? 0,
        self: r.id === ctx.sessionId,
        ...(excerpt.has(r.id) && { excerpt: excerpt.get(r.id)! }),
      })),
      total: count?.total ?? rows.length,
      // Another page exists beyond the `limit`; get_session reads the ids.
      more: (count?.total ?? rows.length) > rows.length,
    });
  },

  /**
   * Read one session of this workspace: its messages in order, one page of
   * `limit` from `offset`. Read-only. Subagent transcripts can be read too.
   */
  async getSession(ctx: ToolContext, input: GetSessionInput, tx: Tx) {
    const id = noNul(input.session).trim();
    if (!isUuid(id)) throw new ToolError("That is not a session id; search_sessions lists them.");
    const [session] = await tx
      .select({
        id: sessions.id,
        title: sessions.title,
        kind: sessions.kind,
        createdAt: sessions.createdAt,
        updatedAt: sessions.updatedAt,
      })
      .from(sessions)
      .where(
        and(
          eq(sessions.id, id),
          eq(sessions.workspaceId, ctx.workspaceId),
          // A director session is account-level; another member's manager
          // must not read it even if it knows the id.
          ne(sessions.kind, "director")
        )
      );
    if (!session) {
      throw new ToolError("No session with that id in this workspace. (search_sessions lists ids.)");
    }

    const limit = input.limit ?? DEFAULT_READ_LIMIT;
    const offset = input.offset ?? 0;
    const scope = eq(messages.sessionId, id);
    const [rows, [count]] = await Promise.all([
      tx
        .select()
        .from(messages)
        .where(scope)
        .orderBy(asc(messages.position))
        .limit(limit)
        .offset(offset),
      tx.select({ total: sql<number>`count(*)` }).from(messages).where(scope),
    ]);
    const total = count?.total ?? 0;
    // What went wrong with the session's runs (a failure, a runner that went
    // silent, a requeue), on the first page only and before the messages, so
    // the result's size cap never cuts it off.
    const issues = offset === 0 ? await listRunIssues({ sessionId: id, limit: MAX_TOOL_ISSUES }, tx) : [];

    return json({
      session: {
        id: session.id,
        title: session.title,
        kind: session.kind,
        createdAt: session.createdAt.toISOString(),
        updatedAt: session.updatedAt.toISOString(),
        self: session.id === ctx.sessionId,
      },
      ...(issues.length && { runIssues: issues.map(toToolIssue) }),
      total,
      offset,
      more: offset + rows.length < total,
      messages: rows.map(toToolMessage),
    });
  },
};

/** A run issue as the tool shows it: the console tail shortened. */
function toToolIssue(issue: RunIssue) {
  const { output, ...details } = issue.details;
  return {
    runId: issue.runId,
    attempt: issue.attempt,
    at: issue.createdAt,
    source: issue.source,
    kind: issue.kind,
    message: issue.message,
    details: {
      ...details,
      ...(typeof output === "string" && output && { output: tail(output, ISSUE_OUTPUT_CHARS) }),
    },
  };
}

/** A message as the tool shows it: its place, role, text and tool names. */
function toToolMessage(row: MessageRow) {
  const text = row.versions[0] ?? "";
  return {
    position: row.position,
    role: row.role,
    text: cut(text, MAX_MESSAGE_CHARS),
    // Tool calls are summarized by name: inputs and outputs can be huge, and
    // the surrounding messages already carry the conversation.
    ...(row.tools?.length && { tools: [...new Set(row.tools.map((t) => t.name))] }),
    ...(row.kind && { kind: row.kind }),
  };
}

/** The excerpt around `query`'s first match in the row's current version. */
function excerptOf(row: Pick<MessageRow, "versions">, query: string): string | null {
  if (!query) return null;
  for (const text of row.versions) {
    const at = text.toLowerCase().indexOf(query.toLowerCase());
    if (at === -1) continue;
    const pad = (EXCERPT_CHARS - query.length) / 2;
    const start = Math.max(0, Math.floor(at - pad));
    const end = Math.min(text.length, Math.ceil(at + query.length + pad));
    const oneLine = text.slice(start, end).replace(/\s+/g, " ").trim();
    return cut(
      `${start > 0 ? "…" : ""}${oneLine}${end < text.length ? "…" : ""}`,
      EXCERPT_CHARS + 2
    );
  }
  return null;
}

/** `text` cut to `max` characters, marked when it was cut. */
function cut(text: string, max: number) {
  return text.length > max ? `${text.slice(0, max)}… (truncated)` : text;
}
