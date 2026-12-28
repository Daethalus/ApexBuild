// The messages people wrote while the session was still working
// (docs/queued-messages.md): they wait above the composer, in the order they
// will start, and can be taken back until their turn does.
import { ClockIcon, XIcon } from "lucide-react";

import type { QueuedMessage } from "@apex/protocol/sessions";

/** A short label for a queued message: its text, else the names of its files. */
const label = (message: QueuedMessage) =>
  message.text.trim() || message.attachments?.map((file) => file.name).join(", ") || "Files";

export function QueuedMessages({
  queued,
  onWithdraw,
  withdrawing,
}: {
  queued: QueuedMessage[];
  /** Take a message back out of the queue. Absent: read-only. */
  onWithdraw?: (messageId: string) => void;
  /** The message whose withdrawal is in flight. */
  withdrawing?: string | null;
}) {
  if (!queued.length) return null;
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
      <span className="flex items-center gap-1.5 text-muted-foreground text-xs">
        <ClockIcon className="size-3.5 shrink-0" />
        {queued.length === 1 ? "1 message queued" : `${queued.length} messages queued`}
        <span className="hidden sm:inline">
          · {queued.length === 1 ? "it starts" : "they start"} when the reply ends
        </span>
      </span>
      {queued.map((message, index) => (
        <span
          className="flex min-w-0 items-center gap-1 rounded-md border bg-muted/40 py-0.5 pr-0.5 pl-2 text-xs"
          key={message.messageId}
          title={message.text || label(message)}
        >
          <span className="text-muted-foreground tabular-nums">{index + 1}.</span>
          <span className="max-w-[18rem] truncate">{label(message)}</span>
          {message.attachments?.length ? (
            <span className="text-muted-foreground">+{message.attachments.length}</span>
          ) : null}
          {onWithdraw && (
            <button
              aria-label={`Remove "${label(message)}" from the queue`}
              className="rounded p-0.5 text-muted-foreground hover:bg-background hover:text-foreground disabled:opacity-50"
              disabled={withdrawing === message.messageId}
              onClick={() => onWithdraw(message.messageId)}
              title="Remove this message from the queue"
              type="button"
            >
              <XIcon className="size-3" />
            </button>
          )}
        </span>
      ))}
    </div>
  );
}
