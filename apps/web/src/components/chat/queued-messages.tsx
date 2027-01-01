// The messages people wrote while the session was still working. Most wait
// above the composer, in the order they will start, and can be taken back or
// sent to the agent that is working until their turn comes. The others are on their way
// to that agent, which reads them between two steps of its reply.
import { ClockIcon, XIcon } from "lucide-react";
import type { KeyboardEvent, ReactNode } from "react";

import { Spinner } from "@/components/ui/spinner";
import type { QueuedMessage } from "@apex/protocol/sessions";

/** A short label for a queued message: its text, else the names of its files. */
const label = (message: QueuedMessage) =>
  message.text.trim() || message.attachments?.map((file) => file.name).join(", ") || "Files";

export function QueuedMessages({
  queued,
  working,
  onWithdraw,
  onSendNow,
  busy,
}: {
  queued: QueuedMessage[];
  /** An agent is replying: it can be sent the ones that wait. */
  working: boolean;
  /** Take a message back out of the queue. Absent: read-only. */
  onWithdraw?: (messageId: string) => void;
  /** Send a message to the agent now instead of after its reply. Absent: read-only. */
  onSendNow?: (messageId: string) => void;
  /** The message a request is in flight for. */
  busy?: string | null;
}) {
  const waiting = queued.filter((message) => !(message.steering && working));
  const sent = queued.filter((message) => message.steering && working);
  return (
    <>
      {sent.length > 0 && (
        <Messages
          hint="read at its next step"
          icon={<Spinner className="size-3.5 shrink-0" />}
          title="Sent to the agent"
        >
          {sent.map((message) => (
            <Chip key={message.messageId} message={message} />
          ))}
        </Messages>
      )}
      {waiting.length > 0 && (
        <Messages
          hint={`${waiting.length === 1 ? "it starts" : "they start"} when the reply ends`}
          icon={<ClockIcon className="size-3.5 shrink-0" />}
          title={waiting.length === 1 ? "1 message queued" : `${waiting.length} messages queued`}
        >
          {waiting.map((message, index) => (
            <Chip key={message.messageId} message={message} number={index + 1}>
              {onSendNow && working && (
                <button
                  aria-label={`Send "${label(message)}" now`}
                  className="shrink-0 rounded px-1 py-0.5 font-medium text-foreground hover:bg-background disabled:opacity-50"
                  disabled={busy === message.messageId}
                  onClick={() => onSendNow(message.messageId)}
                  title="Send it to the agent now, while it works"
                  type="button"
                >
                  Send now
                </button>
              )}
              {onWithdraw && (
                <button
                  aria-label={`Remove "${label(message)}" from the queue`}
                  className="shrink-0 rounded p-0.5 text-muted-foreground hover:bg-background hover:text-foreground disabled:opacity-50"
                  disabled={busy === message.messageId}
                  onClick={() => onWithdraw(message.messageId)}
                  title="Remove this message from the queue"
                  type="button"
                >
                  <XIcon className="size-3" />
                </button>
              )}
            </Chip>
          ))}
        </Messages>
      )}
    </>
  );
}

function Messages({
  icon,
  title,
  hint,
  children,
}: {
  icon: ReactNode;
  title: string;
  hint: string;
  children: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
      <span className="flex items-center gap-1.5 text-muted-foreground text-xs">
        {icon}
        {title}
        <span className="hidden sm:inline">· {hint}</span>
      </span>
      {children}
    </div>
  );
}

function Chip({
  message,
  number,
  children,
}: {
  message: QueuedMessage;
  /** Its place in the queue. */
  number?: number;
  /** What can be done with it. */
  children?: ReactNode;
}) {
  return (
    <span
      className="flex min-w-0 items-center gap-1 rounded-md border bg-muted/40 py-0.5 pr-2 pl-2 text-xs has-[button]:pr-0.5"
      title={message.text || label(message)}
    >
      {number !== undefined && <span className="text-muted-foreground tabular-nums">{number}.</span>}
      <span className="max-w-[18rem] truncate">{label(message)}</span>
      {message.attachments?.length ? (
        <span className="text-muted-foreground">+{message.attachments.length}</span>
      ) : null}
      {children}
    </span>
  );
}

/** The keys that send a message while the agent replies. */
export function SendWhileWorkingHint() {
  return (
    <>
      <kbd className="font-mono">Enter</kbd> to queue · <kbd className="font-mono">Ctrl/⌘ Enter</kbd> to
      send to the agent now
    </>
  );
}

/** Ctrl+Enter or ⌘+Enter, which sends to the agent while it replies. */
export const isSendNow = (event: KeyboardEvent) =>
  event.key === "Enter" && (event.ctrlKey || event.metaKey) && !event.shiftKey && !event.nativeEvent.isComposing;
