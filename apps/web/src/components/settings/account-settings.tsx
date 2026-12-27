import { CheckIcon, KeyRoundIcon, LogOutIcon } from "lucide-react";
import { type FormEvent, useState } from "react";

import {
  SettingsGroup,
  SettingsPageHeader,
  SettingsRow,
} from "@/components/settings/settings-page";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { request } from "@/lib/api-client";
import { useAppMode } from "@/lib/app-mode";
import type { ChangePasswordResponse } from "@/lib/auth/types";

import { useCurrentUser } from "../auth/current-user-provider";

const providerLabel = { github: "GitHub", google: "Google" } as const;

export function AccountSettings() {
  const { user, refresh, logout } = useCurrentUser();
  // One account that is always signed in: no password, nothing to sign out of.
  const local = useAppMode() === "local";
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [pending, setPending] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pending) return;
    setError(null);
    setSaved(null);
    if (newPassword !== confirm) {
      setError("The new passwords don't match.");
      return;
    }
    setPending(true);
    try {
      await request<ChangePasswordResponse>("/api/auth/password", {
        method: "POST",
        body: JSON.stringify({
          ...(user.hasPassword ? { currentPassword } : {}),
          newPassword,
        }),
      });
      setCurrentPassword("");
      setNewPassword("");
      setConfirm("");
      setSaved(user.hasPassword ? "Password changed. Other sessions were signed out." : "Password set.");
      await refresh().catch(() => {});
    } catch (error) {
      setError(error instanceof Error ? error.message : "Could not change the password.");
    } finally {
      setPending(false);
    }
  };

  const signOut = async () => {
    if (signingOut) return;
    setSigningOut(true);
    try {
      await logout();
    } catch {
      setSigningOut(false);
    }
  };

  return (
    <>
      <SettingsPageHeader slug="account" />

      <div className="space-y-10">
        <SettingsGroup title="Account">
          <SettingsRow description={local ? "Shown on your activity." : "Used to sign in and shown on your activity."} label="Email">
            <p className="text-sm">{user.email}</p>
          </SettingsRow>
          <SettingsRow label="Name">
            <p className="text-sm">{user.name || <span className="text-muted-foreground">Not set</span>}</p>
          </SettingsRow>
          {!local && (
            <SettingsRow
              description={
                user.providers.length
                  ? "You can sign in with these accounts as well as your password."
                  : "Connect GitHub or Google from the sign-in page using this email."
              }
              label="Connected accounts"
            >
              {user.providers.length ? (
                <div className="flex flex-wrap gap-1.5">
                  {user.providers.map((provider) => (
                    <span className="rounded-full border bg-muted/40 px-2.5 py-1 text-xs" key={provider}>
                      {providerLabel[provider]}
                    </span>
                  ))}
                </div>
              ) : (
                <p className="text-muted-foreground text-sm">None</p>
              )}
            </SettingsRow>
          )}
        </SettingsGroup>

        {!local && (
          <>
            <SettingsGroup title={user.hasPassword ? "Change password" : "Set a password"}>
              <SettingsRow
                description={
                  user.hasPassword
                    ? "Changing your password signs out your other browser sessions."
                    : "Your account currently signs in through a connected provider. Add a password to sign in with email too."
                }
                htmlFor="account-current-password"
                label={user.hasPassword ? "Current password" : "Password"}
              >
                <form className="max-w-sm space-y-3" onSubmit={submit}>
                  {user.hasPassword && (
                    <Input
                      autoComplete="current-password"
                      disabled={pending}
                      id="account-current-password"
                      onChange={(event) => setCurrentPassword(event.target.value)}
                      placeholder="Current password"
                      required
                      type="password"
                      value={currentPassword}
                    />
                  )}
                  <Input
                    aria-label="New password"
                    autoComplete="new-password"
                    disabled={pending}
                    id={user.hasPassword ? undefined : "account-current-password"}
                    minLength={8}
                    onChange={(event) => setNewPassword(event.target.value)}
                    placeholder="New password (at least 8 characters)"
                    required
                    type="password"
                    value={newPassword}
                  />
                  <Input
                    aria-label="Confirm new password"
                    autoComplete="new-password"
                    disabled={pending}
                    minLength={8}
                    onChange={(event) => setConfirm(event.target.value)}
                    placeholder="Confirm new password"
                    required
                    type="password"
                    value={confirm}
                  />
                  {error && <p className="text-destructive text-sm" role="alert">{error}</p>}
                  {saved && (
                    <p className="flex items-center gap-1.5 text-emerald-600 text-sm dark:text-emerald-400" role="status">
                      <CheckIcon className="size-4" />
                      {saved}
                    </p>
                  )}
                  <Button disabled={pending || !newPassword || !confirm} type="submit">
                    {pending ? <Spinner /> : <KeyRoundIcon />}
                    {pending ? "Saving…" : user.hasPassword ? "Change password" : "Set password"}
                  </Button>
                </form>
              </SettingsRow>
            </SettingsGroup>

            <SettingsGroup title="Session">
              <SettingsRow description="Sign out of this browser." label="Sign out">
                <Button disabled={signingOut} onClick={() => void signOut()} variant="outline">
                  {signingOut ? <Spinner /> : <LogOutIcon />}
                  Sign out
                </Button>
              </SettingsRow>
            </SettingsGroup>
          </>
        )}
      </div>
    </>
  );
}
