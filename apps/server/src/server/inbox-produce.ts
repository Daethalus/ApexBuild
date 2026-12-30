// The Inbox producers: the backend events that fill a user's inbox. The store
// (see `inbox-store.ts`) answers what is in it; this file decides what lands
// there. Everything runs inside the caller's transaction, so an event and its
// notifications commit together, and every producer is best-effort silence:
// when there is nobody to tell (the session has no owner, no member's name
// matches a mention), it writes nothing and never throws.
//
// Producers, by the inbox's six kinds:
//
//   review   an agent moved a task to `in_review`        (tasks-store)
//   done     an agent moved a task to `done`             (tasks-store)
//   failure  a run of the user's chat session failed      (runs)
//   mention  a task comment `@`-names a workspace member (tasks-store)
//   workflow a workflow's notification output node ran   (workflow-runs)
//   failure  also: an update of the server or a worker failed (updates)
//   approval nothing yet: the backend has no approval flow to report
//
// Who hears about an event follows the session: the owner of the session the
// acting agent ran in (a subagent's session is owned by the same user as its
// parent chat), so notifications stay per-user like the rest of the inbox.
// The workflow notification is the exception: a workflow speaks for the
// workspace, so it reaches every member.
import { createHash } from "node:crypto";

import { eq } from "drizzle-orm";

import type { TaskActor, TaskStatus } from "@apex/protocol/tasks";

import type { Tx } from "./db/index.ts";
import {
  inboxItems,
  sessions,
  type TaskRow,
  type RunRow,
  users,
  workspaceMembers,
} from "./db/schema.ts";
import { createInboxItemInTx } from "./inbox-store.ts";

/** Longest text copied into the preview line and the body. */
const MAX_PREVIEW_CHARS = 160;
const MAX_BODY_CHARS = 2_000;

const clip = (text: string, max: number) =>
  text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1)).trimEnd()}…`;

/** The first line of a text, for previews. */
const firstLine = (text: string) => {
  const line = text.trim().split("\n", 1)[0] ?? "";
  return clip(line, MAX_PREVIEW_CHARS);
};

/** The user a session belongs to, or `null` (legacy rows have no owner). */
async function sessionOwner(
  tx: Tx,
  sessionId: string
): Promise<{ userId: string; title: string } | null> {
  const [row] = await tx
    .select({ userId: sessions.userId, title: sessions.title })
    .from(sessions)
    .where(eq(sessions.id, sessionId));
  return row?.userId ? { userId: row.userId, title: row.title } : null;
}

/** Something about the server itself, for every server admin: in the first workspace they are in, because an inbox item has one. */
export async function notifyServerAdminsInTx(tx: Tx, { title, body }: { title: string; body: string }): Promise<void> {
  const admins = await tx
    .select({ userId: users.id, workspaceId: workspaceMembers.workspaceId })
    .from(users)
    .innerJoin(workspaceMembers, eq(workspaceMembers.userId, users.id))
    .where(eq(users.serverAdmin, true))
    .orderBy(users.id, workspaceMembers.createdAt);
  const told = new Set<string>();
  for (const { userId, workspaceId } of admins) {
    if (told.has(userId)) continue;
    told.add(userId);
    await createInboxItemInTx(tx, workspaceId, userId, {
      kind: "failure",
      title: clip(title, 80),
      sender: "ApexBuild",
      preview: firstLine(body),
      body: clip(body, MAX_BODY_CHARS),
    });
  }
}

/** An agent moved a task to `in_review` or `done`. Only agents notify: a
 *  status a user set themselves is not news to them. */
export async function notifyTaskStatusInTx(
  tx: Tx,
  task: TaskRow,
  from: TaskStatus,
  to: TaskStatus,
  actor: TaskActor
): Promise<void> {
  if (actor.kind !== "agent") return;
  if (to !== "in_review" && to !== "done") return;
  const owner = await sessionOwner(tx, actor.sessionId);
  if (!owner) return;

  const ready = to === "in_review";
  await createInboxItemInTx(tx, task.workspaceId, owner.userId, {
    kind: ready ? "review" : "done",
    title: clip(`Task #${task.number} "${task.title}" is ${ready ? "ready for review" : "completed"}`, 80),
    sender: actor.agent.name,
    preview: firstLine(task.description) || `Moved from ${from} to ${to}.`,
    body: clip(
      [
        `${actor.agent.name} moved task #${task.number} "${task.title}" from ${from} to ${to}.`,
        task.description ? `\n${task.description}` : "",
      ].join("\n"),
      MAX_BODY_CHARS
    ),
    sessionId: actor.sessionId,
  });
}

/** A `@name` in a task comment. `name` matches, case-insensitively, a member's
 *  email name (the part before `@`), their full name, or any word of it
 *  ("@alice" finds "Alice Liddell"); agents can be named too, but only
 *  members have inboxes. One comment notifies each mentioned member once. */
export async function notifyTaskCommentInTx(
  tx: Tx,
  task: TaskRow,
  body: string,
  actor: TaskActor
): Promise<void> {
  const names = [...new Set(mentionTokens(body))].map((name) => name.toLowerCase());
  if (!names.length) return;

  const members = await tx
    .select({ userId: users.id, email: users.email, name: users.name })
    .from(workspaceMembers)
    .innerJoin(users, eq(users.id, workspaceMembers.userId))
    .where(eq(workspaceMembers.workspaceId, task.workspaceId));

  const mentioned = new Set<string>();
  for (const member of members) {
    const candidates = [
      member.email.split("@", 1)[0],
      member.name,
      ...member.name.split(/\s+/),
    ]
      .map((candidate) => candidate.trim().toLowerCase())
      .filter(Boolean);
    if (names.some((name) => candidates.includes(name))) mentioned.add(member.userId);
  }
  if (!mentioned.size) return;

  const sender = actor.kind === "agent" ? actor.agent.name : "Task comment";
  const lead =
    actor.kind === "agent"
      ? `${actor.agent.name} commented on task #${task.number} "${task.title}":`
      : `A comment on task #${task.number} "${task.title}":`;
  const sessionId = actor.kind === "agent" ? actor.sessionId : null;
  for (const userId of mentioned) {
    await createInboxItemInTx(tx, task.workspaceId, userId, {
      kind: "mention",
      title: clip(`You were mentioned in task #${task.number} "${task.title}"`, 80),
      sender,
      preview: firstLine(body),
      body: clip(`${lead}\n\n${body}`, MAX_BODY_CHARS),
      sessionId,
    });
  }
}

/** The `@`-names a comment carries: `@` + one word of letters, digits and
 *  `._-`, so trailing punctuation ("@bob,") doesn't stick to the name. */
function mentionTokens(body: string): string[] {
  return [...body.matchAll(/@([A-Za-z0-9._-]+)/g)].map((match) => match[1]);
}

/** A run failed. Only the user's own chats (and the task sessions they
 *  started) are reported: a subagent's failure
 *  is handled by its manager (which reports in the chat it came from), and a
 *  workflow's runs are watched on the workflow's own page. */
export async function notifyRunFailedInTx(tx: Tx, run: RunRow, error?: string): Promise<void> {
  const [session] = await tx
    .select({
      workspaceId: sessions.workspaceId,
      kind: sessions.kind,
      userId: sessions.userId,
      title: sessions.title,
    })
    .from(sessions)
    .where(eq(sessions.id, run.sessionId));
  // A task session's failure goes to whoever started its manager. A chat or
  // task session always belongs to a workspace; the check narrows the type.
  if (
    (session?.kind !== "chat" && session?.kind !== "task") ||
    !session.userId ||
    !session.workspaceId
  ) {
    return;
  }

  await createInboxItemInTx(tx, session.workspaceId, session.userId, {
    kind: "failure",
    title: clip(`Run failed: ${session.title}`, 80),
    sender: "Manager agent",
    preview: firstLine(error ?? "The run ended with a failure."),
    body: clip(
      `The manager agent's run in "${session.title}" failed.` +
        (error ? `\n\n${error}` : "\n\nThe run ended with a failure."),
      MAX_BODY_CHARS
    ),
    sessionId: run.sessionId,
  });
}

/** The preview a workflow notification shows in the list: its body's first
 *  line, capped. */
function previewOf(body: string): string {
  return body.replace(/\s+/g, " ").trim().slice(0, 140);
}

/**
 * The id of one workflow delivery: the same run, node and member always map
 * to the same id, so a run that is retried after a lost commit can't notify
 * anyone twice. SHA-256 of the three ids, laid out as a UUID (version 5,
 * RFC-4122 variant), because the column is one.
 */
function deliveryId(runId: string, nodeId: string, userId: string): string {
  const hex = createHash("sha256")
    .update(`${runId}\0${nodeId}\0${userId}`)
    .digest("hex");
  const variant = ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `5${hex.slice(13, 16)}`,
    `${variant}${hex.slice(17, 20)}`,
    hex.slice(20, 32),
  ].join("-");
}

/**
 * A workflow run reached a notification output node: write one inbox item
 * for every member of the workspace. Runs inside the transaction that
 * advances the run, so the items commit together with the node's completion.
 * Returns how many members the item was written for (members who already
 * have it — a retried delivery — are skipped).
 */
export async function deliverWorkflowNotification(
  tx: Tx,
  params: {
    workspaceId: string;
    /** The run that delivers; part of every item's stable id. */
    runId: string;
    /** The output node that delivers; part of every item's stable id. */
    nodeId: string;
    title: string;
    body: string;
    /** Who or what produced the item: the workflow's name. */
    sender: string;
  }
): Promise<number> {
  const members = await tx
    .select({ userId: workspaceMembers.userId })
    .from(workspaceMembers)
    .where(eq(workspaceMembers.workspaceId, params.workspaceId));
  if (!members.length) return 0;
  const preview = previewOf(params.body);
  const written = await tx
    .insert(inboxItems)
    .values(
      members.map(({ userId }) => ({
        id: deliveryId(params.runId, params.nodeId, userId),
        workspaceId: params.workspaceId,
        userId,
        kind: "workflow" as const,
        title: params.title,
        sender: params.sender,
        preview,
        body: params.body,
      }))
    )
    .onConflictDoNothing()
    .returning({ id: inboxItems.id });
  return written.length;
}
