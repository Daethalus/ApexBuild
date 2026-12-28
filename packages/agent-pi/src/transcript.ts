// The run's transcript (`AgentContext.transcript`) for Pi: Pi's own session
// file, which its `SessionManager` appends each entry to as the session goes,
// so the worker can save it at any time. A resumed run starts the file from
// the saved one, with the paths moved to the new working directory, and Pi
// continues it.
import { writeFile } from "node:fs/promises";
import path from "node:path";

import { SessionManager } from "@earendil-works/pi-coding-agent";

import type { AgentContext, AgentRequest } from "@apex/agent";
import { readJsonLines, rebasePaths } from "@apex/agent/transcript";

/** Pi's session header, the first line of its session file. */
type Header = { type?: unknown; cwd?: unknown };

/** The lines of a saved Pi session, moved to `cwd`. Throws when it isn't one. */
async function savedSession(file: string, cwd: string): Promise<string[]> {
  const lines = await readJsonLines(file);
  const header = lines.length ? (JSON.parse(lines[0]) as Header) : undefined;
  if (header?.type !== "session" || typeof header.cwd !== "string") {
    throw new Error("it isn't a Pi session");
  }
  const from = header.cwd;
  return lines.map((line) => rebasePaths(line, from, cwd));
}

/**
 * The run's session: the saved one in `request.resume` when there is one and
 * it holds a conversation, else a new one. Kept in the transcript file when
 * the worker saves one, in memory otherwise.
 */
export async function openSession(
  request: AgentRequest,
  context: Pick<AgentContext, "workdir" | "transcript" | "log">
): Promise<{ sessionManager: SessionManager; resumed: boolean }> {
  const cwd = context.workdir;
  const file = context.transcript;
  if (request.resume) {
    try {
      const lines = await savedSession(request.resume.transcript, cwd);
      let sessionManager: SessionManager;
      if (file) {
        await writeFile(file, lines.map((line) => `${line}\n`).join(""));
        sessionManager = SessionManager.open(file, path.dirname(file), cwd);
      } else {
        sessionManager = SessionManager.inMemory(cwd, undefined, lines.map((line) => JSON.parse(line)));
      }
      if (!sessionManager.buildSessionContext().messages.length) throw new Error("it has no messages");
      return { sessionManager, resumed: true };
    } catch (err) {
      context.log("[pi]", `Can't continue the saved session (${errorMessage(err)}); starting a new one.`);
    }
  }
  if (file) {
    try {
      // A new session at this path; Pi writes it once the prompt is in.
      return { sessionManager: SessionManager.open(file, path.dirname(file), cwd), resumed: false };
    } catch (err) {
      context.log("[pi]", `Can't write the transcript: ${errorMessage(err)}`);
    }
  }
  return { sessionManager: SessionManager.inMemory(cwd), resumed: false };
}

function errorMessage(err: unknown) {
  return err instanceof Error ? err.message : String(err);
}
