import type { ChatStatus, FileUIPart } from "ai";
import {
  ArchiveIcon,
  CheckIcon,
  ClipboardListIcon,
  HourglassIcon,
  PanelRightIcon,
  PaperclipIcon,
  PinIcon,
  PinOffIcon,
  ServerIcon,
  Share2Icon,
  SparklesIcon,
  SquareIcon,
  TriangleAlertIcon,
  Undo2Icon,
  WorkflowIcon,
} from "lucide-react";
import Link from "@/lib/link";
import { useRouter } from "@/lib/navigation";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

import {
  Conversation,
  ConversationContent,
  ConversationEmptyState,
  ConversationScrollButton,
} from "@/components/ai-elements/conversation";
import { Message, MessageContent } from "@/components/ai-elements/message";
import {
  ModelSelector,
  ModelSelectorContent,
  ModelSelectorEmpty,
  ModelSelectorGroup,
  ModelSelectorInput,
  ModelSelectorItem,
  ModelSelectorList,
  ModelSelectorName,
  ModelSelectorSeparator,
  ModelSelectorTrigger,
} from "@/components/ai-elements/model-selector";
import {
  PromptInput,
  PromptInputBody,
  PromptInputButton,
  PromptInputFooter,
  PromptInputHeader,
  type PromptInputMessage,
  PromptInputSubmit,
  PromptInputTextarea,
  PromptInputTools,
  usePromptInputAttachments,
} from "@/components/ai-elements/prompt-input";
import { Shimmer } from "@/components/ai-elements/shimmer";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { agentsApi } from "@/lib/agents/client";
import { ApiError, sessionsApi } from "@/lib/sessions/client";
import { applySessionEvent, type SessionState } from "@/lib/sessions/reducer";
import { workspaceHref } from "@/lib/workspaces/links";
import { useWorkspaceSlug } from "@/lib/workspaces/use-workspace";
import type { AgentDefinition } from "@apex/protocol/agents";
import { type FileAttachment, type FileLimits, formatBytes } from "@apex/protocol/files";
import type { SessionRepository } from "@apex/protocol/git";
import {
  type ChatRequest,
  isManagerSessionKind,
  isTerminalRunStatus,
  type SessionEventEnvelope,
  type SessionKind,
  type StartRunResponse,
} from "@apex/protocol/sessions";

import { AgentModelLogo } from "../agents/model-icon";
import { PageHeader } from "../page-header";
import { type PendingPrompt, useSessions } from "../sessions/sessions-provider";
import { AgentPanel } from "./agent-panel";
import { ComposerAttachments } from "./attachments";
import { ConversationMessages } from "./conversation-messages";
import { QueuedMessages } from "./queued-messages";

const newMessageId = () => `msg-${crypto.randomUUID()}`;

const EMPTY_SESSION: SessionState = {
  title: "New session",
  updatedAt: new Date(0).toISOString(),
  messages: [],
  agent: null,
  activeRun: null,
  agentId: null,
  subagents: [],
  queued: [],
};

/** An agent whose configuration leaves it unable to run. */
const cannotRun = (agent: AgentDefinition) => agent.issues.some((i) => i.level === "error");

/** First runtime of the agent's chain, e.g. "Claude Opus 5.5" (model id if unknown). */
const primaryModel = (agent: AgentDefinition, names: Map<string, string>) => {
  const first = agent.runtimes[0];
  return first ? (names.get(`${first.runtime}/${first.model}`) ?? first.model) : "";
};

/** Delay before reloading after the event stream failed for good. */
const STREAM_FAILURE_RETRY_MS = 2_000;

/** Replace a repository in a session's list, or append it (its event may come first). */
function withRepository(
  repositories: SessionRepository[],
  repository: SessionRepository
): SessionRepository[] {
  return repositories.some((r) => r.id === repository.id)
    ? repositories.map((r) => (r.id === repository.id ? repository : r))
    : [...repositories, repository];
}

/**
 * Upload the composer's files one at a time, in order. `fetch` reads both the
 * `data:` URLs `PromptInput` hands over and `blob:` ones.
 */
async function uploadFiles(
  workspace: string,
  sessionId: string,
  parts: FileUIPart[]
): Promise<FileAttachment[]> {
  const uploaded: FileAttachment[] = [];
  for (const part of parts) {
    const blob = await (await fetch(part.url)).blob();
    const type = part.mediaType || blob.type || "application/octet-stream";
    uploaded.push(
      await sessionsApi.uploadFile(
        workspace,
        sessionId,
        blob.type === type ? blob : new Blob([blob], { type }),
        part.filename ?? "file"
      )
    );
  }
  return uploaded;
}

/** A friendly explanation of a file the composer refused. */
function fileErrorMessage(
  err: { code: "max_files" | "max_file_size" | "accept" },
  limits: FileLimits | undefined
) {
  switch (err.code) {
    case "max_file_size":
      return limits
        ? `Files must be ${formatBytes(limits.maxBytes)} or smaller.`
        : "That file is too large.";
    case "max_files":
      return `You can attach at most ${limits?.maxPerMessage ?? 10} files to a message.`;
    case "accept":
      return "That file type can't be attached.";
  }
}

/** Reports the composer's attachment count: the submit button needs it. */
function AttachmentCount({ onChange }: { onChange: (count: number) => void }) {
  const { files } = usePromptInputAttachments();
  const count = files.length;
  useEffect(() => onChange(count), [count, onChange]);
  return null;
}

/** The composer's paperclip: opens the enclosing `PromptInput`'s file dialog. */
function AttachFilesButton() {
  const { openFileDialog } = usePromptInputAttachments();
  return (
    <PromptInputButton aria-label="Attach files" onClick={openFileDialog} tooltip="Attach files">
      <PaperclipIcon className="size-4" />
    </PromptInputButton>
  );
}

type LoadState = "loading" | "ready" | "not-found" | "error";

export function ChatScreen({ chatId }: { chatId: string | null }) {
  const workspace = useWorkspaceSlug();
  const router = useRouter();
  const {
    sessions,
    options,
    optionsError,
    refresh,
    refreshOptions,
    createSession,
    pinSession,
    queuePrompt,
    takePrompt,
    peekPrompt,
  } = useSessions();
  const managers = options?.managers ?? [];

  // Server-backed session state: loaded as a snapshot, then kept current by
  // applying the session's event stream with the same reducer the server uses.
  // A first prompt handed over from "New session" is shown (with its pending
  // reply) straight away, so the composer doesn't flash back to idle and the
  // message doesn't disappear while the session loads.
  const [handoff] = useState(() => (chatId ? peekPrompt(chatId) : undefined));
  const [session, setSession] = useState<SessionState | null>(() => {
    if (!chatId) return EMPTY_SESSION;
    if (!handoff) return null;
    return {
      ...EMPTY_SESSION,
      title: "",
      messages: [
        {
          id: handoff.messageId ?? newMessageId(),
          role: "user",
          versions: [handoff.text],
          attachments: handoff.attachments,
        },
      ],
    };
  });
  const [loadState, setLoadState] = useState<LoadState>(chatId ? "loading" : "ready");
  /** Kind and parent of the loaded session; subagent and workflow transcripts are read-only. */
  const [detailMeta, setDetailMeta] = useState<{
    kind: SessionKind;
    parent?: { sessionId: string; title: string; subagentId: string };
    /** For a task session: the task it works on (docs/task-sessions.md). */
    task?: { id: string; number: number; title: string };
    repositories: SessionRepository[];
    /** When the session was archived, if it is (opened from settings, say). */
    archivedAt?: string | null;
    /** When the session was pinned, or `null`; the header's button toggles it. */
    pinnedAt?: string | null;
  }>({ kind: "chat", repositories: [] });
  /** Bumped to reload the snapshot and resubscribe (after a `reset`). */
  const [reloadKey, setReloadKey] = useState(0);
  const [connected, setConnected] = useState(true);
  /** A start-run request is in flight. */
  const [submitting, setSubmitting] = useState(!!handoff);
  const [chatError, setChatError] = useState<string | null>(null);
  /** A restore request from the archived banner is in flight. */
  const [restoring, setRestoring] = useState(false);
  /** A pin or unpin request from the session header is in flight. */
  const [pinning, setPinning] = useState(false);
  /** The queued message whose withdrawal is in flight. */
  const [withdrawing, setWithdrawing] = useState<string | null>(null);
  const [input, setInput] = useState("");
  /** Files the composer holds; the submit button is enabled when there are any. */
  const [attachedCount, setAttachedCount] = useState(0);
  /** The manager the user picked, else the session's last one (from the snapshot). */
  const [selectedAgentId, setAgentId] = useState<string | null>(handoff?.agentId ?? null);
  const [agentPickerOpen, setAgentPickerOpen] = useState(false);
  /** Model names by `runtime/model`, for showing what each manager runs on. */
  const [modelNames, setModelNames] = useState(new Map<string, string>());
  // Right panel: overlay below `lg`, docked (and collapsible) on `lg+`.
  const [panelOpen, setPanelOpen] = useState(false);
  const [panelCollapsed, setPanelCollapsed] = useState(false);
  const [stoppingAll, setStoppingAll] = useState(false);
  /** The repository whose pull-request request is in flight. */
  const [pullBusy, setPullBusy] = useState<string | null>(null);
  /** What to say under each repository card, by repository id. */
  const [pullNotes, setPullNotes] = useState<
    Record<string, { error?: string; info?: string }>
  >({});

  const togglePanel = () => {
    if (window.matchMedia("(min-width: 1024px)").matches) {
      setPanelCollapsed((v) => !v);
    } else {
      setPanelOpen((v) => !v);
    }
  };

  // The same fallback the server applies: the chosen manager if it can run,
  // else the default, else any manager that can.
  const agent =
    managers.find((a) => a.id === selectedAgentId && !cannotRun(a)) ??
    managers.find((a) => a.isDefault && !cannotRun(a)) ??
    managers.find((a) => !cannotRun(a));
  const agentId = agent?.id;
  const noManagers = options !== null && !agent;

  const messages = session?.messages ?? [];
  const activeRun = session?.activeRun ?? null;
  const queued = session?.queued ?? [];
  const lastMessage = messages.at(-1);
  // "submitted" until the reply appears, then "streaming" until the run ends.
  // The reply finishing and the run ending arrive as separate events, so this
  // must not depend on the reply's own `streaming` flag, or the gap between
  // them flashes the spinner and "Thinking...". Queued messages are not in the
  // conversation yet, so they can't be the last message here.
  const status: ChatStatus =
    activeRun || submitting
      ? lastMessage?.role === "assistant"
        ? "streaming"
        : "submitted"
      : "ready";

  // Incoming events are batched and applied once per animation frame, so a
  // fast token stream doesn't re-render the conversation for every delta.
  const queueRef = useRef<SessionEventEnvelope[]>([]);
  const frameRef = useRef<number | null>(null);
  const lastSeqRef = useRef(0);
  const finishedRunsRef = useRef(new Set<string>());
  /** Subagents whose first (queued) event was already seen, for the list refresh. */
  const subagentIdsRef = useRef(new Set<string>());
  /** Runs whose repositories were already re-read for a status. */
  const gitCheckedRef = useRef(new Set<string>());
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  /** The session's repositories, for the event callbacks (which see stale state). */
  const repositoriesRef = useRef<SessionRepository[]>([]);

  // Sending the first prompt navigates from "New session" to the session's own
  // page, which hides the old page (and its focused textarea) and mounts a new
  // one. Move focus to the new prompt field when it was dropped that way, but
  // don't steal it from something the user focused (e.g. a sidebar link).
  useEffect(() => {
    const active = document.activeElement;
    const focusLost =
      !active || active === document.body || !active.checkVisibility();
    if (focusLost) textareaRef.current?.focus({ preventScroll: true });
  }, []);

  useEffect(
    () => () => {
      // Hiding the page runs this too (`@/router/keep-alive`) and keeps the ref: a
      // cancelled frame left in it would keep every later event from being shown.
      if (frameRef.current !== null) cancelAnimationFrame(frameRef.current);
      frameRef.current = null;
    },
    []
  );

  // Effects re-run each time the page is shown again (see below), so agents
  // added or changed in Agents meanwhile show up in the picker.
  useEffect(() => {
    void refreshOptions();
    let cancelled = false;
    agentsApi.runtimes().then(
      (runtimes) => {
        if (cancelled) return;
        setModelNames(
          new Map(runtimes.flatMap((r) => r.models.map((m) => [`${r.id}/${m.id}`, m.name])))
        );
      },
      () => {} // Names are cosmetic: fall back to model ids.
    );
    return () => {
      cancelled = true;
    };
  }, [refreshOptions]);

  // The router (`@/router/keep-alive`) hides pages with <Activity> instead of
  // unmounting them, so this state survives navigation. Once "New session"
  // has handed its prompt to the new session's page, clear the hand-off state
  // so coming back starts empty instead of stuck on the old prompt.
  useLayoutEffect(() => {
    if (chatId) return;
    return () => {
      setSession(EMPTY_SESSION);
      setSubmitting(false);
      setChatError(null);
    };
  }, [chatId]);

  /**
   * Re-read the session's repositories. The runner reports the branches a
   * session works on mid-run, so the snapshot taken on load goes stale.
   */
  const refreshRepositories = useCallback(async (sessionId: string) => {
    try {
      const detail = await sessionsApi.get(workspace, sessionId);
      setDetailMeta((prev) => ({ ...prev, repositories: detail.repositories ?? [] }));
    } catch {
      // Cosmetic: the next reload of the page picks them up instead.
    }
  }, [workspace]);

  /**
   * Ask the server to start a run (or, while one works, to queue the message);
   * the reply itself arrives as events.
   */
  const requestRun = useCallback(
    async (sessionId: string, body: ChatRequest): Promise<StartRunResponse | null> => {
      setChatError(null);
      setSubmitting(true);
      try {
        const result = await sessionsApi.startRun(workspace, sessionId, body);
        if (result.run) {
          const run = result.run;
          // The `run-updated` event usually beats this response; if it didn't,
          // show the run as active until it arrives.
          setSession((prev) =>
            prev && !prev.activeRun && !finishedRunsRef.current.has(run.id)
              ? { ...prev, activeRun: run }
              : prev
          );
        }
        // Sending a message in an archived session unarchives it on the server.
        setDetailMeta((meta) => (meta.archivedAt ? { ...meta, archivedAt: null } : meta));
        return result;
      } catch (err) {
        setChatError(err instanceof Error ? err.message : "Failed to send the message");
        return null;
      } finally {
        setSubmitting(false);
      }
    },
    [workspace]
  );

  /**
   * Send the user's message: it starts a run, or waits in the session's queue
   * when one is already working (docs/queued-messages.md).
   */
  const startTurn = useCallback(
    async (sessionId: string, prompt: PendingPrompt, restoreInput = true) => {
      const id = prompt.messageId ?? newMessageId();
      const result = await requestRun(sessionId, {
        message: prompt.text,
        messageId: id,
        agentId: prompt.agentId,
        attachments: prompt.attachments?.map((file) => file.id),
      });
      if (!result) {
        if (restoreInput) setInput(prompt.text);
        return false;
      }
      if (result.run) {
        // Show the message straight away rather than waiting for its own
        // event; `message-added` replaces it by id. A queued message arrives
        // in the queue instead, which the `queue-updated` event carries.
        setSession(
          (prev) =>
            prev && {
              ...prev,
              messages: prev.messages.some((m) => m.id === id)
                ? prev.messages
                : [
                    ...prev.messages,
                    {
                      id,
                      role: "user",
                      versions: [prompt.text],
                      attachments: prompt.attachments,
                    },
                  ],
            }
        );
      }
      return true;
    },
    [requestRun]
  );

  // Load the snapshot, follow its event stream, and send the first prompt if
  // it came from "New session". Leaving the page only closes the stream: the
  // run keeps going on the server and is picked up again on return.
  useEffect(() => {
    if (!chatId) return;
    let cancelled = false;
    let close = () => {};
    let retryTimer: ReturnType<typeof setTimeout> | undefined;

    const flush = () => {
      frameRef.current = null;
      const batch = queueRef.current;
      queueRef.current = [];
      if (batch.length) setSession((prev) => prev && batch.reduce(applySessionEvent, prev));
    };

    /**
     * A run may push the session's branch, and the panel shows the pushed
     * commit; repositories have no event of their own, so reload the
     * snapshot's copy when a run ends. Skipped while the session has no
     * repository.
     */
    const reloadRepositories = () => {
      if (!repositoriesRef.current.length) return;
      sessionsApi.get(workspace, chatId).then(
        (detail) => {
          if (cancelled) return;
          const next = detail.repositories ?? [];
          repositoriesRef.current = next;
          setDetailMeta((prev) => ({ ...prev, repositories: next }));
        },
        () => {} // Keep the current list.
      );
    };

    const onEvent = (event: SessionEventEnvelope) => {
      if (event.seq <= lastSeqRef.current) return;
      lastSeqRef.current = event.seq;
      queueRef.current.push(event);
      frameRef.current ??= requestAnimationFrame(flush);

      if (event.type === "repository-updated") {
        // A pull request was opened or merged (possibly in another tab):
        // repositories have their own events, outside the chat state.
        repositoriesRef.current = withRepository(
          repositoriesRef.current,
          event.repository
        );
        setDetailMeta((prev) => ({
          ...prev,
          repositories: withRepository(prev.repositories, event.repository),
        }));
      }

      if (event.type === "run-updated") {
        // Branches are reported by the runner while it runs, so the right
        // panel's repositories may be new: re-read them once per status, which
        // covers both the first clone and the push that ends a turn.
        const key = `${event.run.id}:${event.run.status}`;
        if (!gitCheckedRef.current.has(key)) {
          gitCheckedRef.current.add(key);
          void refreshRepositories(chatId);
        }
      }

      if (
        event.type === "run-updated" &&
        (isTerminalRunStatus(event.run.status) || event.run.status === "queued")
      ) {
        // A wake run is queued when a subagent batch ends: that is when the
        // sidebar's "Waiting for subagents" icon must become the spinner.
        // A turn ending changes the status icon and the sidebar's order;
        // the run may also have pushed the session's branch.
        if (isTerminalRunStatus(event.run.status)) {
          finishedRunsRef.current.add(event.run.id);
          if (event.run.status === "failed") {
            setChatError(event.run.error ?? "The reply failed.");
          }
          reloadRepositories();
        }
        refresh();
      } else if (event.type === "subagent-updated") {
        // A new batch appeared: the manager may be done while it works. The
        // progress mirror sends many updates, so only the first one refreshes
        // the sidebar (this is how a merge-conflict fixer shows as waiting).
        if (event.subagent.status === "queued" && !subagentIdsRef.current.has(event.subagent.id)) {
          subagentIdsRef.current.add(event.subagent.id);
          refresh();
        }
      } else if (event.type === "session-updated") {
        refresh();
      } else if (event.type === "queue-updated") {
        // The queue moved the session's `updatedAt`, which orders the sidebar.
        refresh();
      } else if (event.type === "message-added" && event.message.kind === "subagent-report") {
        // Delivered without a wake run (auto-wake cap, no manager): the
        // session is no longer waiting for subagents.
        refresh();
      }
    };

    const reload = () => setReloadKey((k) => k + 1);

    sessionsApi.get(workspace, chatId).then(
      (detail) => {
        if (cancelled) return;
        const {
          title,
          updatedAt,
          messages,
          agent,
          activeRun,
          lastRun,
          agentId,
          cursor,
          kind,
          parent,
          task,
          subagents,
          repositories,
          queued,
          archivedAt,
          pinnedAt,
        } = detail;
        queueRef.current = [];
        lastSeqRef.current = cursor;
        // The snapshot may already include subagents whose queued event was
        // sent before it; their first event doesn't need a list refresh.
        subagentIdsRef.current = new Set(subagents.map((subagent) => subagent.id));
        setDetailMeta({
          kind,
          repositories: repositories ?? [],
          archivedAt: archivedAt ?? null,
          pinnedAt: pinnedAt ?? null,
          ...(parent && { parent }),
          ...(task && { task }),
        });
        repositoriesRef.current = repositories ?? [];
        setSession({
          title,
          updatedAt,
          messages,
          agent,
          activeRun,
          agentId,
          subagents,
          queued: queued ?? [],
        });
        setAgentId((picked) => picked ?? agentId);
        // It may have failed while nobody was looking, e.g. with the server.
        if (!activeRun && lastRun?.status === "failed") {
          setChatError(lastRun.error ?? "The reply failed.");
        }
        setLoadState("ready");
        // The snapshot carries how the last run ended; re-read the list so a
        // turn that finished while the session was opening shows its icon.
        void refresh();
        close = sessionsApi.subscribe(workspace, chatId, cursor, {
          onEvent,
          onReset: reload,
          onGone: () => setLoadState("not-found"),
          onFailed: () => {
            retryTimer = setTimeout(reload, STREAM_FAILURE_RETRY_MS);
          },
          onConnectionChange: setConnected,
        });

        const pending = takePrompt(chatId);
        if (pending) {
          if (pending.agentId) setAgentId(pending.agentId);
          void startTurn(chatId, pending);
        }
      },
      (err) => {
        if (cancelled) return;
        setLoadState(err instanceof ApiError && err.status === 404 ? "not-found" : "error");
      }
    );
    return () => {
      cancelled = true;
      clearTimeout(retryTimer);
      close();
    };
  }, [chatId, reloadKey, refresh, refreshRepositories, startTurn, takePrompt, workspace]);

  const stop = useCallback(() => {
    if (!activeRun) return;
    sessionsApi.cancelRun(workspace, activeRun.id).catch((err) => {
      setChatError(err instanceof Error ? err.message : "Failed to stop the reply");
    });
  }, [activeRun, workspace]);

  /** Put this archived session back in the sidebar. */
  const restoreArchived = useCallback(async () => {
    if (!chatId) return;
    setRestoring(true);
    try {
      await sessionsApi.unarchive(workspace, chatId);
      setDetailMeta((meta) => ({ ...meta, archivedAt: null }));
      await refresh();
    } catch (err) {
      setChatError(err instanceof Error ? err.message : "Couldn't restore the session.");
    } finally {
      setRestoring(false);
    }
  }, [chatId, refresh, workspace]);

  // The sidebar's copy wins (a pin from its menu updates it at once); a session
  // opened from Settings → Archived sessions isn't in that list, so its
  // snapshot decides.
  const listed = chatId ? sessions?.find((c) => c.id === chatId) : undefined;
  const isPinned = listed ? listed.pinnedAt != null : detailMeta.pinnedAt != null;
  // The manager ended its turn while a subagent batch will wake it: the
  // sidebar list says so, and the header and panel badge must not call it done.
  const waitingForSubagents =
    listed?.waitingForSubagents === true && !session?.activeRun;

  /** Pin or unpin this session from the session header. */
  const togglePinned = useCallback(async () => {
    if (!chatId || pinning) return;
    const pinned = !isPinned;
    setPinning(true);
    setChatError(null);
    try {
      await pinSession(chatId, pinned);
      const pinnedAt = pinned ? new Date().toISOString() : null;
      setDetailMeta((meta) => ({ ...meta, pinnedAt }));
    } catch (err) {
      setChatError(err instanceof Error ? err.message : "Couldn't update the pin.");
    } finally {
      setPinning(false);
    }
  }, [chatId, isPinned, pinSession, pinning]);

  /** Stop the manager run and every active subagent; pending results are suppressed. */
  const stopAll = useCallback(() => {
    if (!chatId || stoppingAll) return;
    setStoppingAll(true);
    sessionsApi
      .stop(workspace, chatId)
      // "Stop all" suppresses pending results, so the session stops waiting
      // for subagents without a run event to refresh the sidebar.
      .then(() => refresh())
      .catch((err) => {
        setChatError(err instanceof Error ? err.message : "Failed to stop the subagents");
      })
      .finally(() => setStoppingAll(false));
  }, [chatId, refresh, stoppingAll, workspace]);

  const cancelSubagent = useCallback(
    (subagentId: string) => {
      if (!chatId) return;
      sessionsApi.cancelSubagent(workspace, chatId, subagentId).catch((err) => {
        setChatError(err instanceof Error ? err.message : "Failed to cancel the subagent");
      });
    },
    [chatId, workspace]
  );

  /** Open the repository's pull request; its state arrives as events. */
  const createPullRequest = useCallback(
    (repositoryId: string) => {
      if (!chatId || pullBusy) return;
      setPullBusy(repositoryId);
      setPullNotes((prev) => ({ ...prev, [repositoryId]: {} }));
      sessionsApi
        .createPullRequest(workspace, chatId, repositoryId)
        .then((repository) => {
          repositoriesRef.current = withRepository(repositoriesRef.current, repository);
          setDetailMeta((prev) => ({
            ...prev,
            repositories: withRepository(prev.repositories, repository),
          }));
        })
        .catch((err) => {
          setPullNotes((prev) => ({
            ...prev,
            [repositoryId]: {
              error:
                err instanceof Error ? err.message : "Failed to open the pull request",
            },
          }));
        })
        .finally(() => setPullBusy(null));
    },
    [chatId, pullBusy, workspace]
  );

  /**
   * Merge the repository's pull request. Conflicts don't fail: the server
   * starts a subagent that fixes them, and the note says so.
   */
  const mergePullRequest = useCallback(
    (repositoryId: string) => {
      if (!chatId || pullBusy) return;
      setPullBusy(repositoryId);
      setPullNotes((prev) => ({ ...prev, [repositoryId]: {} }));
      sessionsApi
        .mergePullRequest(workspace, chatId, repositoryId)
        .then(({ repository, message }) => {
          repositoriesRef.current = withRepository(repositoriesRef.current, repository);
          setDetailMeta((prev) => ({
            ...prev,
            repositories: withRepository(prev.repositories, repository),
          }));
          setPullNotes((prev) => ({ ...prev, [repositoryId]: { info: message } }));
        })
        .catch((err) => {
          setPullNotes((prev) => ({
            ...prev,
            [repositoryId]: {
              error: err instanceof Error ? err.message : "Failed to merge",
            },
          }));
        })
        .finally(() => setPullBusy(null));
    },
    [chatId, pullBusy, workspace]
  );

  const send = useCallback(
    async (text: string, parts: FileUIPart[], keepDraft = false) => {
      const trimmed = text.trim();
      // Throwing (rather than returning) keeps the text and files in the
      // composer: PromptInput only clears them when the promise resolves.
      // A run in progress doesn't block a send: the message waits in the
      // session's queue (docs/queued-messages.md).
      if ((!trimmed && parts.length === 0) || loadState !== "ready" || submitting) {
        throw new Error("The composer isn't ready to send");
      }
      if (!keepDraft) setInput("");
      const prompt: PendingPrompt = {
        text: trimmed,
        messageId: newMessageId(),
        agentId,
      };

      if (chatId) {
        // Upload first: the run is started with the files' ids. A failed
        // upload starts nothing and leaves the text and files in the composer.
        setSubmitting(true);
        let attachments: FileAttachment[];
        try {
          attachments = await uploadFiles(workspace, chatId, parts);
        } catch (err) {
          setSubmitting(false);
          setChatError(err instanceof Error ? err.message : "Failed to upload a file");
          if (!keepDraft) setInput(trimmed);
          throw err;
        }
        const ok = await startTurn(chatId, { ...prompt, attachments }, !keepDraft);
        if (!ok) throw new Error("The run didn't start");
        return;
      }

      // New session: create it, upload the files, then hand the prompt (with
      // the uploaded files) to its page.
      setSession(EMPTY_SESSION);
      setSubmitting(true);
      setChatError(null);
      try {
        const created = await createSession();
        const attachments = await uploadFiles(workspace, created.id, parts);
        setSession({
          ...EMPTY_SESSION,
          messages: [
            {
              id: prompt.messageId!,
              role: "user",
              versions: [trimmed],
              attachments,
            },
          ],
        });
        queuePrompt(created.id, { ...prompt, attachments });
        router.push(workspaceHref(workspace, `/sessions/${created.id}`));
      } catch (err) {
        setChatError(err instanceof Error ? err.message : "Failed to create session");
        setSession(EMPTY_SESSION);
        if (!keepDraft) setInput(trimmed);
        setSubmitting(false);
        throw err;
      }
    },
    [chatId, createSession, loadState, agentId, queuePrompt, router, startTurn, submitting, workspace]
  );

  const handleSubmit = (message: PromptInputMessage) => send(message.text, message.files);

  /** Send a confirmation card's reply without touching a draft in the composer. */
  const confirm = useCallback(
    (reply: string) => {
      void send(reply, [], true).catch((err) => {
        setChatError(err instanceof Error ? err.message : "Failed to send the confirmation");
      });
    },
    [send]
  );

  /** Take a message back out of the queue before its turn starts. */
  const withdrawQueued = useCallback(
    async (messageId: string) => {
      if (!chatId) return;
      setWithdrawing(messageId);
      setChatError(null);
      try {
        await sessionsApi.withdrawQueued(workspace, chatId, messageId);
      } catch (err) {
        setChatError(err instanceof Error ? err.message : "Failed to take the message back");
      } finally {
        setWithdrawing(null);
      }
    },
    [chatId, workspace]
  );

  const regenerate = useCallback(async () => {
    if (status !== "ready" || !chatId) return;
    if (!session?.messages.some((m) => m.role === "user")) return;
    // Drop the old reply now, as the server will: otherwise it reads as the
    // new run's reply and the composer shows "streaming" before anything came.
    const last = session.messages.at(-1);
    const removed = last?.role === "assistant" ? last : null;
    if (removed) {
      setSession(
        (prev) => prev && { ...prev, messages: prev.messages.filter((m) => m.id !== removed.id) }
      );
    }
    const ok = await requestRun(chatId, { regenerate: true, agentId });
    if (!ok && removed) {
      setSession((prev) =>
        prev && !prev.messages.some((m) => m.id === removed.id)
          ? { ...prev, messages: [...prev.messages, removed] }
          : prev
      );
    }
  }, [chatId, session, agentId, requestRun, status]);

  const title =
    sessions?.find((c) => c.id === chatId)?.title ??
    session?.title ??
    (chatId ? "" : "New session");
  // Chats and task sessions take messages; transcripts don't.
  const readOnly = !isManagerSessionKind(detailMeta.kind);
  const headerTitle =
    detailMeta.kind === "task" && detailMeta.task ? (
      <span className="flex min-w-0 items-center gap-1.5">
        <Link
          className="shrink-0 text-muted-foreground hover:text-foreground"
          href={workspaceHref(workspace, `/tasks/${detailMeta.task.id}`)}
        >
          ← #{detailMeta.task.number}
        </Link>
        <span className="truncate">{detailMeta.task.title}</span>
      </span>
    ) : readOnly && detailMeta.parent ? (
      <span className="flex min-w-0 items-center gap-1.5">
        <Link
          className="shrink-0 text-muted-foreground hover:text-foreground"
          href={workspaceHref(workspace, `/sessions/${detailMeta.parent.sessionId}`)}
        >
          ← {detailMeta.parent.title}
        </Link>
        <span className="text-muted-foreground">·</span>
        <span className="truncate">Subagent: {subagentHeading(title)}</span>
      </span>
    ) : (
      title
    );

  if (loadState === "not-found" || loadState === "error") {
    return (
      <main className="flex min-w-0 flex-1 flex-col">
        <PageHeader title="Session" />
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
          <p className="font-medium">
            {loadState === "not-found" ? "Session not found" : "Couldn't load this session"}
          </p>
          <p className="text-muted-foreground text-sm">
            {loadState === "not-found"
              ? "It may have been deleted."
              : "Check that the API is reachable and try again."}
          </p>
          <Link
            className={buttonVariants({ variant: "outline" })}
            href={workspaceHref(workspace, "/sessions")}
          >
            Start a new session
          </Link>
        </div>
      </main>
    );
  }

  return (
    <>
      <main className="flex min-w-0 flex-1 flex-col">
        <PageHeader title={headerTitle}>
          {detailMeta.kind === "task" && (
            <span
              className="hidden items-center gap-1.5 rounded-full border px-2.5 py-1 text-muted-foreground text-xs sm:flex"
              title="The conversation of the manager working on a task. Every member of the workspace can follow it and write here; it isn't on the sidebar."
            >
              <ClipboardListIcon className="size-3.5" />
              Task conversation
            </span>
          )}
          {detailMeta.kind === "workflow" && (
            <span
              className="hidden items-center gap-1.5 rounded-full border px-2.5 py-1 text-muted-foreground text-xs sm:flex"
              title="A workflow run wrote this conversation; it can't be continued here."
            >
              <WorkflowIcon className="size-3.5" />
              Workflow conversation
            </span>
          )}
          {agent && (
            <span className="hidden items-center gap-1.5 rounded-full border px-2.5 py-1 text-muted-foreground text-xs sm:flex">
              <AgentModelLogo
                agent={agent}
                className="size-3.5"
                fallback={<WorkflowIcon className="size-3.5" />}
              />
              {agent.name}
            </span>
          )}
          {waitingForSubagents && (
            <span
              className="hidden items-center gap-1.5 rounded-full border border-amber-500/30 bg-amber-500/10 px-2.5 py-1 text-amber-700 text-xs sm:flex dark:text-amber-400"
              title="Subagents are still working; the manager is woken when the whole batch has finished."
            >
              <HourglassIcon className="size-3.5" />
              Waiting for subagents
            </span>
          )}
          {detailMeta.kind === "chat" && chatId && loadState === "ready" && (
            <Button
              aria-label={isPinned ? "Unpin session" : "Pin session to top"}
              disabled={pinning}
              onClick={() => void togglePinned()}
              size="sm"
              variant="outline"
            >
              {pinning ? (
                <Spinner className="size-4" />
              ) : isPinned ? (
                <PinOffIcon className="size-4" />
              ) : (
                <PinIcon className="size-4" />
              )}
              {isPinned ? "Unpin" : "Pin"}
            </Button>
          )}
          <Button size="sm" variant="outline">
            <Share2Icon className="size-4" />
            Share
          </Button>
          <Button
            aria-label="Toggle session panel"
            onClick={togglePanel}
            size="icon-sm"
            variant="ghost"
          >
            <PanelRightIcon className="size-4" />
          </Button>
        </PageHeader>

        {detailMeta.kind === "chat" && detailMeta.archivedAt && (
          <div className="flex items-center gap-2 border-b bg-muted/40 px-4 py-1.5 text-muted-foreground text-xs">
            <ArchiveIcon className="size-3.5 shrink-0" />
            <span>This session is archived and hidden from the sidebar.</span>
            <Button
              className="ml-auto"
              disabled={restoring}
              onClick={() => void restoreArchived()}
              size="sm"
              variant="outline"
            >
              {restoring ? <Spinner className="size-3.5" /> : <Undo2Icon className="size-3.5" />}
              Restore
            </Button>
          </div>
        )}

        {activeRun?.trigger === "wake" && (
          <div className="border-b bg-muted/40 px-4 py-1.5 text-center text-muted-foreground text-xs">
            Continuing after subagents finished
          </div>
        )}

        <Conversation className="min-h-0">
          <ConversationContent className="mx-auto w-full max-w-3xl px-4 py-6">
            {!session ? (
              <div className="flex min-h-[50vh] items-center justify-center">
                <Shimmer duration={1.5}>Loading session...</Shimmer>
              </div>
            ) : messages.length === 0 ? (
              <ConversationEmptyState
                className="min-h-[50vh]"
                description={
                  agent
                    ? `Ask anything — ${agent.name} replies.`
                    : "Ask anything — replies come from a manager agent running in a worker."
                }
                icon={<SparklesIcon className="size-10" />}
                title="How can I help you today?"
              />
            ) : (
              <ConversationMessages
                // The reply ends before its run settles; until then a click would be lost.
                canRegenerate={!readOnly && status === "ready"}
                messages={messages}
                onConfirm={readOnly ? undefined : confirm}
                onRegenerate={regenerate}
              />
            )}

            {activeRun?.waiting ? (
              // No worker has claimed the run yet, e.g. every slot is busy.
              // It never fails for that: it starts once one claims it.
              <Message from="assistant">
                <MessageContent>
                  <p
                    className="flex items-start gap-2 text-muted-foreground text-sm"
                    role="status"
                  >
                    <HourglassIcon className="mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-400" />
                    <span>{activeRun.waiting}</span>
                  </p>
                </MessageContent>
              </Message>
            ) : (
              status === "submitted" && (
                <Message from="assistant">
                  <MessageContent>
                    <Shimmer duration={1.5}>Thinking...</Shimmer>
                  </MessageContent>
                </Message>
              )
            )}

            {!connected && loadState === "ready" && (
              <p className="text-center text-muted-foreground text-sm" role="status">
                Reconnecting…
              </p>
            )}

            {chatError && (
              <p className="text-center text-destructive text-sm" role="alert">
                {chatError}
              </p>
            )}
          </ConversationContent>
          <ConversationScrollButton />
        </Conversation>

        <div className="mx-auto w-full max-w-3xl shrink-0 space-y-3 px-4 pb-4">
          {readOnly ? (
            <div className="rounded-lg border border-dashed px-3 py-2.5 text-center text-muted-foreground text-xs">
              {detailMeta.kind === "workflow"
                ? "This workflow conversation is read-only."
                : "This subagent transcript is read-only."}{" "}
              {detailMeta.parent && (
                <Link
                  className="font-medium text-foreground underline-offset-4 hover:underline"
                  href={workspaceHref(workspace, `/sessions/${detailMeta.parent.sessionId}`)}
                >
                  Return to the manager session
                </Link>
              )}
            </div>
          ) : (
            <>
              <QueuedMessages
                onWithdraw={(messageId) => void withdrawQueued(messageId)}
                queued={queued}
                withdrawing={withdrawing}
              />
              <PromptInput
                globalDrop
                maxFiles={options?.files.maxPerMessage ?? 10}
                maxFileSize={options?.files.maxBytes}
                multiple
                onError={(err) => setChatError(fileErrorMessage(err, options?.files))}
                onSubmit={handleSubmit}
              >
                <AttachmentCount onChange={setAttachedCount} />
                {attachedCount > 0 && (
                  <PromptInputHeader className="px-2.5 pt-2 pb-0">
                    <ComposerAttachments />
                  </PromptInputHeader>
                )}
                <PromptInputBody>
                  <PromptInputTextarea
                    onChange={(e) => setInput(e.currentTarget.value)}
                    placeholder="Message ApexBuild..."
                    ref={textareaRef}
                    value={input}
                  />
                </PromptInputBody>
                <PromptInputFooter>
                  <PromptInputTools>
                    <AttachFilesButton />

                    <ModelSelector onOpenChange={setAgentPickerOpen} open={agentPickerOpen}>
                      <ModelSelectorTrigger
                        disabled={!options}
                        render={<PromptInputButton size="sm" tooltip="Manager agent" />}
                      >
                        <AgentModelLogo
                          agent={agent}
                          className="size-4"
                          fallback={<WorkflowIcon className="size-4" />}
                        />
                        <ModelSelectorName>
                          {agent?.name ?? (options ? "No manager agent" : "Loading agents…")}
                        </ModelSelectorName>
                      </ModelSelectorTrigger>
                      <ModelSelectorContent className="sm:max-w-lg" title="Select a manager agent">
                        <ModelSelectorInput placeholder="Search agents..." />
                        <ModelSelectorList>
                          <ModelSelectorEmpty>No manager agents found.</ModelSelectorEmpty>
                          <ModelSelectorGroup heading="Manager agents">
                            {managers.map((m) => {
                              const broken = cannotRun(m);
                              return (
                                <ModelSelectorItem
                                  disabled={broken}
                                  key={m.id}
                                  keywords={[m.description]}
                                  onSelect={() => {
                                    setAgentId(m.id);
                                    setAgentPickerOpen(false);
                                  }}
                                  value={`${m.name} ${m.id}`}
                                >
                                  {broken ? (
                                    <TriangleAlertIcon className="size-4 text-destructive" />
                                  ) : (
                                    <AgentModelLogo
                                      agent={m}
                                      className="size-4"
                                      fallback={<WorkflowIcon className="size-4 text-muted-foreground" />}
                                    />
                                  )}
                                  <div className="min-w-0 flex-1">
                                    <div className="flex items-center gap-2">
                                      <ModelSelectorName className="flex-none">{m.name}</ModelSelectorName>
                                      {m.isDefault && <Badge variant="secondary">Default</Badge>}
                                    </div>
                                    <p className="truncate text-muted-foreground text-xs">
                                      {broken
                                        ? "Can't run: fix its runtimes in Agents"
                                        : m.description || primaryModel(m, modelNames)}
                                    </p>
                                  </div>
                                  {!broken && (
                                    <span className="hidden shrink-0 text-muted-foreground text-xs sm:inline">
                                      {primaryModel(m, modelNames)}
                                      {m.runtimes.length > 1 && ` +${m.runtimes.length - 1} fallback`}
                                    </span>
                                  )}
                                  {m.id === agentId && <CheckIcon className="size-4 shrink-0" />}
                                </ModelSelectorItem>
                              );
                            })}
                          </ModelSelectorGroup>
                          <ModelSelectorSeparator />
                          <ModelSelectorGroup>
                            <ModelSelectorItem
                              onSelect={() => {
                                setAgentPickerOpen(false);
                                router.push(workspaceHref(workspace, "/agents"));
                              }}
                              value="manage agents"
                            >
                              <ServerIcon className="size-4 text-muted-foreground" />
                              <ModelSelectorName>Manage agents</ModelSelectorName>
                            </ModelSelectorItem>
                          </ModelSelectorGroup>
                        </ModelSelectorList>
                      </ModelSelectorContent>
                    </ModelSelector>
                </PromptInputTools>

                <div className="flex items-center gap-1.5">
                  {status !== "ready" && (
                    <Button
                      aria-label="Stop"
                      onClick={stop}
                      size="icon-sm"
                      title={
                        queued.length
                          ? "Stop this reply; the queued message starts next"
                          : "Stop this reply"
                      }
                      type="button"
                      variant="outline"
                    >
                      <SquareIcon className="size-3.5" />
                    </Button>
                  )}
                  <PromptInputSubmit
                    disabled={
                      (!input.trim() && attachedCount === 0) ||
                      loadState !== "ready" ||
                      noManagers ||
                      submitting
                    }
                    queueWhileGenerating
                    status={status}
                  />
                </div>
                </PromptInputFooter>
              </PromptInput>
            </>
          )}
          {noManagers || (optionsError && !options) ? (
            <p className="text-center text-muted-foreground text-xs" role="status">
              {noManagers
                ? "There is no manager agent that can run. "
                : `Couldn't load the agents (${optionsError}). `}
              <Link
                className="font-medium text-foreground underline-offset-4 hover:underline"
                href={workspaceHref(workspace, "/agents")}
              >
                {noManagers ? "Set one up in Agents" : "Open Agents"}
              </Link>
            </p>
          ) : (
            <p className="text-center text-muted-foreground text-xs">
              Agents can make mistakes. Check important information.
            </p>
          )}
        </div>
      </main>

      <AgentPanel
        agent={session?.agent ?? null}
        collapsed={panelCollapsed}
        onCancelSubagent={cancelSubagent}
        onClose={() => setPanelOpen(false)}
        onCreatePullRequest={readOnly ? undefined : createPullRequest}
        onMergePullRequest={readOnly ? undefined : mergePullRequest}
        onStopAll={stopAll}
        open={panelOpen}
        pullBusy={pullBusy}
        pullNotes={pullNotes}
        repositories={detailMeta.repositories}
        stopping={stoppingAll}
        subagents={session?.subagents ?? []}
        waitingForSubagents={waitingForSubagents}
      />
    </>
  );
}

/** "Researcher: Compare SDK pricing" → "Researcher — Compare SDK pricing". */
function subagentHeading(title: string) {
  const at = title.indexOf(": ");
  return at > 0 ? `${title.slice(0, at)} — ${title.slice(at + 2)}` : title;
}
