"use client";

import { useSyncExternalStore } from "react";

import { mutedKinds, updateKind } from "./notification-preferences.ts";
import type { InboxItem, InboxKind } from "./types.ts";

/**
 * Whether this browser shows desktop notifications for new inbox items. The
 * setting is per browser because the browser's notification permission is:
 * there is nothing to store on the account.
 */
export const INBOX_NOTIFICATIONS_KEY = "apex.inbox.notifications";
export const INBOX_NOTIFICATION_KINDS_KEY = "apex.inbox.notifications.kinds";

/** `unsupported` when the browser has no Notification API at all. */
export type NotificationPermissionState = NotificationPermission | "unsupported";

// The preference lives in localStorage, with an in-memory fallback for private
// modes and embedded webviews that refuse storage. A `storage` event from
// another tab drops the local copy, so its value wins on the next read.
const memory = new Map<string, string>();
const listeners = new Set<() => void>();

function readValue(key: string): string | null {
  const fallback = memory.get(key);
  if (fallback !== undefined) return fallback;
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeValue(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
    memory.delete(key);
  } catch {
    memory.set(key, value);
  }
  for (const listener of listeners) listener();
}

function readPreference(): boolean {
  return readValue(INBOX_NOTIFICATIONS_KEY) === "on";
}

function subscribe(listener: () => void) {
  const onStorage = (event: StorageEvent) => {
    if (event.key === null) {
      memory.clear();
    } else if (event.key === INBOX_NOTIFICATIONS_KEY || event.key === INBOX_NOTIFICATION_KINDS_KEY) {
      memory.delete(event.key);
    } else {
      return;
    }
    listener();
  };
  listeners.add(listener);
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", onStorage);
  };
}

function setPreference(enabled: boolean) {
  writeValue(INBOX_NOTIFICATIONS_KEY, enabled ? "on" : "off");
}

function setKindEnabled(kind: InboxKind, enabled: boolean) {
  const key = INBOX_NOTIFICATION_KINDS_KEY;
  writeValue(key, updateKind(readValue(key), kind, enabled));
}

/** Keep the snapshot primitive so unchanged preferences compare equal across reads. */
export function useInboxNotificationKinds(): readonly [
  InboxKind[],
  (kind: InboxKind, enabled: boolean) => void,
] {
  const raw = useSyncExternalStore(
    subscribe,
    () => readValue(INBOX_NOTIFICATION_KINDS_KEY) ?? "[]",
    () => "[]"
  );
  return [mutedKinds(raw), setKindEnabled];
}

/** This browser's inbox-notification setting, and a setter that syncs open tabs. */
export function useInboxNotifications(): [boolean, (enabled: boolean) => void] {
  const enabled = useSyncExternalStore(subscribe, readPreference, () => false);
  return [enabled, setPreference];
}

/** The browser's notification permission for this site. */
export function notificationPermission(): NotificationPermissionState {
  if (typeof window === "undefined" || !("Notification" in window)) return "unsupported";
  return Notification.permission;
}

/** Ask for permission when the browser hasn't decided yet; resolve with its answer. */
export async function requestNotificationPermission(): Promise<NotificationPermissionState> {
  if (typeof window === "undefined" || !("Notification" in window)) return "unsupported";
  if (Notification.permission !== "default") return Notification.permission;
  try {
    return await Notification.requestPermission();
  } catch {
    return Notification.permission;
  }
}

/** Show one inbox item. `onOpen` runs when the notification itself is clicked. */
export function showInboxNotification(item: InboxItem, onOpen: () => void): boolean {
  if (notificationPermission() !== "granted" || !readPreference()) return false;
  if (mutedKinds(readValue(INBOX_NOTIFICATION_KINDS_KEY)).includes(item.kind)) return false;
  try {
    const notification = new Notification(item.title, {
      body: [item.from, item.preview].filter(Boolean).join(" · "),
      icon: "/favicon.ico",
      // Replaces a duplicate from another tab instead of stacking a second one.
      tag: `apex-inbox-${item.id}`,
    });
    notification.onclick = () => {
      window.focus();
      notification.close();
      onOpen();
    };
    return true;
  } catch {
    // Some browsers expose Notification but only let a service worker show one.
    return false;
  }
}

/** A sample notification, so people can check their browser shows them. */
export function showTestNotification(): boolean {
  if (notificationPermission() !== "granted" || !readPreference()) return false;
  try {
    const notification = new Notification("Apex inbox notifications are on", {
      body: "This is a test desktop notification from Apex.",
      icon: "/favicon.ico",
      tag: "apex-inbox-test",
    });
    notification.onclick = () => {
      window.focus();
      notification.close();
    };
    return true;
  } catch {
    return false;
  }
}
