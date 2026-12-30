// Which workers wait for work right now, for the priority among them
// (docs/architecture.md §5.6): one with a higher number goes first, so a claim
// leaves alone what such a worker would take. Only an open claim says that a
// worker would take work now: a heartbeat is seconds old, and says nothing
// about one that has paused.
//
// Kept in memory: a claim is a request to this process, the only one there is.
/**
 * How long a worker still counts as waiting after its claim was answered while
 * it had room: until it claims again, a moment later.
 */
const BETWEEN_CLAIMS_MS = Number(process.env.APEX_BETWEEN_CLAIMS_MS) || 5_000;

type OpenClaim = { wake: () => void; lapses?: NodeJS.Timeout };

const open = new Map<string, OpenClaim>();

/**
 * The worker waits for work. Replaces its claim before. `wake` is called when
 * another one stops waiting, which may have held work back from this one.
 */
export function openClaim(workerId: string, wake: () => void): { answered: (room: boolean) => void } {
  const claim: OpenClaim = { wake };
  clearTimeout(open.get(workerId)?.lapses);
  open.set(workerId, claim);
  const close = () => {
    // The worker may have claimed again since.
    if (open.get(workerId) !== claim) return;
    open.delete(workerId);
    for (const other of open.values()) other.wake();
  };
  return {
    /** `room`: it takes more, and will be back. Without, it is full or gave up. */
    answered(room) {
      claim.wake = () => {};
      if (!room) return close();
      claim.lapses = setTimeout(close, BETWEEN_CLAIMS_MS);
      claim.lapses.unref();
    },
  };
}

/** The other workers that wait for work. */
export const waitingBeside = (workerId: string): string[] => [...open.keys()].filter((id) => id !== workerId);
