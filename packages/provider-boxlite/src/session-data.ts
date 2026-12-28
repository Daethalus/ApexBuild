// The sessions' files between their runs. The helper keeps them and does the
// work (../host/session-files.ts); nothing of them reaches this process.
import { MAX_SESSION_DATA_ITEMS, type SessionDataAction, type SessionDataItem } from "@apex/protocol/dispatch";
import type { SessionDataStore } from "@apex/provider";

import type { Helper } from "./helper.ts";

export function sessionData(helper: Helper, signal: AbortSignal, log: (...args: unknown[]) => void): SessionDataStore {
  let last: SessionDataItem[] = [];
  return {
    async list() {
      try {
        last = (await helper.requestIfUp({ type: "session.list" })).slice(0, MAX_SESSION_DATA_ITEMS);
      } catch {
        // The helper is starting again. Its volume still has what it had.
      }
      return last;
    },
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
