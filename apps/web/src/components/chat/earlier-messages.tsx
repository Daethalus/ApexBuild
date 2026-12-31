// A long conversation has thousands of tool cards and paragraphs. Mounting them
// all takes a phone many seconds, so only its end is, and what came before
// follows as the reader scrolls up to it.
import {
  Component,
  type ReactNode,
  type RefObject,
  startTransition,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useStickToBottomContext } from "use-stick-to-bottom";

import { Button } from "@/components/ui/button";
import { blocksOf } from "@/lib/sessions/reducer";
import type { ChatMessage } from "@apex/protocol/sessions";

/** Segments shown when a conversation opens, and added each time the reader gets near the first one. */
const PAGE = 60;

/** How much there is to mount in a message: the segments of a reply, one for any other. */
const segmentsIn = (message: ChatMessage) =>
  message.role === "user" ? 1 : Math.max(1, blocksOf(message).length);

/**
 * How many segments at the start of the conversation aren't mounted. Counted
 * from the start, so a reply that grows moves nothing. Must be used inside a
 * `Conversation`, which it also opens at its end.
 */
export function useEarlierMessages(messages: ChatMessage[]) {
  const { scrollRef } = useStickToBottomContext();
  const last = Math.max(0, messages.reduce((sum, message) => sum + segmentsIn(message), 0) - PAGE);
  const [hidden, setHidden] = useState(last);
  // Messages were removed: there is still a page to show.
  if (hidden > last) setHidden(last);

  // Before the first paint: else the conversation scrolls through to its end,
  // and its start is on screen, which would load what is before it. Only once,
  // as a page that is shown again runs its effects again (`@/router/keep-alive`).
  const opened = useRef(false);
  useLayoutEffect(() => {
    if (opened.current) return;
    opened.current = true;
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: "instant" });
  }, [scrollRef]);

  // The browser's search only finds what is on the page.
  useEffect(() => {
    if (!hidden) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "f") {
        startTransition(() => setHidden(0));
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [hidden]);

  const showMore = useCallback(
    () => startTransition(() => setHidden((count) => Math.max(0, count - PAGE))),
    []
  );

  // The first message with something to show, and how much of it to leave out.
  let first = 0;
  let skip = Math.min(hidden, last);
  while (first < messages.length && skip >= segmentsIn(messages[first])) {
    skip -= segmentsIn(messages[first]);
    first += 1;
  }

  return { hidden, first, skip, scrollRef, showMore };
}

/** Stands for what isn't mounted, and asks for more of it before the reader gets there. */
export function EarlierMessages({
  hidden,
  scrollRef,
  onShowMore,
}: {
  hidden: number;
  scrollRef: RefObject<HTMLElement | null>;
  /** Stable. */
  onShowMore: () => void;
}) {
  const ref = useRef<HTMLButtonElement>(null);
  // Observed anew after each page: an observer says nothing while it stays in reach.
  useEffect(() => {
    if (!hidden || !ref.current) return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry.isIntersecting) onShowMore();
      },
      // Two screens ahead.
      { root: scrollRef.current, rootMargin: "200% 0px 0px" }
    );
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, [hidden, onShowMore, scrollRef]);

  if (!hidden) return null;
  return (
    <Button
      className="self-center text-muted-foreground"
      onClick={onShowMore}
      ref={ref}
      size="sm"
      variant="ghost"
    >
      Show earlier messages
    </Button>
  );
}

type KeepPlaceProps = { hidden: number; scrollRef: RefObject<HTMLElement | null>; children: ReactNode };

/**
 * Keeps what the reader sees in place when something is mounted above it. Not
 * every browser does that by itself, and none does at the very top. A class,
 * as only these can read the page right before it changes.
 */
export class KeepPlace extends Component<KeepPlaceProps> {
  override getSnapshotBeforeUpdate(previous: KeepPlaceProps) {
    const scroller = this.props.scrollRef.current;
    return scroller && this.props.hidden < previous.hidden
      ? { top: scroller.scrollTop, height: scroller.scrollHeight }
      : null;
  }

  override componentDidUpdate(
    _props: KeepPlaceProps,
    _state: unknown,
    before: { top: number; height: number } | null
  ) {
    const scroller = this.props.scrollRef.current;
    if (!before || !scroller) return;
    scroller.scrollTo({ top: before.top + scroller.scrollHeight - before.height, behavior: "instant" });
  }

  override render() {
    return this.props.children;
  }
}
