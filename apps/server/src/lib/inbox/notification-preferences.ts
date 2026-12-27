import { INBOX_KINDS, type InboxKind } from "./types.ts";

/** The muted kinds encoded in a stored value; anything unreadable means none. */
export function mutedKinds(raw: string | null): InboxKind[] {
  if (!raw) return [];
  try {
    const value: unknown = JSON.parse(raw);
    return Array.isArray(value) ? INBOX_KINDS.filter((kind) => value.includes(kind)) : [];
  } catch {
    return [];
  }
}

/** The stored value with one kind muted/unmuted, normalized to canonical order. */
export function updateKind(raw: string | null, kind: InboxKind, enabled: boolean): string {
  const muted = new Set(mutedKinds(raw));
  if (enabled) muted.delete(kind);
  else muted.add(kind);
  return JSON.stringify(INBOX_KINDS.filter((entry) => muted.has(entry)));
}
