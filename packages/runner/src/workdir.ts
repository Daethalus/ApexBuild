// What the working directory held when the run started. A session's files stay
// between its runs where the worker can keep them, and are a cache there: they
// may be gone at any time (docs/runtimes.md §5). The agent is told which it is.
import { readdir } from "node:fs/promises";

import type { ChatMessage } from "@apex/protocol/sessions";

/** Whether an earlier run left something. Ask before anything is restored into it. */
export async function hasEarlierFiles(workdir: string): Promise<boolean> {
  return (await readdir(workdir).catch(() => [])).length > 0;
}

/** For the agent's environment. Empty in a session's first run, which has nothing to miss. */
export function workdirNote(kept: boolean, history: readonly ChatMessage[], outdated = false): string {
  if (kept && outdated) {
    return "Your working directory has files from an older run of this session. Later runs worked in another place, so these files miss what was done since, and what they say may be out of date. Clones were brought up to date with what was pushed. Of what the later runs made, only pushed branches and files that were attached or sent are left.";
  }
  if (kept) {
    return "Your working directory still has the files from this session's earlier runs, such as clones, installed dependencies and build output. Programs those runs started have ended, and what they changed outside the working directory may be gone.";
  }
  if (!history.some((message) => message.role === "assistant")) return "";
  return "Your working directory was set up anew for this run. Of what earlier runs of this session made, only pushed branches and files that were attached or sent are left.";
}
