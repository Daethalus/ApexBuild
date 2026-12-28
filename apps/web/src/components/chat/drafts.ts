// What is written in the composers and not sent. The pages that show it are
// kept alive only while they are among the last ones (`@/router/keep-alive`),
// so it lives beside them: in memory, for as long as someone is signed in.
import type { FileUIPart } from "ai";
import { type SetStateAction, useCallback, useSyncExternalStore } from "react";


export type ComposerFile = FileUIPart & { id: string };

export type Draft = { text: string; files: ComposerFile[] };

const EMPTY: Draft = { text: "", files: [] };

export function createDrafts() {
  /** By session id; `null` is the new session's. */
  const drafts = new Map<string | null, Draft>();
  const listeners = new Set<() => void>();
  const change = (id: string | null, next: Partial<Draft>) => {
    const draft = { ...(drafts.get(id) ?? EMPTY), ...next };
    if (draft.text || draft.files.length) drafts.set(id, draft);
    else drafts.delete(id);
    for (const listener of listeners) listener();
  };
  return {
    get: (id: string | null) => drafts.get(id) ?? EMPTY,
    change,
    /** The sessions are gone. */
    forget(ids: string[]) {
      for (const id of ids) {
        for (const file of drafts.get(id)?.files ?? []) URL.revokeObjectURL(file.url);
        change(id, EMPTY);
      }
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
}

export type Drafts = ReturnType<typeof createDrafts>;

/** The unsent message of a session, or of the new one (`null`), and what changes it. */
export function useDraft(drafts: Drafts, id: string | null) {
  const draft = useSyncExternalStore(drafts.subscribe, () => drafts.get(id));
  const setText = useCallback((text: string) => drafts.change(id, { text }), [drafts, id]);
  const setFiles = useCallback(
    (next: SetStateAction<ComposerFile[]>) =>
      drafts.change(id, { files: typeof next === "function" ? next(drafts.get(id).files) : next }),
    [drafts, id]
  );
  return { ...draft, setText, setFiles };
}
