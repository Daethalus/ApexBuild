// How a conversation's messages render, shared by the session page
// (`ChatScreen`) and a task's page, which shows the conversation of the
// manager working on the task (docs/task-sessions.md).
import {
  BotIcon,
  CheckIcon,
  ChevronDownIcon,
  CircleCheckIcon,
  CircleDashedIcon,
  CircleSlashIcon,
  CircleXIcon,
  ClipboardListIcon,
  CopyIcon,
  LoaderCircleIcon,
  RefreshCcwIcon,
} from "lucide-react";
import Link from "@/lib/link";
import { memo, useState } from "react";

import {
  Message,
  MessageAction,
  MessageActions,
  MessageContent,
  MessageResponse,
  MessageToolbar,
} from "@/components/ai-elements/message";
import {
  Reasoning,
  ReasoningContent,
  ReasoningTrigger,
} from "@/components/ai-elements/reasoning";
import {
  Source,
  Sources,
  SourcesContent,
  SourcesTrigger,
} from "@/components/ai-elements/sources";
import {
  Tool,
  ToolContent,
  ToolDuration,
  ToolHeader,
  ToolInput,
  ToolOutput,
} from "@/components/ai-elements/tool";
import { Badge } from "@/components/ui/badge";
import { blocksOf } from "@/lib/sessions/reducer";
import { useStable } from "@/lib/use-stable";
import { sessionHref } from "@/lib/workspaces/links";
import { confirmedCodes } from "@apex/protocol/director";
import type {
  ChatBlock,
  ChatMessage,
  RunStatus,
  SubagentReport,
} from "@apex/protocol/sessions";

import { MessageAttachments } from "./attachments";
import { EarlierMessages, KeepPlace, useEarlierMessages } from "./earlier-messages";
import { useNow } from "./elapsed";
import { MessageClock, MessageTime } from "./message-time";
import { hasPlatformSummary, isSendFile, PlatformTool, SendFileTool } from "./platform-tool";
import { confirmationRequestOf, ToolConfirmationCard } from "./tool-confirmation";

/**
 * A conversation's messages, in order: people's, the platform's and the
 * agent's replies. This renders on every key in the composer and every word
 * that streams in, so each message and segment is memoized: the reducer keeps
 * those that didn't change, and what else they get must stay the same too.
 */
export function ConversationMessages({
  messages,
  canRegenerate,
  onRegenerate,
  onConfirm,
  director = false,
}: {
  messages: ChatMessage[];
  /** Offer "Regenerate" on the last reply. */
  canRegenerate: boolean;
  onRegenerate: () => void;
  /** Sends the reply that confirms a code; absent while the chat can't send. */
  onConfirm?: (reply: string) => void;
  /** The director replies, not a workspace's manager. */
  director?: boolean;
}) {
  const now = useNow(30_000);
  const regenerate = useStable(onRegenerate);
  const confirm = useStable((reply: string) => onConfirm?.(reply));
  const { hidden, first, skip, scrollRef, showMore } = useEarlierMessages(messages);

  // The codes the user confirmed after each message, for its confirmation
  // cards. Joined, so that the same codes are the same prop.
  const confirmedAfter: string[] = [];
  let later = "";
  for (let i = messages.length - 1; i >= 0; i--) {
    confirmedAfter[i] = later;
    const message = messages[i];
    const codes =
      message.role === "user" && !message.kind
        ? confirmedCodes(message.versions[0] ?? "")
        : null;
    if (codes) later = [later, ...codes].join(" ");
  }

  return (
    <MessageClock value={now}>
      <EarlierMessages hidden={hidden} onShowMore={showMore} scrollRef={scrollRef} />
      <KeepPlace hidden={hidden} scrollRef={scrollRef}>
        {messages.slice(first).map((message, i) => {
          if (message.role === "user") {
            switch (message.kind) {
              case "subagent-report":
                return <SubagentReportMessage key={message.id} message={message} />;
              case "task-assignment":
                return <TaskAssignmentMessage key={message.id} message={message} />;
              case "ci-failure":
                return <CiFailureMessage key={message.id} message={message} />;
              default:
                return <UserMessage key={message.id} message={message} />;
            }
          }
          const index = first + i;
          return (
            <AssistantMessage
              canRegenerate={canRegenerate && index === messages.length - 1}
              confirmed={confirmedAfter[index]}
              director={director}
              key={message.id}
              message={message}
              onConfirm={onConfirm && confirm}
              onRegenerate={regenerate}
              skip={i === 0 ? skip : 0}
            />
          );
        })}
      </KeepPlace>
    </MessageClock>
  );
}

const UserMessage = memo(function UserMessage({ message }: { message: ChatMessage }) {
  return (
    <Message className="relative" from="user">
      {message.attachments && message.attachments.length > 0 && (
        <MessageAttachments align="end" attachments={message.attachments} />
      )}
      {message.versions[0] && <MessageContent>{message.versions[0]}</MessageContent>}
      {/* In the gap below the message, so showing it moves nothing. */}
      <MessageTime className="absolute top-full right-0 pt-1" message={message} />
    </Message>
  );
});

/**
 * The brief a manager gets when a task is assigned to it or started
 * (docs/task-sessions.md): written by the platform, not typed by a person.
 */
const TaskAssignmentMessage = memo(function TaskAssignmentMessage({ message }: { message: ChatMessage }) {
  const text = message.versions[0] ?? "";
  // The brief is written for the manager ("assigned to you by Alice"); say it
  // for the people reading along (`taskAssignmentPrompt`).
  const head =
    /^\[Apex(?:Build|Agent)\] Task #(\d+)(?: of the workspace's board)? was (assigned to you|handed to you again|handed to you)(?: by (.+?))?(?:\. This message|, its assignee: )/.exec(
      text
    );
  const summary = head
    ? `Task #${head[1]} handed to the manager${head[2] === "handed to you again" ? " again" : ""}${head[3] ? ` by ${head[3]}` : ""}`
    : "The task was handed to the manager";
  const note = /\n\nNote[^\n]*:\n([\s\S]*?)\n\nget_task /.exec(text)?.[1];
  return (
    <div className="group/message rounded-xl border bg-muted/30 p-3 text-sm">
      <div className="flex items-center gap-2">
        <ClipboardListIcon className="size-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0 font-medium">{summary}</span>
        <MessageTime className="ml-auto" message={message} />
      </div>
      {note && (
        <p className="mt-2 whitespace-pre-wrap rounded-md bg-background px-2 py-1.5 text-[13px]">
          {note}
        </p>
      )}
      <ReceivedText text={text} />
    </div>
  );
});

const AssistantMessage = memo(function AssistantMessage({
  message,
  skip,
  canRegenerate,
  onRegenerate,
  confirmed,
  onConfirm,
  director,
}: {
  message: ChatMessage;
  /** Segments at its start that aren't mounted yet (`useEarlierMessages`). */
  skip: number;
  canRegenerate: boolean;
  onRegenerate: () => void;
  /** The codes confirmed after it, separated by spaces. */
  confirmed: string;
  onConfirm?: (reply: string) => void;
  director: boolean;
}) {
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(message.versions[0] ?? "");
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard may be unavailable (e.g. insecure context); nothing to do.
    }
  };

  // The reply's segments in the order the agent produced them: thinking,
  // tool calls and answer text interleaved. Replies written before blocks
  // existed only have the flat fields, which `blocksOf` arranges in that
  // order (all thinking, then the tools, then the text).
  const blocks = blocksOf(message).slice(skip);

  return (
    <Message from="assistant">
      <MessageContent className="w-full">
        {blocks.map((block, i) => (
          <ReplySegment
            block={block}
            confirmed={confirmed}
            director={director}
            isAnimating={!!message.streaming && i === blocks.length - 1}
            key={block.id}
            onConfirm={onConfirm}
          />
        ))}

        {message.sources && message.sources.length > 0 && (
          <Sources>
            <SourcesTrigger count={message.sources.length} />
            <SourcesContent>
              {message.sources.map((s) => (
                <Source href={s.href} key={s.href} title={s.title} />
              ))}
            </SourcesContent>
          </Sources>
        )}

        {message.attachments && message.attachments.length > 0 && (
          <MessageAttachments attachments={message.attachments} />
        )}
      </MessageContent>

      {!message.streaming && (
        <MessageToolbar className="mt-0">
          <MessageActions>
            <MessageAction label="Copy" onClick={copy} tooltip="Copy">
              {copied ? (
                <CheckIcon className="size-4" />
              ) : (
                <CopyIcon className="size-4" />
              )}
            </MessageAction>
            {canRegenerate && (
              <MessageAction
                label="Regenerate"
                onClick={onRegenerate}
                tooltip="Regenerate"
              >
                <RefreshCcwIcon className="size-4" />
              </MessageAction>
            )}
            <MessageTime className="ml-1" message={message} />
          </MessageActions>
        </MessageToolbar>
      )}
    </Message>
  );
});

/** One segment of an assistant reply, in the position it was produced. */
const ReplySegment = memo(function ReplySegment({
  block,
  isAnimating,
  confirmed,
  onConfirm,
  director,
}: {
  block: ChatBlock;
  isAnimating: boolean;
  confirmed: string;
  onConfirm?: (reply: string) => void;
  director: boolean;
}) {
  switch (block.type) {
    case "reasoning":
      return (
        <Reasoning duration={block.duration} isStreaming={block.streaming}>
          <ReasoningTrigger />
          <ReasoningContent>{block.text}</ReasoningContent>
        </Reasoning>
      );

    case "tool": {
      const request = confirmationRequestOf(block.output);
      if (request) {
        return (
          <ToolConfirmationCard
            confirmed={confirmed.split(" ").includes(request.code)}
            expiredText={`This confirmation expired. Ask the ${director ? "director" : "manager"} again if it is still needed.`}
            // What needs one: GitHub for the director, the knowledge base for a manager.
            heading={director ? "Confirm a GitHub call" : "Confirm a knowledge base change"}
            onConfirm={onConfirm}
            request={request}
          />
        );
      }
      return isSendFile(block.name) ? (
        <SendFileTool tool={block} />
      ) : hasPlatformSummary(block.name) ? (
        <PlatformTool tool={block} />
      ) : (
        <Tool>
          <ToolHeader state={block.state} type={`tool-${block.name}`} />
          <ToolContent>
            <ToolDuration durationMs={block.durationMs} />
            <ToolInput input={block.input} />
            <ToolOutput errorText={block.errorText} output={block.output} />
          </ToolContent>
        </Tool>
      );
    }

    case "text":
      return (
        <MessageResponse isAnimating={isAnimating}>{block.text}</MessageResponse>
      );
  }
});

/** A platform-written report of finished subagents, not a user message. */
const SubagentReportMessage = memo(function SubagentReportMessage({ message }: { message: ChatMessage }) {
  const report: SubagentReport | undefined = message.report;
  const n = report?.subagents.length ?? 0;
  // A failure reported before the rest of its batch finished.
  const early = report?.stillRunning ?? 0;
  const failed = report?.subagents.filter((s) => s.status === "failed").length ?? 0;
  return (
    <div className="group/message rounded-xl border bg-muted/30 p-3 text-sm">
      <div className="flex items-center gap-2">
        <BotIcon className="size-4 text-muted-foreground" />
        <span className="font-medium">
          {early
            ? failed === 1
              ? "1 subagent failed"
              : `${failed} subagents failed`
            : n === 1
              ? "1 subagent finished"
              : `${n} subagents finished`}
        </span>
        {early > 0 && (
          <span className="text-muted-foreground text-xs">
            {early === 1 ? "1 still running" : `${early} still running`}
          </span>
        )}
        {report && !report.continued && (
          <Badge variant="outline">Needs a reply</Badge>
        )}
        <MessageTime className="ml-auto" message={message} />
      </div>
      {report && n > 0 && (
        <ul className="mt-2 space-y-1">
          {report.subagents.map((subagent) => (
            <li className="flex min-w-0 items-center gap-2" key={subagent.id}>
              <ReportStatusIcon status={subagent.status} />
              <Link
                className="truncate underline-offset-4 hover:underline"
                href={sessionHref(subagent.sessionId)}
              >
                {subagent.title}
              </Link>
              <span className="shrink-0 text-muted-foreground text-xs">
                {subagent.agentName}
              </span>
              {subagent.error && (
                <span className="truncate text-destructive text-xs">{subagent.error}</span>
              )}
            </li>
          ))}
        </ul>
      )}
      {message.attachments && message.attachments.length > 0 && (
        <div className="mt-2">
          <p className="mb-1.5 text-muted-foreground text-xs">Files from subagents</p>
          <MessageAttachments attachments={message.attachments} />
        </div>
      )}
      {report?.note && (
        <p className="mt-2 rounded-md bg-background px-2 py-1.5 text-muted-foreground text-xs">
          {report.note}
        </p>
      )}
      <ReceivedText text={message.versions[0] ?? ""} />
    </div>
  );
});

/** GitHub Actions workflows that failed on what the session pushed, not a user message. */
const CiFailureMessage = memo(function CiFailureMessage({ message }: { message: ChatMessage }) {
  const { ci } = message;
  const n = ci?.failures.length ?? 0;
  return (
    <div className="group/message rounded-xl border bg-muted/30 p-3 text-sm">
      <div className="flex items-center gap-2">
        <CircleXIcon className="size-4 shrink-0 text-destructive" />
        <span className="font-medium">
          {n > 1 ? `${n} GitHub Actions workflows failed` : "A GitHub Actions workflow failed"}
        </span>
        {ci && !ci.continued && <Badge variant="outline">Needs a reply</Badge>}
        <MessageTime className="ml-auto" message={message} />
      </div>
      {ci && (
        <ul className="mt-2 space-y-1">
          {ci.failures.map((failure) => (
            <li className="flex min-w-0 items-center gap-2" key={failure.url}>
              <a
                className="shrink-0 underline-offset-4 hover:underline"
                href={failure.url}
                rel="noreferrer"
                target="_blank"
              >
                {failure.workflow}
              </a>
              <span className="truncate text-destructive text-xs">{failure.jobs.join(", ")}</span>
              <span className="ml-auto shrink-0 text-muted-foreground text-xs">
                {failure.repository} <code className="font-mono">{failure.sha.slice(0, 7)}</code>
              </span>
            </li>
          ))}
        </ul>
      )}
      {ci?.note && (
        <p className="mt-2 rounded-md bg-background px-2 py-1.5 text-muted-foreground text-xs">
          {ci.note}
        </p>
      )}
      <ReceivedText text={message.versions[0] ?? ""} />
    </div>
  );
});

/** The whole text of a platform message, folded. */
function ReceivedText({ text }: { text: string }) {
  return (
    <details className="group mt-2">
      <summary className="flex cursor-pointer items-center gap-1 text-muted-foreground text-xs hover:text-foreground">
        <ChevronDownIcon className="size-3.5 transition-transform group-open:rotate-180" />
        What the manager received
      </summary>
      <pre className="mt-1.5 overflow-x-auto whitespace-pre-wrap rounded-md bg-background p-2 text-[11px] text-muted-foreground">
        {text}
      </pre>
    </details>
  );
}

function ReportStatusIcon({ status }: { status: RunStatus }) {
  switch (status) {
    case "running":
      return <LoaderCircleIcon className="size-3.5 shrink-0 animate-spin text-sky-500" />;
    case "completed":
      return <CircleCheckIcon className="size-3.5 shrink-0 text-emerald-500" />;
    case "cancelled":
      return <CircleSlashIcon className="size-3.5 shrink-0 text-muted-foreground" />;
    case "failed":
      return <CircleXIcon className="size-3.5 shrink-0 text-destructive" />;
    default:
      return <CircleDashedIcon className="size-3.5 shrink-0 text-muted-foreground" />;
  }
}

