// Contract between the account landing page, the director settings API and the
// director sessions. A director is an account-level agent: it acts as the
// signed-in user across every workspace that user can open. It never runs in
// a sandbox and has no filesystem, shell or git tools.
//
// Wire types only: safe to import from the browser, the backend and the
// runner (the runner only sees the assignment, not these types).
import type { AgentIssue, RuntimeChoice } from "./agents.ts";
import type { SessionAutonomy } from "./sessions.ts";
import type { WorkspaceRole } from "./workspaces.ts";

/** The signed-in user's director, as Settings → Director edits it. */
export type DirectorAgent = {
  id: string;
  name: string;
  /** System prompt. */
  instructions: string;
  /** Runtime/model chain, primary first. */
  runtimes: RuntimeChoice[];
  /** Configuration problems with the chain, as the agent editor shows them. */
  issues: AgentIssue[];
  /** ISO 8601 */
  createdAt: string;
  /** ISO 8601 */
  updatedAt: string;
};

/** `GET /api/director` and `PATCH /api/director`. */
export type DirectorResponse = { director: DirectorAgent };

/** `PATCH /api/director`: only the fields to change. */
export type UpdateDirectorRequest = {
  name?: string;
  instructions?: string;
  runtimes?: RuntimeChoice[];
};

/** A director session as the landing page lists it. */
export type DirectorSessionSummary = {
  archivedAt: string | null;
  pinnedAt: string | null;
  id: string;
  title: string;
  /** ISO 8601 */
  createdAt: string;
  /** ISO 8601 */
  updatedAt: string;
  /** The run currently queued or running, if any. */
  status: "idle" | "queued" | "running" | "failed";
  /** Why a queued run waits, when it does. */
  waiting: string | null;
  /** The last run ended in failure. */
  error: string | null;
  /** How much this session may do without asking first. */
  autonomy: SessionAutonomy;
};

/** `GET /api/director/sessions`. */
export type DirectorSessionsResponse = {
  sessions: DirectorSessionSummary[];
  /** The user's director, created on first read. */
  director: DirectorAgent;
  /** Open escalations across the user's workspaces. */
  openEscalations: number;
};

/** One workspace as the overview lists it. */
export type OverviewWorkspace = {
  id: string;
  name: string;
  slug: string;
  /** The caller’s role in this workspace. */
  role: WorkspaceRole;
  /** Chat sessions that aren't archived, all members'. */
  sessions: number;
  /** Runs queued or running in the workspace. */
  activeRuns: number;
  /** Runs that failed in the last 24 hours. */
  failedRuns24h: number;
  /** Tasks that aren't archived, by status. */
  tasks: Record<string, number>;
  /** Unread inbox items of the caller in this workspace. */
  unreadInbox: number;
};

/** What the landing page's dashboard shows. Every number is scoped to the
 *  caller's workspaces; nothing here names another account's private data. */
export type PlatformOverview = {
  totals: {
    workspaces: number;
    activeRuns: number;
    queuedRuns: number;
    failedRuns24h: number;
    unreadInbox: number;
    tasksInReview: number;
    /** Runs of the caller's workspaces that a shared worker is running now. */
    onlineWorkers: number;
  };
  workspaces: OverviewWorkspace[];
  /** The caller's most recently changed sessions across workspaces. */
  recentSessions: {
    id: string;
    title: string;
    workspace: { id: string; name: string; slug: string };
    updatedAt: string;
    status: "idle" | "queued" | "running" | "failed";
  }[];
  /** Open escalations, newest first. */
  escalations: Escalation[];
};

/** `GET /api/overview`. */
export type OverviewResponse = { overview: PlatformOverview };

export type EscalationSeverity = "warning" | "critical";
export type EscalationStatus = "open" | "in_progress" | "resolved" | "dismissed";
/** What produced an escalation. */
export type EscalationSource = "run_issue" | "failed_run" | "watchdog";

/** A watchdog escalation: something in a workspace needs a person's decision. */
export type Escalation = {
  id: string;
  workspace: { id: string; name: string; slug: string };
  source: EscalationSource;
  severity: EscalationSeverity;
  title: string;
  body: string;
  status: EscalationStatus;
  /** The director session that took it, when one did. */
  directorSessionId: string | null;
  /** The session that had the problem, for `read_session`. */
  sessionId: string | null;
  /** ISO 8601 */
  createdAt: string;
  /** ISO 8601 */
  updatedAt: string;
};

/** `GET /api/escalations`. */
export type EscalationsResponse = { escalations: Escalation[] };

// ---------------------------------------------------------------------------
// Confirming a destructive call

/**
 * The letters of a confirmation code: no 0/O or 1/I, since the user may type
 * it.
 */
export const CONFIRMATION_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export const CONFIRMATION_CODE_LENGTH = 6;

/** The reply that confirms a code, as the director chat's Confirm button sends it. */
export const confirmationReply = (code: string) => `confirm ${code}`;

/** A code as the model or the user wrote it: upper case, without spaces or dashes. */
export function normalizeConfirmationCode(value: string): string {
  return value.replace(/[\s-]+/g, "").toUpperCase();
}

/**
 * The codes a user's message confirms, or null when it isn't a confirmation.
 * The message must say nothing else: "confirm K7Q2XM", any case, one per
 * line for several. "Don't confirm K7Q2XM" confirms nothing.
 */
export function confirmedCodes(message: string): string[] | null {
  if (message.length > 1_000) return null;
  const words = message.trim().split(/[\s.,;:!]+/).filter(Boolean);
  if (!words.length || words.length % 2 !== 0) return null;
  const codes: string[] = [];
  for (let i = 0; i < words.length; i += 2) {
    if (words[i].toLowerCase() !== "confirm") return null;
    const code = words[i + 1].toUpperCase();
    if (
      code.length !== CONFIRMATION_CODE_LENGTH ||
      ![...code].every((c) => CONFIRMATION_CODE_ALPHABET.includes(c))
    ) {
      return null;
    }
    codes.push(code);
  }
  return codes;
}
