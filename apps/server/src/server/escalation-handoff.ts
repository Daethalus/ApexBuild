// Handing an escalation to the user's director:
// open a director session, give it the escalation brief as its first turn, and
// record the handoff on the escalation.
//
// The director-store import is dynamic: the watchdog and the escalations API
// can load this module without pulling the whole run/registry graph in at
// module load, and a director session is only created when there is one to
// hand off.
import { attachDirectorSession } from "./escalations-store.ts";

export type DirectorHandoff = {
  sessionId: string;
  runId: string;
};

/**
 * Create a director session for `userId`, queue its first run with `brief` and
 * attach it to the escalation. Returns null when the escalation already has a
 * session that still exists.
 *
 * Throws a `DirectorError` when the user's director has no runnable chain;
 * callers decide whether that is a 409 or a logged skip.
 */
export async function handOffEscalation(
  userId: string,
  opts: {
    escalationId: string;
    brief: string;
    /** The session already attached, when the caller has the row. */
    directorSessionId?: string | null;
  }
): Promise<DirectorHandoff | null> {
  if (opts.directorSessionId) {
    const { getDirectorSession } = await import("./director-store.ts");
    if (await getDirectorSession(opts.directorSessionId, userId)) return null;
  }

  const { createDirectorSession, deleteDirectorSession, startDirectorRun } = await import(
    "./director-store.ts"
  );
  const session = await createDirectorSession(userId);
  try {
    const run = await startDirectorRun(
      session.id,
      { message: opts.brief },
      userId
    );
    await attachDirectorSession(userId, opts.escalationId, session.id);
    return { sessionId: session.id, runId: run.id };
  } catch (err) {
    // Don't leave an empty director chat behind when the run couldn't start.
    await deleteDirectorSession(session.id, userId).catch(() => {});
    throw err;
  }
}
