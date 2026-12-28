// The sessions' files between their runs. The helper keeps them and does the
// work (../host/session-files.ts); nothing of them reaches this process.
import type { SessionDataAction, SessionDataItem } from "@apex/protocol/dispatch";
import type { SessionDataStore } from "@apex/provider";

import type { Helper } from "./helper.ts";

export function sessionData(helper: Helper, signal: AbortSignal, log: (...args: unknown[]) => void): SessionDataStore {
  let last: SessionDataItem[] = [];
  let free: number | undefined;
  return {
    async list() {
      try {
        const { sessions, freeBytes } = await helper.requestIfUp({ type: "session.list" });
        last = sessions;
        free = freeBytes;
      } catch {
        // The helper is starting again. Its volume still has what it had.
      }
      return last;
    },
    freeBytes: () => free,
    async apply(actions: readonly SessionDataAction[]) {
      if (!actions.length) return;
      try {
        await helper.requestIfUp({ type: "session.apply", actions: [...actions] }, { signal });
      } catch (error) {
        // The server asks again with the next report.
        if (!signal.aborted) log(`Couldn't tidy up session files: ${error instanceof Error ? error.message : error}`);
      }
    },
  };
}
