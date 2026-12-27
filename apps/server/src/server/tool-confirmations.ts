// The user's confirmation of a call that must not act first: a director's
// destructive GitHub call and a manager's knowledge base write. The model can't
// confirm on the user's behalf: a call that needs it answers with a code
// instead of acting, and the code works only after the session's own user
// replied "confirm <code>" in a message of theirs written after it was asked,
// as their latest message. It works once, for the exact request it was asked
// for, for an hour.
import { createHash } from "node:crypto";

import { and, desc, eq, gt, isNull, max, sql } from "drizzle-orm";

import { db, isUniqueViolation } from "./db/index.ts";
import { messages, toolConfirmations } from "./db/schema.ts";
import { canonicalJson, confirmedCodes, newConfirmationCode, normalizeConfirmationCode } from "./github-api.ts";

/** How long the user has to confirm. */
export const CONFIRMATION_TTL_MS = 60 * 60_000;

/** sha256 of the exact request a confirmation is for. Order of keys doesn't matter. */
export function confirmationFingerprint(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

export type ConfirmationRequest = {
  sessionId: string;
  userId: string;
  runId: string;
  tool: string;
  /** `requestFingerprint` of the call. */
  fingerprint: string;
  /** What the user is asked about: "DELETE /repos/acme/web/git/refs/heads/old". */
  action: string;
  reason: string;
};

/**
 * Ask for the user's confirmation of a call. Asking again for the same
 * request in the same session, while the first code is still open, returns
 * that code: the user may already have been shown it.
 */
export async function requestConfirmation(
  request: ConfirmationRequest
): Promise<{ code: string; expiresAt: Date }> {
  const [open] = await db()
    .select({ code: toolConfirmations.code, expiresAt: toolConfirmations.expiresAt })
    .from(toolConfirmations)
    .where(
      and(
        eq(toolConfirmations.sessionId, request.sessionId),
        eq(toolConfirmations.userId, request.userId),
        eq(toolConfirmations.tool, request.tool),
        eq(toolConfirmations.fingerprint, request.fingerprint),
        isNull(toolConfirmations.usedAt),
        gt(toolConfirmations.expiresAt, sql`now()`)
      )
    )
    .orderBy(desc(toolConfirmations.createdAt))
    .limit(1);
  if (open) return open;

  const [last] = await db()
    .select({ position: max(messages.position) })
    .from(messages)
    .where(eq(messages.sessionId, request.sessionId));
  const expiresAt = new Date(Date.now() + CONFIRMATION_TTL_MS);
  // A code repeats within a session about once in a billion; try again then.
  for (let attempt = 0; ; attempt++) {
    const code = newConfirmationCode();
    try {
      await db()
        .insert(toolConfirmations)
        .values({ ...request, code, afterPosition: last?.position ?? 0, expiresAt });
      return { code, expiresAt };
    } catch (err) {
      if (!isUniqueViolation(err) || attempt >= 3) throw err;
    }
  }
}

export type ConfirmationSpend = {
  sessionId: string;
  userId: string;
  /** The run making the confirmed call. */
  runId: string;
  tool: string;
  fingerprint: string;
  /** As the model passed it. */
  code: string;
};

/**
 * Use a confirmed code for the call it was asked for. Null when the call may
 * go (the code is now spent); otherwise why not, for the model.
 */
export async function spendConfirmation(spend: ConfirmationSpend): Promise<string | null> {
  const code = normalizeConfirmationCode(spend.code);
  const ask = "Call it without `confirmation` to ask the user.";
  const [row] = await db()
    .select()
    .from(toolConfirmations)
    .where(
      and(
        eq(toolConfirmations.sessionId, spend.sessionId),
        eq(toolConfirmations.userId, spend.userId),
        eq(toolConfirmations.tool, spend.tool),
        eq(toolConfirmations.code, code)
      )
    );
  if (!row) return `No confirmation ${code} was asked for in this session. ${ask}`;
  if (row.usedAt) {
    return `Confirmation ${code} was already used. Doing it again needs the user's confirmation again. ${ask}`;
  }
  if (row.expiresAt.getTime() <= Date.now()) return `Confirmation ${code} has expired. ${ask}`;
  if (row.fingerprint !== spend.fingerprint) {
    return `Confirmation ${code} is for another request: ${row.action}. The user confirms one exact request; make that one, or call without \`confirmation\` to ask about this one.`;
  }

  // The user's latest message, which must come after the question and say
  // nothing but the confirmation. Only the session's user writes user
  // messages in a director session.
  const [latest] = await db()
    .select({ position: messages.position, versions: messages.versions, kind: messages.kind })
    .from(messages)
    .where(and(eq(messages.sessionId, spend.sessionId), eq(messages.role, "user")))
    .orderBy(desc(messages.position))
    .limit(1);
  if (!latest || latest.position <= row.afterPosition) {
    return `The user hasn't answered yet. Tell them what ${row.action} does, ask them to reply "confirm ${code}", and end your turn.`;
  }
  const codes = latest.kind ? null : confirmedCodes(latest.versions[0] ?? "");
  if (!codes?.includes(code)) {
    return `The user's latest message doesn't confirm ${code}, so the call wasn't made. Only a reply of "confirm ${code}" does; if they still want it, ask them again.`;
  }

  const [spent] = await db()
    .update(toolConfirmations)
    .set({ usedAt: new Date(), usedByRunId: spend.runId })
    .where(
      and(
        eq(toolConfirmations.id, row.id),
        isNull(toolConfirmations.usedAt),
        gt(toolConfirmations.expiresAt, sql`now()`)
      )
    )
    .returning({ id: toolConfirmations.id });
  if (!spent) return `Confirmation ${code} was already used. ${ask}`;
  return null;
}
