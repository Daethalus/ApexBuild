// Wake-up signals inside the server process.
//
// A writer sends a signal in its transaction (`signal`), and it is delivered
// only if the transaction commits, after the data is visible to `db()` and in
// commit order. A signal carries no data: whoever receives it reads the
// current state from the database.
import { afterCommit, type Db, type Tx } from "./db/index.ts";

export type SignalTopic = `session:${string}` | `run:${string}` | `access:${string}` | "dispatch";

export type Signal =
  /** New events in the session's log. */
  | { topic: `session:${string}`; type: "events" }
  | { topic: `session:${string}`; type: "deleted" }
  /** Ask the run's worker to stop. */
  | { topic: `run:${string}`; type: "cancel" }
  /** The user sent the run's agent a message to read while it works. */
  | { topic: `run:${string}`; type: "message" }
  /** The run ended; no more commands will come. */
  | { topic: `run:${string}`; type: "closed" }
  /** The user lost a workspace: what they have open there should check again. */
  | { topic: `access:${string}`; type: "access" }
  /** A run was queued or requeued; workers' claim long-polls should try again. */
  | { topic: "dispatch"; type: "queued" }
  /** What a worker can take changed (its settings, its status, its images, whose work), or who owns a workspace: waiting claims should look again. */
  | { topic: "dispatch"; type: "workers" };

export type Watcher = {
  onSignal: (type: Signal["type"]) => void;
};

const watchers = new Map<string, Set<Watcher>>();

/** Send a signal when `tx` commits. Identical signals in one transaction are sent once. */
export async function signal(tx: Tx | Db, s: Signal): Promise<void> {
  afterCommit(tx, () => deliver(s), `${s.topic} ${s.type}`);
}

/**
 * Call `watcher` for every signal on `topic` until the returned function is
 * called. State read after this resolves can't miss a change: either the read
 * sees it or a signal follows.
 */
export async function watch(topic: SignalTopic, watcher: Watcher): Promise<() => void> {
  let set = watchers.get(topic);
  if (!set) watchers.set(topic, (set = new Set<Watcher>()));
  set.add(watcher);
  return () => {
    set.delete(watcher);
    if (!set.size && watchers.get(topic) === set) watchers.delete(topic);
  };
}

function deliver(s: Signal) {
  for (const watcher of [...(watchers.get(s.topic) ?? [])]) {
    // One broken watcher must not affect the others.
    try {
      watcher.onSignal(s.type);
    } catch (err) {
      console.error("[signals] Watcher failed:", err);
    }
  }
}

/** Whether anybody watches `topic`. For the tests: a closed stream must not leave a watcher. */
export const isWatched = (topic: SignalTopic): boolean => watchers.has(topic);
