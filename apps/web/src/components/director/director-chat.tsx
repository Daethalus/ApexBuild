// The account's conversation with its director (docs/directors.md §7). It has
// no workspace: the session, its events and its stop action all go through
// `/api/director/sessions/...`, which resolves them by owner and kind.
import type { ChatStatus } from "ai";
import {
  PlusIcon,
  SparklesIcon,
  TriangleAlertIcon,
} from "lucide-react";
import Link from "@/lib/link";
import { useRouter } from "@/lib/navigation";
import { useCallback, useEffect, useRef, useState } from "react";

import {
  Conversation,
  ConversationContent,
  ConversationEmptyState,
  ConversationScrollButton,
} from "@/components/ai-elements/conversation";
import {
  PromptInput,
  PromptInputBody,
  PromptInputFooter,
  PromptInputSubmit,
  PromptInputTextarea,
} from "@/components/ai-elements/prompt-input";
import { Button, buttonVariants } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { ApiError, directorApi } from "@/lib/director/client";
import { applySessionEvent, type SessionState } from "@/lib/sessions/reducer";
import type { DirectorAgent } from "@apex/protocol/director";
import {
  type ChatMessage,
  type ChatRequest,
  DEFAULT_SESSION_AUTONOMY,
  isTerminalRunStatus,
  type SessionAutonomy,
  type SessionEventEnvelope,
} from "@apex/protocol/sessions";

import { AutonomyMenu } from "./autonomy-menu";
import { DirectorMessages } from "./director-messages";

const newMessageId = () => `msg-${crypto.randomUUID()}`;
/** Delay before reloading after the event stream failed for good. */
const STREAM_FAILURE_RETRY_MS = 2_000;

type LoadState = "loading" | "ready" | "not-found" | "error";

export function DirectorChat({ sessionId }: { sessionId?: string }) {
  const router = useRouter();
  // Server-backed session state: a snapshot, then the session's event stream
  // applied with the same reducer the server uses.
  const [session, setSession] = useState<SessionState | null>(null);
  const [director, setDirector] = useState<DirectorAgent | null>(null);
  const [loadState, setLoadState] = useState<LoadState>(sessionId ? "loading" : "ready");
  const [error, setError] = useState<string | null>(null);
  const [connected, setConnected] = useState(true);
  const [input, setInput] = useState("");
  /** A start-run request is in flight. */
  const [submitting, setSubmitting] = useState(false);
  const [stopping, setStopping] = useState(false);
  /** A new (draft) session's autonomy level; existing sessions read `session.autonomy`. */
  const [draftAutonomy, setDraftAutonomy] = useState<SessionAutonomy>(DEFAULT_SESSION_AUTONOMY);
  const [savingAutonomy, setSavingAutonomy] = useState(false);
  /** Bumped to reload the snapshot and resubscribe (after a `reset`). */
  const [reloadKey, setReloadKey] = useState(0);

  // Incoming events are batched and applied once per animation frame, like the
  // workspace chat, so a fast token stream doesn't re-render per delta.
  const queueRef = useRef<SessionEventEnvelope[]>([]);
  const frameRef = useRef<number | null>(null);
  const lastSeqRef = useRef(0);
  /** Runs that ended: the answer to the request that started one can come after its last event. */
  const finishedRunsRef = useRef(new Set<string>());
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  // Reuse a created draft if starting its first run fails.
  const draftId = useRef<string | null>(null);

  useEffect(() => () => {
    // Hiding the page runs this too (`@/router/keep-alive`) and keeps the ref: a
    // cancelled frame left in it would keep every later event from being shown.
    if (frameRef.current !== null) cancelAnimationFrame(frameRef.current);
    frameRef.current = null;
  }, []);

  // The director's configuration, for the "can't run yet" note. A failure is
  // cosmetic here: the chat still shows the session.
  useEffect(() => {
    directorApi.get().then(setDirector, () => {});
  }, []);

  useEffect(() => {
    if (!sessionId) return;
    let cancelled = false;
    let close = () => {};
    let retryTimer: ReturnType<typeof setTimeout> | undefined;

    const flush = () => {
      frameRef.current = null;
      const batch = queueRef.current;
      queueRef.current = [];
      if (batch.length) setSession((prev) => prev && batch.reduce(applySessionEvent, prev));
    };

    const onEvent = (event: SessionEventEnvelope) => {
      if (event.seq <= lastSeqRef.current) return;
      lastSeqRef.current = event.seq;
      queueRef.current.push(event);
      frameRef.current ??= requestAnimationFrame(flush);
      if (event.type === "run-updated" && isTerminalRunStatus(event.run.status)) {
        finishedRunsRef.current.add(event.run.id);
        if (event.run.status === "failed") setError(event.run.error ?? "The reply failed.");
      }
    };

    const reload = () => setReloadKey((k) => k + 1);

    directorApi.getSession(sessionId).then(
      (detail) => {
        if (cancelled) return;
        queueRef.current = [];
        lastSeqRef.current = detail.cursor;
        setSession({
          title: detail.title,
          updatedAt: detail.updatedAt,
          messages: detail.messages,
          agent: detail.agent,
          activeRun: detail.activeRun,
          agentId: detail.agentId,
          subagents: detail.subagents,
          autonomy: detail.autonomy,
        });
        if (!detail.activeRun && detail.lastRun?.status === "failed") {
          setError(detail.lastRun.error ?? "The reply failed.");
        }
        setLoadState("ready");
        close = directorApi.subscribe(sessionId, detail.cursor, {
          onEvent,
          onReset: reload,
          onGone: () => setLoadState("not-found"),
          onFailed: () => {
            retryTimer = setTimeout(reload, STREAM_FAILURE_RETRY_MS);
          },
          onConnectionChange: setConnected,
        });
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
  }, [sessionId, reloadKey]);

  const messages = session?.messages ?? [];
  const activeRun = session?.activeRun ?? null;
  const autonomy = sessionId
    ? (session?.autonomy ?? DEFAULT_SESSION_AUTONOMY)
    : draftAutonomy;
  const lastMessage = messages.at(-1);
  // "submitted" until the reply appears, then "streaming" until the run ends.
  const status: ChatStatus =
    activeRun || submitting
      ? lastMessage?.role === "assistant"
        ? "streaming"
        : "submitted"
      : "ready";
  const cannotRun = director?.issues.some((issue) => issue.level === "error") ?? false;

  /**
   * Send a turn. `fromComposer` is false for the confirmation card's reply,
   * which leaves whatever the user is typing alone.
   */
  const send = useCallback(
    async (text: string, fromComposer = true) => {
      const trimmed = text.trim();
      if (!trimmed) return;
      // Throwing keeps the text in the composer: PromptInput only clears it
      // when the submit promise resolves.
      if (status !== "ready" || loadState !== "ready") {
        throw new Error("The composer isn't ready to send");
      }
      const id = newMessageId();
      if (fromComposer) setInput("");
      setError(null);
      setSubmitting(true);
      // Show the turn at once; the server's `message-added` replaces it.
      const optimistic: ChatMessage = { id, role: "user", versions: [trimmed] };
      setSession(
        (prev) => prev && { ...prev, messages: [...prev.messages, optimistic] }
      );
      try {
        const body: ChatRequest = { message: trimmed, messageId: id };
        if (!sessionId) {
          if (!draftId.current) {
            draftId.current = (await directorApi.createSession(autonomy)).id;
          } else {
            // A previous attempt created the draft but its first run failed;
            // the autonomy picker may have changed since.
            await directorApi.setAutonomy(draftId.current, autonomy);
          }
          await directorApi.startRun(draftId.current, body);
          router.push(`/director/${encodeURIComponent(draftId.current)}`);
          return;
        }
        const run = await directorApi.startRun(sessionId, body);
        // The `run-updated` event usually beats this response; if it didn't,
        // show the run as active until it arrives.
        setSession((prev) =>
          prev && !prev.activeRun && !finishedRunsRef.current.has(run.id)
            ? { ...prev, activeRun: run }
            : prev
        );
      } catch (err) {
        setSession(
          (prev) =>
            prev && { ...prev, messages: prev.messages.filter((m) => m.id !== id) }
        );
        if (fromComposer) setInput(trimmed);
        setSubmitting(false);
        setError(err instanceof Error ? err.message : "Failed to send the message");
      } finally {
        if (sessionId) setSubmitting(false);
      }
    },
    [autonomy, loadState, router, sessionId, status]
  );

  /**
   * Change this session's autonomy level. A draft keeps it until its first
   * message creates the session; an existing session is patched, and the
   * `autonomy-updated` event confirms it for every open tab.
   */
  const changeAutonomy = useCallback(
    async (next: SessionAutonomy) => {
      if (next === autonomy) return;
      setError(null);
      if (!sessionId) {
        setDraftAutonomy(next);
        return;
      }
      if (savingAutonomy) return;
      const previous = autonomy;
      setSavingAutonomy(true);
      setSession((prev) => (prev && { ...prev, autonomy: next }));
      try {
        await directorApi.setAutonomy(sessionId, next);
      } catch (err) {
        setSession((prev) => (prev && { ...prev, autonomy: previous }));
        setError(err instanceof Error ? err.message : "Failed to change the autonomy level");
      } finally {
        setSavingAutonomy(false);
      }
    },
    [autonomy, savingAutonomy, sessionId]
  );

  const stop = useCallback(() => {
    if (!sessionId || stopping) return;
    setStopping(true);
    setError(null);
    directorApi
      .stop(sessionId)
      .catch((err) => {
        setError(err instanceof Error ? err.message : "Failed to stop the reply");
      })
      .finally(() => setStopping(false));
  }, [sessionId, stopping]);


  // Focus the composer when the page opens and its textarea wasn't focused by
  // the navigation.
  useEffect(() => {
    const active = document.activeElement;
    if (!active || active === document.body) {
      textareaRef.current?.focus({ preventScroll: true });
    }
  }, []);

  return (
    <div className="flex h-full flex-col bg-background">
      {!connected && <p className="px-4 text-muted-foreground text-xs">Reconnecting…</p>}

      {error && (
        <div className="flex items-center gap-3 border-b border-destructive/30 bg-destructive/5 px-4 py-2 text-sm">
          <p className="min-w-0 flex-1 text-destructive" role="alert">
            {error}
          </p>
          <Button onClick={() => setError(null)} size="sm" variant="ghost">
            Dismiss
          </Button>
        </div>
      )}

      {loadState === "loading" ? (
        <div className="flex flex-1 items-center justify-center gap-2 text-muted-foreground text-sm">
          <Spinner />
          Loading the director session…
        </div>
      ) : loadState === "not-found" ? (
        <ConversationEmptyState className="flex-1">
          <div className="flex flex-col items-center gap-3 text-center">
            <SparklesIcon className="size-8 text-muted-foreground" />
            <div className="space-y-1">
              <h3 className="font-medium text-sm">This director session doesn&apos;t exist</h3>
              <p className="max-w-sm text-muted-foreground text-sm">
                It may have been deleted, or it belongs to another account.
              </p>
            </div>
            <div className="flex gap-2">
              <Link href="/director" className={buttonVariants({ size: "sm" })}>
                <PlusIcon />
                New session
              </Link>
              <Link className={buttonVariants({ size: "sm", variant: "outline" })} href="/settings/director">
                Director settings
              </Link>
            </div>
          </div>
        </ConversationEmptyState>
      ) : loadState === "error" ? (
        <ConversationEmptyState className="flex-1">
          <div className="flex flex-col items-center gap-3 text-center">
            <TriangleAlertIcon className="size-8 text-destructive" />
            <div className="space-y-1">
              <h3 className="font-medium text-sm">Couldn&apos;t load the director session</h3>
              <p className="max-w-sm text-muted-foreground text-sm">
                Check your connection and try again.
              </p>
            </div>
            <Button onClick={() => setReloadKey((k) => k + 1)} size="sm" variant="outline">
              Try again
            </Button>
          </div>
        </ConversationEmptyState>
      ) : (
        <Conversation>
          <ConversationContent className="mx-auto w-full max-w-3xl">
            {messages.length === 0 ? (
              <ConversationEmptyState
                className="min-h-[50vh]"
                description="Ask about any workspace you can open. The director acts as you, with your own access, and has no files or shell."
                icon={<SparklesIcon className="size-10" />}
                title={`Talk to ${director?.name ?? "your director"}`}
              />
            ) : (
              <DirectorMessages
                messages={messages}
                onConfirm={
                  status === "ready" && sessionId
                    ? (reply) => void send(reply, false).catch(() => {})
                    : undefined
                }
              />
            )}
          </ConversationContent>
          <ConversationScrollButton />
        </Conversation>
      )}

      {loadState === "ready" && (
        <div className="shrink-0 border-t p-4">
          <div className="mx-auto w-full max-w-3xl space-y-2">
            {cannotRun && (
              <p className="flex items-center gap-2 rounded-md bg-amber-500/10 px-2 py-1.5 text-amber-700 text-xs dark:text-amber-400">
                <TriangleAlertIcon className="size-3.5 shrink-0" />
                <span className="min-w-0 flex-1">
                  Your director can&apos;t run yet: its runtime chain has no available model.
                </span>
                <Link
                  className="shrink-0 underline underline-offset-4"
                  href="/settings/director"
                >
                  Choose one
                </Link>
              </p>
            )}
            <PromptInput
              onSubmit={(message) => send(message.text)}
            >
              <PromptInputBody>
                <PromptInputTextarea
                  onChange={(event) => setInput(event.currentTarget.value)}
                  placeholder="Ask your director…"
                  ref={textareaRef}
                  value={input}
                />
              </PromptInputBody>
              <PromptInputFooter>
                <AutonomyMenu
                  disabled={savingAutonomy}
                  onChange={(next) => void changeAutonomy(next)}
                  value={autonomy}
                />
                <p className="min-w-0 flex-1 truncate text-muted-foreground text-xs">
                  {activeRun
                    ? activeRun.waiting ?? "Working…"
                    : autonomy === "automatic"
                      ? "Automatic approval: destructive GitHub calls go through without asking."
                      : "Ask first: destructive GitHub calls wait for your confirmation."}
                </p>
                <PromptInputSubmit onStop={stop} status={status} />
              </PromptInputFooter>
            </PromptInput>
          </div>
        </div>
      )}
    </div>
  );
}
