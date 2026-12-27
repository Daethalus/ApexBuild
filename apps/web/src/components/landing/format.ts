// Small formatting helpers shared by the landing page's sections.
import type { WorkspaceRole } from "@/lib/workspaces/types";

/** "AC" from "Acme Corp"; the account avatar's letters. */
export function initials(name: string, fallback = "?"): string {
  const source = name.trim() || fallback;
  const parts = source.split(/[\s._-]+/).filter(Boolean);
  return (parts.length > 1 ? parts[0][0] + parts[1][0] : source.slice(0, 2)).toUpperCase();
}

export const roleLabel = (role: WorkspaceRole) => (role === "admin" ? "Admin" : "Member");

/** "2m", "3h", "2d", then a date — the same scale the inbox uses. */
export function relativeTime(iso: string): string {
  const then = new Date(iso).getTime();
  if (!Number.isFinite(then)) return "";
  const seconds = Math.max(0, Math.round((Date.now() - then) / 1000));
  if (seconds < 60) return "now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.round(hours / 24);
  if (days < 7) return `${days}d`;
  return new Date(then).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

/** Every non-archived task in a workspace, whatever its status. */
export function totalTasks(tasks: Record<string, number>): number {
  return Object.values(tasks).reduce((sum, count) => sum + count, 0);
}

export function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}
