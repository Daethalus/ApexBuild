// Which workspace a form with a workspace select is for (docs/architecture.md
// §11.2): a new session, a new task.
import { useCallback, useState, useSyncExternalStore } from "react";

import type { WorkspaceMembership } from "@/lib/workspaces/types";

/** The select's option that is no workspace. The slug is reserved. */
export const DIRECTOR = "director";

const STORAGE_KEY = "apex.workspace";

function remembered(): string | null {
  try {
    return localStorage.getItem(STORAGE_KEY);
  } catch {
    return null;
  }
}

function remember(choice: string) {
  try {
    localStorage.setItem(STORAGE_KEY, choice);
  } catch {
    // This page still has it.
  }
}

/** The last `selectWorkspace`; `turn` tells two of the same workspace apart. */
let selection: { choice: string | null; turn: number } = { choice: null, turn: 0 };
const listeners = new Set<() => void>();

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

/** Pick a workspace from outside the form, on the pages kept alive too: one just created. */
export function selectWorkspace(slug: string) {
  remember(slug);
  selection = { choice: slug, turn: selection.turn + 1 };
  for (const listener of listeners) listener();
}

/**
 * The choice of a form's workspace select: a slug, `DIRECTOR`, or `null` while
 * nothing is chosen. It starts with the last choice in this browser, else the
 * first workspace, else the director where the form offers it.
 *
 * Once shown, a choice only changes when the user changes it: another tab
 * doesn't, and a workspace they lose becomes `null` rather than the next one,
 * or what they wrote would go to a workspace they never picked.
 */
export function useWorkspaceChoice({
  workspaces,
  director = false,
  preferred = null,
}: {
  /** `null` while they load. */
  workspaces: WorkspaceMembership[] | null;
  /** Whether the form can be for the director. */
  director?: boolean;
  /** The workspace the form was opened from: it starts with it, not the last choice. */
  preferred?: string | null;
}): [string | null, (choice: string) => void] {
  const selected = useSyncExternalStore(subscribe, () => selection);
  const [turn, setTurn] = useState(selected.turn);
  const [choice, setChoice] = useState(preferred);

  const exists = (value: string | null) =>
    value === DIRECTOR ? director : !!workspaces?.some((workspace) => workspace.slug === value);

  let current = choice;
  if (selected.turn !== turn) {
    setTurn(selected.turn);
    current = selected.choice;
  } else if (choice === null) {
    const last = remembered();
    if (last && exists(last)) current = last;
    else if (workspaces) current = workspaces[0]?.slug ?? (director ? DIRECTOR : null);
  }
  if (current !== choice) setChoice(current);

  const choose = useCallback((next: string) => {
    remember(next);
    setChoice(next);
  }, []);
  return [exists(current) ? current : null, choose];
}
