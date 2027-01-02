import type { FileUIPart } from "ai";
import { SparklesIcon } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

import {
  Conversation,
  ConversationContent,
  ConversationEmptyState,
  ConversationScrollButton,
} from "@/components/ai-elements/conversation";
import { Message, MessageContent } from "@/components/ai-elements/message";
import { WaitingNotice } from "@/components/chat/waiting-notice";
import { Shimmer } from "@/components/ai-elements/shimmer";
import { Button, buttonVariants } from "@/components/ui/button";
import { WorkspaceSelect } from "@/components/workspaces/workspace-select";
import { useWorkspaces } from "@/components/workspaces/workspaces-provider";
import { directorApi } from "@/lib/director/client";
import Link from "@/lib/link";
import { mobileApp } from "@/lib/mobile";
import { useRouter } from "@/lib/navigation";
import { sessionsApi } from "@/lib/sessions/client";
import { sessionHref, sessionsHref, workspaceHref } from "@/lib/workspaces/links";
import { WorkspaceScope } from "@/lib/workspaces/use-workspace";
import { DIRECTOR, useWorkspaceChoice } from "@/lib/workspaces/workspace-choice";
import type { DirectorAgent } from "@apex/protocol/director";
import type { FileAttachment } from "@apex/protocol/files";
import {
  type AccountSession,
  type AgentSession,
  DEFAULT_SESSION_AUTONOMY,
  isManagerSessionKind,
  type SessionAutonomy,
} from "@apex/protocol/sessions";

import { PageHeader } from "../page-header";
import { type PendingPrompt, useChatOptions, useSessions } from "../sessions/sessions-provider";
import { AgentPanel } from "./agent-panel";
import { AgentSelect, runnableAgent } from "./agent-select";
import { ChatComposer, DirectorIssue } from "./chat-composer";
import { ChatBanners, ChatHeader } from "./chat-header";
import { ConversationMessages } from "./conversation-messages";
import { useDraft } from "./drafts";
import { QueuedMessages, SendWhileWorkingHint } from "./queued-messages";
import { newMessageId, useChatSession } from "./use-chat-session";

/**
 * Upload the composer's files one at a time, in order. `fetch` reads both the
 * `data:` URLs `PromptInput` hands over and `blob:` ones.
 */
async function uploadFiles(sessionId: string, parts: FileUIPart[]): Promise<FileAttachment[]> {
  const uploaded: FileAttachment[] = [];
  for (const part of parts) {
    const blob = await (await fetch(part.url)).blob();
    const type = part.mediaType || blob.type || "application/octet-stream";
    uploaded.push(
      await sessionsApi.uploadFile(
        sessionId,
        blob.type === type ? blob : new Blob([blob], { type }),
        part.filename ?? "file"
      )
    );
  }
  return uploaded;
}

/**
 * The page of a session, of any kind, and of a new one (`chatId` null). It
 * works in the session's workspace; a new session's is the select's.
 */
export function ChatScreen({ chatId }: { chatId: string | null }) {
  const router = useRouter();
  const { createSession, deleteSession, queuePrompt, refresh: refreshSessions, drafts } = useSessions();
  const { workspaces } = useWorkspaces();

  const { text: input, setText: setInput, files, setFiles } = useDraft(drafts, chatId);
  const onUnsent = useCallback(
    (prompt: PendingPrompt) => {
      setInput(prompt.text);
      const back = (prompt.files ?? []).map((file) => ({ ...file, id: crypto.randomUUID() }));
      setFiles((attached) => [...back, ...attached]);
    },
    [setFiles, setInput]
  );
  const chat = useChatSession(chatId, { onUnsent });
  const { session, meta, loadState, status, submitting, setSubmitting, setError } = chat;

  // Where a new session starts. An existing one stays where it was started.
  const [choice, setChoice] = useWorkspaceChoice({ workspaces, director: true });
  const draft = chatId === null;
  const kind = draft ? (choice === DIRECTOR ? "director" : "chat") : (meta?.kind ?? "chat");
  const isDirector = kind === "director";
  const workspace = draft
    ? choice === DIRECTOR
      ? null
      : choice
    : (meta?.workspace?.slug ?? null);

  // Transcripts take no messages, nor does a workflow's conversation that runs as another member.
  const readOnly = !isDirector && (!isManagerSessionKind(kind) || !!meta?.readOnly);
  const { options, error: optionsError } = useChatOptions(readOnly ? null : workspace);
  /** The manager the user picked, in the workspace they picked it in. */
  const [picked, setPicked] = useState<{ workspace: string | null; agentId: string } | null>(null);
  const pickedId = picked && picked.workspace === workspace ? picked.agentId : null;
  // Else the session's last one.
  const manager = runnableAgent(
    options?.managers ?? [],
    pickedId ?? chat.handoffAgentId ?? session?.agentId ?? null
  );
  // A workflow's goes on with its node's agent, which can be a worker agent: the server knows it.
  const nodeAgentReplies = kind === "workflow" && !pickedId;
  const agent = (nodeAgentReplies && transcriptAgent(session?.agent)) || manager;
  const agentId = nodeAgentReplies ? undefined : manager?.id;
  const noManagers = options !== null && !agent;

  /** A new director session's autonomy; an existing one has its own. */
  const [draftAutonomy, setDraftAutonomy] = useState<SessionAutonomy>(DEFAULT_SESSION_AUTONOMY);
  const director = useDirector(isDirector);

  // Right panel: overlay below `lg`, docked (and collapsible) on `lg+`.
  const [panelOpen, setPanelOpen] = useState(false);
  const [panelCollapsed, setPanelCollapsed] = useState(false);
  const togglePanel = () => {
    if (window.matchMedia("(min-width: 1024px)").matches) {
      setPanelCollapsed((v) => !v);
    } else {
      setPanelOpen((v) => !v);
    }
  };

  // Sending the first prompt navigates from "New session" to the session's own
  // page, which hides the old page (and its focused textarea) and mounts a new
  // one. Move focus to the new prompt field when it was dropped that way, but
  // don't steal it from something the user focused (e.g. a sidebar link).
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const active = document.activeElement;
    const focusLost = !active || active === document.body || !active.checkVisibility();
    if (focusLost) textareaRef.current?.focus({ preventScroll: true });
  }, []);

  // A run in progress doesn't block a send: the message waits in the session's
  // queue, or goes to the agent that is replying. The director has neither.
  const ready =
    loadState === "ready" &&
    !submitting &&
    (isDirector ? status === "ready" : workspace !== null && !noManagers);

  // Which visit of this page it is: it is only hidden when the user leaves, and
  // what ends after that must not take them away from where they are.
  const visitRef = useRef(0);
  useLayoutEffect(
    () => () => {
      visitRef.current += 1;
    },
    []
  );

  /**
   * Create the session, upload the files, then hand the prompt (with them) to
   * its page. When the user left meanwhile, send it from here and let them be.
   */
  const start = async (prompt: PendingPrompt, parts: FileUIPart[]) => {
    const visit = visitRef.current;
    chat.showDraft(null);
    setSubmitting(true);
    setError(null);
    let created: AccountSession | undefined;
    try {
      created = await createSession(
        isDirector ? { kind: "director", autonomy: draftAutonomy } : { workspace: workspace! }
      );
      const attachments = await uploadFiles(created.id, parts);
      if (visitRef.current !== visit) {
        await sessionsApi.startRun(created.id, {
          message: prompt.text,
          messageId: prompt.messageId,
          agentId: prompt.agentId,
          attachments: attachments.map((file) => file.id),
        });
        void refreshSessions();
        return;
      }
      chat.showDraft({ ...prompt, attachments });
      queuePrompt(created.id, { ...prompt, attachments, files: parts, session: created });
      setDraftAutonomy(DEFAULT_SESSION_AUTONOMY);
      router.push(sessionHref(created.id));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to create session");
      chat.showDraft(null);
      setSubmitting(false);
      // The message is back in the box, and the next try starts a session of its own.
      if (created) void discardEmpty(created.id);
      throw err;
    }
  };

  /** Delete a session whose first message didn't go out, unless it did and only the answer was lost. */
  const discardEmpty = async (id: string) => {
    try {
      const { messages, activeRun } = await sessionsApi.get(id);
      if (!messages.length && !activeRun) await deleteSession(id);
    } catch {
      // Out of reach: it stays in the list.
    }
  };

  /** Rejects when the message didn't go out. `now`: to the agent that is replying, if one is. */
  const send = async (text: string, parts: FileUIPart[], now = false) => {
    const trimmed = text.trim();
    if ((!trimmed && parts.length === 0) || !ready || (isDirector && parts.length > 0)) {
      throw new Error("The composer isn't ready to send");
    }
    const prompt: PendingPrompt = {
      text: trimmed,
      messageId: newMessageId(),
      agentId: isDirector ? undefined : agentId,
    };
    if (draft) return start(prompt, parts);

    // Upload first: the run is started with the files' ids. A failed upload
    // starts nothing.
    setSubmitting(true);
    let attachments: FileAttachment[];
    try {
      attachments = await uploadFiles(chatId, parts);
    } catch (err) {
      setSubmitting(false);
      setError(err instanceof Error ? err.message : "Failed to upload a file");
      throw err;
    }
    const sent = await chat.startTurn(chatId, { ...prompt, attachments }, now);
    if (!sent) throw new Error("The run didn't start");
  };

  /**
   * Send what the composer holds. Throwing keeps its files: `PromptInput` only
   * clears them when the promise resolves.
   */
  const sendInput = async (text: string, parts: FileUIPart[], now: boolean) => {
    if (!ready) throw new Error("The composer isn't ready to send");
    setInput("");
    try {
      await send(text, parts, now);
    } catch (err) {
      setInput(text.trim());
      throw err;
    }
  };

  /** Send a confirmation card's reply without touching a draft in the composer. */
  const confirm = (reply: string) => {
    void send(reply, []).catch((err) => {
      setError(err instanceof Error ? err.message : "Failed to send the confirmation");
    });
  };

  if (loadState === "not-found" || loadState === "error") {
    return <SessionUnavailable failure={loadState} onRetry={chat.retry} />;
  }

  const messages = session?.messages ?? [];
  const waiting = session?.activeRun?.waiting;
  const working = !!session?.activeRun;
  const queued = session?.queued ?? [];

  return (
    <WorkspaceScope workspace={workspace}>
      <main className="flex min-w-0 flex-1 flex-col">
        <ChatHeader
          agent={readOnly ? transcriptAgent(session?.agent) : agent}
          chat={chat}
          kind={kind}
          onTogglePanel={togglePanel}
          title={draft ? "New session" : chat.title}
        />
        <ChatBanners chat={chat} />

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
                  isDirector
                    ? "Ask about any workspace you can open. The director acts as you, with your own access, and has no files or shell."
                    : agent
                      ? `Ask anything — ${agent.name} replies.`
                      : "Ask anything — replies come from a manager agent running in a worker."
                }
                icon={<SparklesIcon className="size-10" />}
                title={
                  isDirector
                    ? `Talk to ${director?.name ?? "your director"}`
                    : "How can I help you today?"
                }
              />
            ) : (
              <ConversationMessages
                // The reply ends before its run settles; until then a click would be lost.
                canRegenerate={!readOnly && !isDirector && status === "ready"}
                director={isDirector}
                messages={messages}
                onConfirm={readOnly || (isDirector && !ready) ? undefined : confirm}
                onRegenerate={() => void chat.regenerate(agentId)}
              />
            )}

            {waiting ? (
              <WaitingNotice>{waiting}</WaitingNotice>
            ) : (
              status === "submitted" && (
                <Message from="assistant">
                  <MessageContent>
                    <Shimmer duration={1.5}>Thinking...</Shimmer>
                  </MessageContent>
                </Message>
              )
            )}

            {!chat.connected && loadState === "ready" && (
              <p className="text-center text-muted-foreground text-sm" role="status">
                Reconnecting…
              </p>
            )}

            {chat.error && (
              <p className="text-center text-destructive text-sm" role="alert">
                {chat.error}
              </p>
            )}
          </ConversationContent>
          <ConversationScrollButton />
        </Conversation>

        <div className="mx-auto w-full max-w-3xl shrink-0 space-y-3 px-4 pb-4">
          {readOnly ? (
            <div className="rounded-lg border border-dashed px-3 py-2.5 text-center text-muted-foreground text-xs">
              {kind === "workflow"
                ? "This workflow runs as another member: only they can write here."
                : "This subagent transcript is read-only."}{" "}
              {meta?.parent && (
                <Link
                  className="font-medium text-foreground underline-offset-4 hover:underline"
                  href={sessionHref(meta.parent.sessionId)}
                >
                  Return to the manager session
                </Link>
              )}
            </div>
          ) : (
            <>
              {isDirector && <DirectorIssue director={director} />}
              <QueuedMessages
                busy={chat.queueBusy}
                onSendNow={(messageId) => void chat.sendQueued([messageId])}
                onWithdraw={(messageId) => void chat.withdrawQueued(messageId)}
                queued={queued}
                working={working}
              />
              <ChatComposer
                attachments={[files, setFiles]}
                agentSelect={
                  // No agents to pick from before a workspace is.
                  (!draft || workspace) && (
                    <AgentSelect
                      agent={agent}
                      disabled={draft && submitting}
                      managers={options?.managers ?? null}
                      onSelect={(id) => setPicked({ workspace, agentId: id })}
                    />
                  )
                }
                director={
                  isDirector
                    ? {
                        autonomy: draft ? draftAutonomy : chat.autonomy,
                        onAutonomyChange: draft
                          ? setDraftAutonomy
                          : (next) => void chat.changeAutonomy(next),
                        savingAutonomy: chat.savingAutonomy || (draft && submitting),
                      }
                    : null
                }
                files={options?.files}
                hasQueued={queued.length > 0}
                onChange={setInput}
                onError={setError}
                onSend={sendInput}
                onSendQueued={() =>
                  void chat.sendQueued(queued.filter((m) => !m.steering).map((m) => m.messageId))
                }
                onStop={chat.stop}
                ready={ready}
                status={status}
                textareaRef={textareaRef}
                value={input}
                workspaceSelect={
                  <WorkspaceSelect
                    className="min-w-0 max-w-1/2 shrink"
                    director
                    disabled={!draft || submitting}
                    name={meta?.workspace?.name}
                    onChange={setChoice}
                    value={isDirector ? DIRECTOR : workspace}
                  />
                }
              />
            </>
          )}
          {!isDirector && (noManagers || (optionsError && !options)) ? (
            <p className="text-center text-muted-foreground text-xs" role="status">
              {noManagers
                ? "There is no manager agent that can run. "
                : `Couldn't load the agents (${optionsError}). `}
              <Link
                className="font-medium text-foreground underline-offset-4 hover:underline"
                href={workspaceHref(workspace!, "/agents")}
              >
                {noManagers ? "Set one up in Agents" : "Open Agents"}
              </Link>
            </p>
          ) : (
            <p className="text-center text-muted-foreground text-xs">
              {working && !readOnly && !isDirector && !mobileApp() ? (
                <SendWhileWorkingHint />
              ) : (
                "Agents can make mistakes. Check important information."
              )}
            </p>
          )}
        </div>
      </main>

      {!isDirector && (
        <AgentPanel
          agent={session?.agent ?? null}
          collapsed={panelCollapsed}
          onCancelSubagent={readOnly ? undefined : chat.cancelSubagent}
          onClose={() => setPanelOpen(false)}
          onCreatePullRequest={readOnly ? undefined : chat.pullRequests.create}
          onMergePullRequest={readOnly ? undefined : chat.pullRequests.merge}
          onStopAll={readOnly ? undefined : chat.stopAll}
          open={panelOpen}
          pullBusy={chat.pullRequests.busy}
          pullNotes={chat.pullRequests.notes}
          repositories={chat.repositories}
          runs={session?.runs ?? []}
          stopping={chat.stoppingAll}
          subagents={session?.subagents ?? []}
          waitingForSubagents={chat.waitingForSubagents}
        />
      )}
    </WorkspaceScope>
  );
}

/** Who wrote a transcript: the agent that ran, not one that could reply. `undefined` until it starts. */
const transcriptAgent = (agent: AgentSession | null | undefined) =>
  agent
    ? {
        name: agent.manager.name,
        runtimes: [{ runtime: agent.manager.runtime ?? "", model: agent.manager.model }],
      }
    : undefined;

/**
 * The director's name, and whether it can run. A failure is cosmetic: the
 * session shows without them.
 */
function useDirector(wanted: boolean): DirectorAgent | null {
  const [director, setDirector] = useState<DirectorAgent | null>(null);
  useEffect(() => {
    if (wanted) directorApi.get().then(setDirector, () => {});
  }, [wanted]);
  return director;
}

/** The page of a session that isn't there (for this user), or didn't load. */
function SessionUnavailable({
  failure,
  onRetry,
}: {
  failure: "not-found" | "error";
  onRetry: () => void;
}) {
  return (
    <main className="flex min-w-0 flex-1 flex-col">
      <PageHeader title="Session" />
      <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
        <p className="font-medium">
          {failure === "not-found" ? "Session not found" : "Couldn't load this session"}
        </p>
        <p className="text-muted-foreground text-sm">
          {failure === "not-found"
            ? "It may have been deleted, or you can no longer open its workspace."
            : "Check that the API is reachable and try again."}
        </p>
        {failure === "error" && (
          <Button onClick={onRetry} variant="outline">
            Try again
          </Button>
        )}
        <Link className={buttonVariants({ variant: "outline" })} href={sessionsHref}>
          Start a new session
        </Link>
      </div>
    </main>
  );
}
