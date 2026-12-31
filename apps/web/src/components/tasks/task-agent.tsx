// The task page's Agent tab (docs/task-sessions.md): the conversation of the
// manager working on the task, live, like a session's page. Members follow
// it, write to the manager, stop it, or start one when the task has none.
import {
  ArrowUpIcon,
  ChevronDownIcon,
  ExternalLinkIcon,
  RotateCcwIcon,
  SquareIcon,
  WorkflowIcon,
  XIcon,
} from "lucide-react";
import Link from "@/lib/link";
import { mobileApp } from "@/lib/mobile";
import { type FormEvent, useCallback, useRef, useState } from "react";

import {
  Conversation,
  ConversationContent,
  ConversationScrollButton,
} from "@/components/ai-elements/conversation";
import { Message, MessageContent } from "@/components/ai-elements/message";
import { WaitingNotice } from "@/components/chat/waiting-notice";
import { Shimmer } from "@/components/ai-elements/shimmer";
import { useCurrentUser } from "@/components/auth/current-user-provider";
import { ConversationMessages } from "@/components/chat/conversation-messages";
import { isSendNow, QueuedMessages, SendWhileWorkingHint } from "@/components/chat/queued-messages";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { sessionsApi } from "@/lib/sessions/client";
import { useLiveSession } from "@/lib/sessions/use-live-session";
import { tasksApi } from "@/lib/tasks/client";
import { cn } from "@/lib/utils";
import { sessionHref, workspaceHref } from "@/lib/workspaces/links";
import { useWorkspaceSlug } from "@/lib/workspaces/use-workspace";
import type { AgentDefinition } from "@apex/protocol/agents";
import {
  isTerminalRunStatus,
  type SessionEventEnvelope,
  type Subagent,
} from "@apex/protocol/sessions";
import type {
  StartTaskSessionResponse,
  Task,
  TaskSession,
  TaskSessionState,
} from "@apex/protocol/tasks";

import { AgentAvatar, messageOf } from "./task-meta";
import { TASK_SESSION_META, TaskSessionIcon } from "./task-session-meta";

/** Platform tools whose calls change the task page: re-read it when one returns. */
const TASK_TOOLS = new Set(["update_task", "comment_on_task", "create_task", "spawn_subagents"]);

const newMessageId = () => `msg-${crypto.randomUUID()}`;

/** An agent whose configuration leaves it unable to run. */
const cannotRun = (agent: AgentDefinition) => agent.issues.some((i) => i.level === "error");

/** The managers that can run, default first, then by name. */
function runnableManagers(agents: AgentDefinition[] | null) {
  return (agents ?? [])
    .filter((a) => a.role === "manager" && !cannotRun(a))
    .sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || a.name.localeCompare(b.name));
}

/** The manager a start or a message goes to: the session's last one, else your default. */
function managerFor(agents: AgentDefinition[] | null, fallback: string | null) {
  const managers = runnableManagers(agents);
  return managers.find((m) => m.id === fallback) ?? managers[0] ?? null;
}

export function TaskAgent({
  task,
  session,
  agents,
  assigneeName,
  onStarted,
  onChanged,
}: {
  task: Task;
  /** The task's session, or `null` while no manager was started on it. */
  session: TaskSession | null;
  /** Your agents (a task runs its assignee's); `null` while loading. */
  agents: AgentDefinition[] | null;
  /** The assignee's name, when it is someone else. */
  assigneeName: string | null;
  /** A manager was started: the task, its new activity entries and its session. */
  onStarted: (result: StartTaskSessionResponse) => void;
  /** The manager did something the rest of the page shows: read the task again. */
  onChanged: () => void;
}) {
  const { user } = useCurrentUser();
  /** Only the assignee starts and talks to the task's manager (docs/user-ownership.md §4). */
  const mine = task.assigneeId === user.id;
  if (!session) {
    if (task.assigneeId && !mine) {
      return <AssignedToSomeoneElse name={assigneeName} />;
    }
    return <StartManager agents={agents} onStarted={onStarted} task={task} />;
  }
  return (
    <LiveTaskSession
      agents={mine ? agents : null}
      assigneeName={mine ? null : assigneeName}
      canWrite={mine}
      key={session.id}
      onChanged={onChanged}
      onStarted={onStarted}
      session={session}
      task={task}
    />
  );
}

/** A task someone else is assigned: only they can start its manager. */
function AssignedToSomeoneElse({ name }: { name: string | null }) {
  return (
    <div className="rounded-xl border border-dashed p-5">
      <div className="flex items-start gap-3">
        <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-primary/10 text-primary">
          <WorkflowIcon className="size-4" />
        </span>
        <div className="min-w-0 flex-1">
          <p className="font-medium text-sm">No manager works on this task yet</p>
          <p className="mt-0.5 text-muted-foreground text-[13px] leading-5">
            It is assigned to {name ?? "someone else"}. Only the assignee can start a manager on
            it: one of their own agents, with their model secrets. Assign it to yourself to work
            on it with yours.
          </p>
        </div>
      </div>
    </div>
  );
}

/** A task no manager works on yet: pick one of yours, add a note, start it. */
function StartManager({
  task,
  agents,
  onStarted,
}: {
  task: Task;
  agents: AgentDefinition[] | null;
  onStarted: (result: StartTaskSessionResponse) => void;
}) {
  const workspace = useWorkspaceSlug();
  const managers = runnableManagers(agents);
  const [picked, setPicked] = useState<string | null>(null);
  const manager = managers.find((m) => m.id === picked) ?? managerFor(agents, null);
  /** Starting an unassigned task assigns it to you first. */
  const unassigned = !task.assigneeId;
  const [note, setNote] = useState("");
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const start = async (event?: FormEvent) => {
    event?.preventDefault();
    if (!manager || starting) return;
    setStarting(true);
    setError(null);
    try {
      onStarted(
        await tasksApi.startSession(task.id, {
          agentId: manager.id,
          ...(note.trim() && { message: note.trim() }),
        })
      );
    } catch (err) {
      setError(messageOf(err, "Could not start the manager."));
      setStarting(false);
    }
  };

  return (
    <form className="rounded-xl border border-dashed p-5" onSubmit={start}>
      <div className="flex items-start gap-3">
        <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-primary/10 text-primary">
          <WorkflowIcon className="size-4" />
        </span>
        <div className="min-w-0 flex-1">
          <p className="font-medium text-sm">No manager works on this task yet</p>
          <p className="mt-0.5 text-muted-foreground text-[13px] leading-5">
            Start one of your managers here{unassigned ? ": the task is assigned to you first" : ""}.
            It gets the task, works on it with your model secrets in a conversation that belongs
            to this task, and updates it as it goes. Everyone in the workspace can follow along;
            only you, its assignee, can write to it.
          </p>
        </div>
      </div>
      {agents !== null && managers.length === 0 ? (
        <p className="mt-4 text-muted-foreground text-sm">
          You have no manager agent that can run.{" "}
          <Link
            className="font-medium text-foreground underline-offset-4 hover:underline"
            href={workspaceHref(workspace, "/agents")}
          >
            Set one up in Agents
          </Link>
          .
        </p>
      ) : (
        <>
          <Textarea
            aria-label="Note for the manager"
            className="mt-4 max-h-60 min-h-16 resize-none text-sm"
            maxLength={10_000}
            onChange={(e) => setNote(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                e.preventDefault();
                void start();
              }
            }}
            placeholder="Anything to add besides the task? (optional)"
            value={note}
          />
          {error && <p className="mt-2 text-destructive text-xs">{error}</p>}
          <div className="mt-3 flex items-center gap-2">
            <ManagerMenu managers={managers} onPick={setPicked} value={manager} />
            <Button className="ml-auto" disabled={!manager || starting} size="sm" type="submit">
              {starting && <Spinner className="size-3.5" />}
              {unassigned ? "Assign to me and start" : "Start"} {manager?.name ?? "a manager"}
            </Button>
          </div>
        </>
      )}
    </form>
  );
}

function ManagerMenu({
  managers,
  value,
  onPick,
}: {
  managers: AgentDefinition[];
  value: AgentDefinition | null;
  onPick: (id: string) => void;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={<Button aria-label="Manager" size="sm" type="button" variant="outline" />}
      >
        <AgentAvatar agent={value} size="xs" />
        <span className="max-w-40 truncate">{value?.name ?? "Pick a manager"}</span>
        <ChevronDownIcon className="size-3.5 text-muted-foreground" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-56">
        <DropdownMenuRadioGroup onValueChange={(id: string) => onPick(id)} value={value?.id ?? ""}>
          <DropdownMenuLabel>Managers</DropdownMenuLabel>
          {managers.map((m) => (
            <DropdownMenuRadioItem className="gap-2" closeOnClick key={m.id} value={m.id}>
              <AgentAvatar agent={m} size="xs" />
              <span className="truncate">{m.name}</span>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** The task's session, live: its conversation, subagents and a composer. */
function LiveTaskSession({
  task,
  session,
  agents,
  assigneeName,
  canWrite,
  onStarted,
  onChanged,
}: {
  task: Task;
  session: TaskSession;
  /** Your agents when you are the assignee; `null` otherwise. */
  agents: AgentDefinition[] | null;
  /** The assignee's name, when it is someone else. */
  assigneeName: string | null;
  /** You are the assignee: you can write, stop and hand over again. */
  canWrite: boolean;
  onStarted: (result: StartTaskSessionResponse) => void;
  onChanged: () => void;
}) {
  const [input, setInput] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [busy, setBusy] = useState<"stop" | "restart" | null>(null);
  /** The queued message a request is in flight for. */
  const [queueBusy, setQueueBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(session.error ?? null);
  /** The failed run `error` is about, if it is: a later run that ends well takes it back. */
  const runErrorRef = useRef(error);
  /**
   * How the last run ended, from the stream, until the task's copy catches
   * up: it counts only while `session` is still the copy it was seen with.
   */
  const [ended, setEnded] = useState<{ state: TaskSessionState; seenWith: TaskSession } | null>(
    null
  );

  /** Runs that ended: the answer to the request that started one can come after its last event. */
  const finishedRunsRef = useRef(new Set<string>());

  const onEvent = useCallback(
    (event: SessionEventEnvelope) => {
      // The manager changes the task (status, comments, subagents) as it
      // works, and a turn ending moves the badge: read the task again.
      if (event.type === "run-updated") {
        const status = event.run.status;
        if (isTerminalRunStatus(status)) finishedRunsRef.current.add(event.run.id);
        setEnded(isTerminalRunStatus(status) ? { state: status, seenWith: session } : null);
        if (status === "failed") {
          runErrorRef.current = event.run.error ?? "The manager's run failed.";
          setError(runErrorRef.current);
        } else if (isTerminalRunStatus(status)) {
          const previous = runErrorRef.current;
          runErrorRef.current = null;
          setError((shown) => (shown === previous ? null : shown));
        }
        onChanged();
      } else if (
        event.type === "tool-updated" &&
        event.tool.state === "output-available" &&
        TASK_TOOLS.has(event.tool.name.replace(/^mcp__apex__/, ""))
      ) {
        onChanged();
      } else if (event.type === "subagent-updated" && isTerminalRunStatus(event.subagent.status)) {
        onChanged();
      }
    },
    [onChanged, session]
  );
  const live = useLiveSession(session.id, onEvent);
  const state = live.session;
  const activeRun = state?.activeRun ?? null;
  const messages = state?.messages ?? [];
  const lastMessage = messages.at(-1);
  const working = !!activeRun || submitting;
  /** Messages written while the manager works. */
  const queued = state?.queued ?? [];
  const activeSubagents = (state?.subagents ?? []).filter(
    (s) => s.status === "queued" || s.status === "running"
  );

  // The live run decides while one is in progress; between runs, subagents
  // still working mean it waits, else the run that just ended or the task's
  // copy (re-read when a run ends) says how the last one went.
  const settled =
    session.state === "queued" || session.state === "running" ? "completed" : session.state;
  const shown: TaskSessionState = activeRun
    ? activeRun.status === "queued"
      ? "queued"
      : "running"
    : activeSubagents.length
      ? "waiting"
      : ended?.seenWith === session
        ? ended.state
        : settled;
  const managerId = activeRun?.agentId ?? state?.agentId ?? session.agentId;
  const current = agents?.find((a) => a.id === managerId) ?? null;
  const next = canWrite ? managerFor(agents, state?.agentId ?? session.agentId) : null;

  const sendText = async (text: string, { keepDraft = false, now = false } = {}) => {
    // While the manager works the message waits in the session's queue, or
    // goes to the manager (`now`); `submitting` keeps a double Enter from
    // sending it twice.
    if (!text || submitting || live.loadState !== "ready") return;
    const id = newMessageId();
    if (!keepDraft) setInput("");
    setError(null);
    setSubmitting(true);
    try {
      const result = await sessionsApi.startRun(session.id, {
        message: text,
        messageId: id,
        ...(next && { agentId: next.id }),
        ...(now && { steer: true }),
      });
      if (result.run) {
        const run = result.run;
        // Show the message straight away rather than waiting for its own
        // event; `message-added` replaces it by id. A queued message arrives
        // in the queue instead, which the `queue-updated` event carries.
        live.setSession(
          (prev) =>
            prev && {
              ...prev,
              messages: prev.messages.some((m) => m.id === id)
                ? prev.messages
                : [
                    ...prev.messages,
                    { id, role: "user", sentAt: new Date().toISOString(), versions: [text] },
                  ],
              ...(!prev.activeRun && !finishedRunsRef.current.has(run.id) && { activeRun: run }),
            }
        );
      }
    } catch (err) {
      if (!keepDraft) setInput(text);
      setError(messageOf(err, "Could not send the message."));
    } finally {
      setSubmitting(false);
    }
  };

  const send = async (event?: FormEvent) => {
    event?.preventDefault();
    await sendText(input.trim());
  };

  /** Send to the manager while it replies: what is written, else what waits for the reply to end. */
  const sendNow = async () => {
    if (input.trim()) await sendText(input.trim(), { now: true });
    else if (activeRun) await sendQueued(queued.filter((m) => !m.steering).map((m) => m.messageId));
  };

  /** Send a confirmation card's reply without touching a draft in the composer. */
  const confirm = (reply: string) => {
    void sendText(reply, { keepDraft: true });
  };

  const regenerate = async () => {
    if (working) return;
    setError(null);
    setSubmitting(true);
    try {
      await sessionsApi.startRun(session.id, {
        regenerate: true,
        ...(next && { agentId: next.id }),
      });
    } catch (err) {
      setError(messageOf(err, "Could not regenerate the reply."));
    } finally {
      setSubmitting(false);
    }
  };

  /** Stop the manager's run and every subagent it started; no wake-up follows. */
  const stop = async () => {
    setBusy("stop");
    setError(null);
    try {
      await sessionsApi.stop(session.id);
      onChanged();
    } catch (err) {
      setError(messageOf(err, "Could not stop the manager."));
    } finally {
      setBusy(null);
    }
  };

  /** Take a message back out of the queue before its turn starts. */
  const withdraw = async (messageId: string) => {
    setQueueBusy(messageId);
    setError(null);
    try {
      await sessionsApi.withdrawQueued(session.id, messageId);
    } catch (err) {
      setError(messageOf(err, "Could not take the message back."));
    } finally {
      setQueueBusy(null);
    }
  };

  /** Give queued messages to the manager that is replying, in this order. */
  const sendQueued = async (messageIds: string[]) => {
    setError(null);
    try {
      for (const messageId of messageIds) {
        setQueueBusy(messageId);
        await sessionsApi.sendQueued(session.id, messageId);
      }
    } catch (err) {
      setError(messageOf(err, "Could not send the message."));
    } finally {
      setQueueBusy(null);
    }
  };

  /** Hand the task (as it is now) to the manager again. */
  const restart = async () => {
    setBusy("restart");
    setError(null);
    try {
      onStarted(
        await tasksApi.startSession(task.id, next ? { agentId: next.id } : {})
      );
    } catch (err) {
      setError(messageOf(err, "Could not start the manager again."));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <TaskSessionIcon state={shown} />
        <span className="font-medium">{TASK_SESSION_META[shown].label}</span>
        {current && (
          <span className="flex items-center gap-1.5 text-muted-foreground">
            <span>·</span>
            <AgentAvatar agent={current} size="xs" />
            {current.name}
          </span>
        )}
        {state?.agent?.manager.step && activeRun && (
          <span className="min-w-0 truncate text-muted-foreground text-xs">
            · {state.agent.manager.step}
          </span>
        )}
        <div className="ml-auto flex items-center gap-1">
          {canWrite && (activeRun || activeSubagents.length > 0) && (
            <Button
              disabled={busy !== null}
              onClick={() => void stop()}
              size="sm"
              title="Stop the manager and every subagent it started"
              variant="outline"
            >
              {busy === "stop" ? <Spinner className="size-3.5" /> : <SquareIcon className="size-3.5" />}
              Stop
            </Button>
          )}
          {canWrite && !activeRun && activeSubagents.length === 0 && live.loadState === "ready" && (
            <Button
              disabled={busy !== null || !next}
              onClick={() => void restart()}
              size="sm"
              title="Send the task, as it is now, to the manager again"
              variant="ghost"
            >
              {busy === "restart" ? (
                <Spinner className="size-3.5" />
              ) : (
                <RotateCcwIcon className="size-3.5" />
              )}
              Hand over again
            </Button>
          )}
          <Link
            aria-label="Open the conversation on its own page"
            className="inline-flex h-8 items-center gap-1.5 rounded-md px-2.5 text-muted-foreground text-xs hover:bg-muted hover:text-foreground"
            href={sessionHref(session.id)}
            title="Open the conversation on its own page: repositories and pull requests"
          >
            <ExternalLinkIcon className="size-3.5" />
            Full view
          </Link>
        </div>
      </div>

      <Conversation className="h-[min(65vh,42rem)] min-h-72 flex-none rounded-xl border bg-background">
        <ConversationContent className="gap-6 px-4 py-5">
          {live.loadState === "loading" || !state ? (
            live.loadState === "not-found" || live.loadState === "error" ? (
              <p className="py-10 text-center text-muted-foreground text-sm">
                {live.loadState === "not-found"
                  ? "This conversation no longer exists."
                  : "Couldn't load the conversation."}{" "}
                <button
                  className="font-medium text-foreground underline-offset-4 hover:underline"
                  onClick={live.reload}
                  type="button"
                >
                  Try again
                </button>
              </p>
            ) : (
              <div className="flex min-h-48 items-center justify-center">
                <Shimmer duration={1.5}>Loading the conversation…</Shimmer>
              </div>
            )
          ) : (
            <ConversationMessages
              canRegenerate={canWrite && !working}
              messages={messages}
              onConfirm={canWrite ? confirm : undefined}
              onRegenerate={() => void regenerate()}
            />
          )}
          {activeRun?.waiting ? (
            <WaitingNotice>{activeRun.waiting}</WaitingNotice>
          ) : (
            working &&
            lastMessage?.role !== "assistant" && (
              <Message from="assistant">
                <MessageContent>
                  <Shimmer duration={1.5}>
                    {activeRun?.status === "queued" ? "Waiting for a worker…" : "Thinking…"}
                  </Shimmer>
                </MessageContent>
              </Message>
            )
          )}
          {!live.connected && live.loadState === "ready" && (
            <p className="text-center text-muted-foreground text-xs" role="status">
              Reconnecting…
            </p>
          )}
        </ConversationContent>
        <ConversationScrollButton />
      </Conversation>

      {(state?.subagents.length ?? 0) > 0 && (
        <SubagentList
          onCancel={
            canWrite
              ? (id) => {
                  sessionsApi.cancelSubagent(session.id, id).catch((err) => {
                    setError(messageOf(err, "Could not cancel the subagent."));
                  });
                }
              : undefined
          }
          subagents={state!.subagents}
        />
      )}

      {error && (
        <div
          className="flex items-center gap-2 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-destructive text-xs"
          role="alert"
        >
          <span className="min-w-0 flex-1">{error}</span>
          <Button aria-label="Dismiss" onClick={() => setError(null)} size="icon-xs" variant="ghost">
            <XIcon />
          </Button>
        </div>
      )}

      <QueuedMessages
        busy={queueBusy}
        onSendNow={canWrite ? (messageId) => void sendQueued([messageId]) : undefined}
        onWithdraw={canWrite ? (messageId) => void withdraw(messageId) : undefined}
        queued={queued}
        working={!!activeRun}
      />

      {!canWrite ? (
        <p className="rounded-lg border border-dashed px-3 py-2.5 text-muted-foreground text-xs">
          {assigneeName ?? "The assignee"} works on this task with their own manager. Only the
          assignee can write to it; assign the task to yourself to take it over.
        </p>
      ) : (
      <form
        className="rounded-lg border bg-card/60 transition-[border-color,box-shadow] focus-within:border-ring focus-within:ring-3 focus-within:ring-ring/30"
        onSubmit={send}
      >
        <Textarea
          aria-label={`Message ${next?.name ?? "the manager"}`}
          className="max-h-60 min-h-14 resize-none border-0 bg-transparent px-3 py-2.5 text-sm shadow-none focus-visible:ring-0 dark:bg-transparent"
          onChange={(e) => setInput(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (isSendNow(e)) {
              e.preventDefault();
              void sendNow();
            } else if (e.key === "Enter" && !e.shiftKey && !mobileApp() && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void send();
            }
          }}
          placeholder={
            working
              ? `Message ${next?.name ?? "the manager"} — it waits until the reply ends…`
              : `Message ${next?.name ?? "the manager"} about this task…`
          }
          value={input}
        />
        <div className="flex items-center gap-2 px-2 pb-2">
          {/* A phone's keyboard has no Shift+Enter: there Enter is a new line, and the button sends. */}
          {!mobileApp() && (
            <span className="px-1 text-[11px] text-muted-foreground">
              {activeRun ? (
                <SendWhileWorkingHint />
              ) : (
                <>
                  <kbd className="font-mono">Enter</kbd> to send · <kbd className="font-mono">Shift Enter</kbd> for a new
                  line
                </>
              )}
            </span>
          )}
          <div className="ml-auto flex items-center gap-1.5">
            {working && (
              <Button
                aria-label="Stop"
                disabled={!activeRun}
                onClick={() => {
                  if (!activeRun) return;
                  sessionsApi.cancelRun(activeRun.id).catch((err) => {
                    setError(messageOf(err, "Could not stop the reply."));
                  });
                }}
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
            <Button
              aria-label="Send"
              disabled={!input.trim() || live.loadState !== "ready" || !next || submitting}
              size="icon-sm"
              type="submit"
            >
              <ArrowUpIcon className="size-4" />
            </Button>
          </div>
        </div>
      </form>
      )}
    </div>
  );
}

/** The subagents the task's manager started, with their transcripts. */
function SubagentList({
  subagents,
  onCancel,
}: {
  subagents: Subagent[];
  /** Cancel one; omitted when you can't (you aren't the task's assignee). */
  onCancel?: (id: string) => void;
}) {
  const done = subagents.filter((s) => s.status !== "queued" && s.status !== "running").length;
  return (
    <section aria-label="Subagents" className="rounded-xl border">
      <header className="flex h-9 items-center gap-2 border-b px-3 text-xs">
        <span className="font-medium">Subagents</span>
        <span className="text-muted-foreground tabular-nums">
          {done}/{subagents.length}
        </span>
      </header>
      <ul className="divide-y">
        {subagents.map((subagent) => {
          const active = subagent.status === "queued" || subagent.status === "running";
          return (
            <li className="flex min-w-0 items-center gap-2 px-3 py-2 text-[13px]" key={subagent.id}>
              <TaskSessionIcon state={subagent.status} />
              <Link
                className="min-w-0 truncate font-medium underline-offset-4 hover:underline"
                href={sessionHref(subagent.sessionId)}
              >
                {subagent.title}
              </Link>
              <span className="shrink-0 text-muted-foreground text-xs">{subagent.agentName}</span>
              <span
                className={cn(
                  "ml-auto min-w-0 truncate text-muted-foreground text-xs",
                  subagent.error && "text-destructive"
                )}
              >
                {subagent.error ?? (active ? subagent.step : "")}
              </span>
              {active && onCancel && (
                <Button
                  aria-label={`Cancel ${subagent.title}`}
                  onClick={() => onCancel(subagent.id)}
                  size="icon-xs"
                  title="Cancel this subagent"
                  variant="ghost"
                >
                  <XIcon />
                </Button>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
