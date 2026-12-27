import { useEffect } from "react";

import { request } from "@/lib/api-client";
import {
  notificationPermission,
  showInboxNotification,
  useInboxNotifications,
} from "@/lib/inbox/notifications";
import type { InboxItem, InboxResponse } from "@/lib/inbox/types";
import { workspaceApi, workspaceHref } from "@/lib/workspaces/links";
import { useWorkspaceSlug } from "@/lib/workspaces/use-workspace";

/** How often an enabled browser checks its inbox for items that arrived. */
export const INBOX_NOTIFICATION_POLL_MS = 30_000;

/**
 * Shows a desktop notification for each inbox item that arrives while the tab
 * is open, when the user turned them on in Settings → Notifications. The app
 * shell renders one; it renders nothing itself.
 */
export function InboxNotifier() {
  const workspace = useWorkspaceSlug();
  const [enabled] = useInboxNotifications();

  useEffect(() => {
    if (!workspace || !enabled || notificationPermission() !== "granted") return;
    let cancelled = false;
    let checking = false;
    /** The ids present last time; `null` until the first read seeds them. */
    let seen: Set<string> | null = null;

    const check = async () => {
      if (checking || notificationPermission() !== "granted") return;
      checking = true;
      let items: InboxItem[];
      try {
        const data = await request<InboxResponse>(workspaceApi(workspace, "/inbox"));
        items = data.items;
      } catch {
        return;
      } finally {
        checking = false;
      }
      if (cancelled) return;
      if (seen === null) {
        // Turning notifications on doesn't replay the inbox's current items.
        seen = new Set(items.map((item) => item.id));
        return;
      }
      const known = seen;
      const fresh = items.filter((item) => item.unread && !known.has(item.id));
      for (const item of items) known.add(item.id);
      if (fresh.length === 0) return;
      // Oldest first, so the newest notification ends up on top.
      for (const item of fresh.reverse()) {
        showInboxNotification(item, () => {
          window.location.assign(
            workspaceHref(workspace, `/inbox?item=${encodeURIComponent(item.id)}`)
          );
        });
      }
      // Keep the sidebar badge current too.
      window.dispatchEvent(new Event("apex-inbox-change"));
    };

    void check();
    const timer = setInterval(() => void check(), INBOX_NOTIFICATION_POLL_MS);
    const onFocus = () => {
      if (document.visibilityState === "visible") void check();
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onFocus);
    return () => {
      cancelled = true;
      clearInterval(timer);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onFocus);
    };
  }, [enabled, workspace]);

  return null;
}
