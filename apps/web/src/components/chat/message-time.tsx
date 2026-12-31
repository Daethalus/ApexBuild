import { createContext, useContext } from "react";

import type { ChatMessage } from "@apex/protocol/sessions";

import { cn } from "@/lib/utils";

import { fullDate, shortDate } from "../tasks/task-meta";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const MONTH = new Intl.DateTimeFormat("en-US", { month: "short" });

const ago = (count: number, unit: string) => `${count} ${unit}${count === 1 ? "" : "s"} ago`;

/** Midnight before `time`, in the reader's time zone. */
const startOfDay = (time: Date | number) => new Date(time).setHours(0, 0, 0, 0);

/**
 * "just now", "42 minutes ago", "4 hours ago", "yesterday", "5 days ago", then
 * the date: "20 Dec", or "Dec 31, 2025" outside the current year.
 */
export function sentAgo(iso: string, now: number) {
  const date = new Date(iso);
  // Below zero when the server's clock is ahead of this one.
  const elapsed = now - date.getTime();
  if (elapsed < MINUTE) return "just now";
  if (elapsed < HOUR) return ago(Math.floor(elapsed / MINUTE), "minute");
  if (elapsed < DAY) return ago(Math.floor(elapsed / HOUR), "hour");
  // Calendar days, rounded because one can last 23 or 25 hours.
  const days = Math.round((startOfDay(now) - startOfDay(date)) / DAY);
  if (days <= 1) return "yesterday";
  if (days < 7) return ago(days, "day");
  return date.getFullYear() === new Date(now).getFullYear()
    ? `${date.getDate()} ${MONTH.format(date)}`
    : shortDate(iso);
}

/** The conversation's ticking clock (`useNow`). A context, so a tick only renders the times. */
export const MessageClock = createContext<number | null>(null);

/**
 * When a message was sent, shown while the pointer or the keyboard focus is
 * on it. The message is the `group/message` around this.
 */
export function MessageTime({ message, className }: { message: ChatMessage; className?: string }) {
  const now = useContext(MessageClock);
  if (!message.sentAt || now === null) return null;
  return (
    <time
      // The conversation is a live region: a minute passing is no news in it.
      aria-live="off"
      className={cn(
        "shrink-0 whitespace-nowrap text-muted-foreground text-xs opacity-0 transition-opacity group-has-focus-visible/message:opacity-100 group-hover/message:opacity-100",
        className
      )}
      dateTime={message.sentAt}
      title={fullDate(message.sentAt)}
    >
      {sentAgo(message.sentAt, now)}
    </time>
  );
}
