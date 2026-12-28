import { BellRingIcon, CheckIcon, TriangleAlertIcon } from "lucide-react";
import { useEffect, useState } from "react";

import {
  SettingsGroup,
  SettingsPageHeader,
  SettingsRow,
} from "@/components/settings/settings-page";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { kindMeta } from "@/lib/inbox/kinds";
import {
  type NotificationPermissionState,
  notificationPermission,
  requestNotificationPermission,
  showTestNotification,
  useInboxNotificationKinds,
  useInboxNotifications,
} from "@/lib/inbox/notifications";
import { INBOX_KINDS } from "@/lib/inbox/types";
import { mobileApp } from "@/lib/mobile";

/** What the page calls the place that shows the notifications. */
const BROWSER = {
  title: "Show a desktop notification for new inbox items",
  alerts: "desktop alerts",
  how: "Keep Apex open in a tab to receive alerts. Your choices apply only to this browser, which asks for permission the first time you turn this on.",
  on: "On for this browser.",
  blocked: "Notifications are blocked for this site. Allow them in this browser's site settings, then turn this on again.",
  denied: "This browser blocked notifications for this site. Allow them in the browser's site settings, then turn this on again.",
  test: "Check that this browser shows Apex notifications.",
};
const PHONE: typeof BROWSER = {
  title: "Show a notification for new inbox items",
  alerts: "alerts",
  how: "While the app is closed, the phone looks for new items about every 15 minutes, less often when it saves power. Your choices apply only to this phone, which asks for permission the first time you turn this on.",
  on: "On for this phone.",
  blocked: "Notifications are blocked for ApexBuild. Allow them in the phone's settings, then turn this on again.",
  denied: "Notifications are blocked for ApexBuild. Allow them in the phone's settings, then turn this on again.",
  test: "Check that this phone shows Apex notifications.",
};

/**
 * Settings → Notifications: the per-browser switch for desktop notifications
 * when an inbox item arrives, and a way to test them.
 */
export function NotificationSettings() {
  const text = mobileApp() ? PHONE : BROWSER;
  const [enabled, setEnabled] = useInboxNotifications();
  const [muted, setKindEnabled] = useInboxNotificationKinds();
  /** `null` until the effect reads it, so server and client markup match. */
  const [permission, setPermission] = useState<NotificationPermissionState | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [test, setTest] = useState<"sent" | "failed" | null>(null);

  // Permission can also change in the browser's own site settings while this
  // page is open, so re-read it whenever the tab regains focus.
  useEffect(() => {
    const read = () => setPermission(notificationPermission());
    read();
    window.addEventListener("focus", read);
    document.addEventListener("visibilitychange", read);
    return () => {
      window.removeEventListener("focus", read);
      document.removeEventListener("visibilitychange", read);
    };
  }, []);

  const toggle = async (next: boolean) => {
    setError(null);
    setTest(null);
    if (!next) {
      setEnabled(false);
      return;
    }
    setPending(true);
    try {
      const result = await requestNotificationPermission();
      setPermission(result);
      if (result === "granted") {
        setEnabled(true);
        return;
      }
      // Leaving the preference off makes the browser's answer visible instead
      // of a checked box that never shows anything.
      setEnabled(false);
      setError(
        result === "unsupported"
          ? "This browser doesn't support notifications."
          : result === "denied"
            ? text.denied
            : "The browser didn't grant permission, so notifications stay off."
      );
    } finally {
      setPending(false);
    }
  };

  const sendTest = () => {
    setTest(null);
    if (!showTestNotification()) {
      setPermission(notificationPermission());
      setTest("failed");
      return;
    }
    setTest("sent");
  };

  return (
    <>
      <SettingsPageHeader slug="notifications" />

      <div className="space-y-10">
        <SettingsGroup title="Inbox">
          <label className="flex cursor-pointer gap-3 py-4 hover:bg-muted/50">
            <input
              checked={enabled}
              className="mt-0.5 size-4 shrink-0 accent-primary"
              disabled={pending}
              onChange={(event) => void toggle(event.currentTarget.checked)}
              type="checkbox"
            />
            <span className="min-w-0">
              <span className="flex items-center gap-2 font-medium text-sm">
                {text.title}
                {pending && <Spinner />}
              </span>
              <span className="block text-muted-foreground text-sm">
                Choose which approvals, reviews, failures, mentions, task completions and
                workflow messages trigger {text.alerts} for all your workspaces. Turning off a type
                still sends those items to your inbox and counts them in the unread badge.
              </span>
              <span className="mt-1 block text-muted-foreground text-sm">
                {text.how}
              </span>
              {enabled && permission === "granted" && (
                <span className="mt-1 flex items-center gap-1.5 text-emerald-600 text-sm dark:text-emerald-400">
                  <CheckIcon className="size-4" />
                  {text.on}
                </span>
              )}
              {permission === "denied" && !error && (
                <span className="mt-1 block text-destructive text-sm" role="status">
                  {text.blocked}
                </span>
              )}
              {permission === "unsupported" && !error && (
                <span className="mt-1 block text-destructive text-sm" role="status">
                  This browser has no notification support.
                </span>
              )}
              {error && (
                <span className="mt-1 block text-destructive text-sm" role="alert">
                  {error}
                </span>
              )}
            </span>
          </label>

          <SettingsRow
            description={text.test}
            label="Test notification"
          >
            <div className="flex flex-wrap items-center gap-2">
              <Button
                disabled={!enabled || permission !== "granted"}
                onClick={sendTest}
                size="sm"
                variant="outline"
              >
                <BellRingIcon />
                Send test notification
              </Button>
              {test === "sent" && (
                <span role="status" className="flex items-center gap-1.5 text-emerald-600 text-sm dark:text-emerald-400">
                  <CheckIcon className="size-4" />
                  Sent
                </span>
              )}
              {test === "failed" && (
                <span className="flex items-center gap-1.5 text-destructive text-sm" role="alert">
                  <TriangleAlertIcon className="size-4" />
                  The browser refused it.
                </span>
              )}
            </div>
          </SettingsRow>
        </SettingsGroup>

        <SettingsGroup title="Notification types">
          {INBOX_KINDS.map((kind) => {
            const { label, description, icon: Icon } = kindMeta[kind];
            return (
              <label
                className="flex cursor-pointer gap-3 py-4 hover:bg-muted/50 has-disabled:cursor-not-allowed has-disabled:opacity-60"
                key={kind}
              >
                <input
                  checked={!muted.includes(kind)}
                  className="mt-0.5 size-4 shrink-0 accent-primary"
                  disabled={pending || !enabled || permission !== "granted"}
                  onChange={(e) => setKindEnabled(kind, e.currentTarget.checked)}
                  type="checkbox"
                />
                <span className="min-w-0">
                  <span className="flex items-center gap-2 font-medium text-sm">
                    <Icon aria-hidden="true" className="size-4" />
                    {label}
                  </span>
                  <span className="block text-muted-foreground text-sm">{description}</span>
                </span>
              </label>
            );
          })}
        </SettingsGroup>
      </div>
    </>
  );
}
