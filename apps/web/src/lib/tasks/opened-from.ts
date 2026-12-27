// The list a task's page or the new-task form was opened from, and so where
// "back" leads: a workspace's board, or the user's own tasks. The URL doesn't
// say (docs/architecture.md §11.1), so it goes with the history entry.
import { usePageLocation } from "@/lib/navigation";
import { tasksHref, workspaceHome } from "@/lib/workspaces/links";

export type OpenedFrom = {
  /** The board's workspace (its slug); `null` for the user's own tasks. */
  board: string | null;
};

/** `undefined` when the page was opened some other way: its address, a link in a message, a new tab. */
export function useOpenedFrom(): OpenedFrom | undefined {
  const state = usePageLocation().state as OpenedFrom | null;
  return state && "board" in state ? state : undefined;
}

/** Where the list is. */
export const openedFromHref = ({ board }: OpenedFrom) =>
  board === null ? tasksHref : workspaceHome(board);
