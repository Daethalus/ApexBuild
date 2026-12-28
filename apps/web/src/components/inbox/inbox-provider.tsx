import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useEffectEvent,
  useState,
} from "react";

import { request } from "@/lib/api-client";
import { mutedKinds } from "@/lib/inbox/notification-preferences";
import {
  notificationPermission,
  showInboxNotification,
  useInboxNotificationKinds,
  useInboxNotifications,
} from "@/lib/inbox/notifications";
import type { InboxResponse } from "@/lib/inbox/types";
import { mobileApp } from "@/lib/mobile";
import { useRouter } from "@/lib/navigation";
import { inboxHref } from "@/lib/workspaces/links";

import { useWorkspaces } from "../workspaces/workspaces-provider";

/** How often the inbox is read again for items that arrived. */
const INBOX_POLL_MS = 30_000;

/** Dispatched on `window` when the inbox page changed an item. */
export const INBOX_CHANGE = "apex-inbox-change";

const UnreadContext = createContext(0);

/** How many items of the inbox are unread. */
export const useUnreadInbox = () => useContext(UnreadContext);

/**
 * Follows the user's inbox, the one of all their workspaces, on every page: the
 * count in the sidebars, and a desktop notification for each item that arrives
 * while the tab is open, when the user turned them on in Settings →
 * Notifications. It also tells that a workspace was added or lost elsewhere.
 */
export function InboxProvider({ children }: { children: ReactNode }) {
  const router = useRouter();
  const [enabled] = useInboxNotifications();
  const [muted] = useInboxNotificationKinds();
  const [unread, setUnread] = useState(0);
  const { workspaces, refresh: refreshWorkspaces } = useWorkspaces();
  const compareWorkspaces = useEffectEvent((ids: string[]) => {
    if (!workspaces) return;
    const known = new Set(workspaces.map(({ id }) => id));
    if (ids.length !== known.size || ids.some((id) => !known.has(id))) void refreshWorkspaces();
  });

  // The mobile app looks into the inbox itself while this page is stopped.
  const mutedValue = JSON.stringify(muted);
  useEffect(() => {
    mobileApp()?.followInbox({ enabled, muted: mutedKinds(mutedValue) });
  }, [enabled, mutedValue]);

  useEffect(() => {
    let cancelled = false;
    let checking = false;
    /** Something changed while a read was under way: its answer may be too old. */
    let again = false;
    /** The items there already; `null` until the first read. */
    let seen: Set<string> | null = null;

    const check = async () => {
      if (checking) {
        again = true;
        return;
      }
      checking = true;
      try {
        const { items, unread, counts } = await request<InboxResponse>("/api/inbox");
        if (cancelled) return;
        setUnread(unread);
        compareWorkspaces(Object.keys(counts));
        // Turning notifications on doesn't replay the inbox's current items.
        const known = seen;
        // Oldest first, so the newest notification ends up on top.
        const fresh = known
          ? items.filter((item) => item.unread && !known.has(item.id)).reverse()
          : [];
        seen = new Set([...(known ?? []), ...items.map((item) => item.id)]);
        if (!enabled) return;
        for (const item of fresh) {
          showInboxNotification(item, () => router.push(inboxHref({ item: item.id })));
        }
      } catch {
        // The next read has it.
      } finally {
        checking = false;
        if (again && !cancelled) {
          again = false;
          void check();
        }
      }
    };

    const visible = () => document.visibilityState === "visible";
    const onChange = () => void check();
    const onShow = () => {
      if (visible()) void check();
    };
    void check();
    // A tab in the background only has to know what it would notify about.
    const timer = setInterval(() => {
      if (visible() || (enabled && notificationPermission() === "granted")) void check();
    }, INBOX_POLL_MS);
    window.addEventListener(INBOX_CHANGE, onChange);
    window.addEventListener("focus", onShow);
    document.addEventListener("visibilitychange", onShow);
    return () => {
      cancelled = true;
      clearInterval(timer);
      window.removeEventListener(INBOX_CHANGE, onChange);
      window.removeEventListener("focus", onShow);
      document.removeEventListener("visibilitychange", onShow);
    };
  }, [enabled, router]);

  return <UnreadContext value={unread}>{children}</UnreadContext>;
}
