import {
  CheckIcon,
  CopyIcon,
  DoorOpenIcon,
  MailIcon,
  UserPlusIcon,
} from "lucide-react";
import { type FormEvent, useCallback, useEffect, useState } from "react";

import { SettingsGroup, SettingsPageHeader } from "@/components/settings/settings-page";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { request } from "@/lib/api-client";
import type {
  CreateRegistrationInviteResponse,
  RegistrationInvite,
  RegistrationInvitesResponse,
} from "@/lib/auth/types";
import { cn } from "@/lib/utils";

import { ServerUsersSettings } from "./server-users-settings";

const shortDate = (value: string) =>
  new Date(value).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
  });

/**
 * Server settings → Registration. Server admins see whether public registration is
 * open and create the links that let people sign up while it is closed.
 */
export function RegistrationSettings() {
  const [registrationOpen, setRegistrationOpen] = useState<boolean | null>(null);
  const [invites, setInvites] = useState<RegistrationInvite[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [switching, setSwitching] = useState(false);
  const [revoking, setRevoking] = useState<string | null>(null);
  const [newInvite, setNewInvite] = useState<(RegistrationInvite & { link: string }) | null>(null);
  const [copied, setCopied] = useState(false);

  const load = useCallback(async () => {
    setError(null);
    try {
      const data = await request<RegistrationInvitesResponse>("/api/registration/invites");
      setRegistrationOpen(data.registrationOpen);
      setInvites(data.invites);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load the registration settings.");
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    request<RegistrationInvitesResponse>("/api/registration/invites").then(
      (data) => {
        if (cancelled) return;
        setRegistrationOpen(data.registrationOpen);
        setInvites(data.invites);
      },
      (err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : "Could not load the registration settings.");
        }
      }
    );
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);

  const changeRegistration = async (open: boolean) => {
    if (switching) return;
    setSwitching(true);
    setActionError(null);
    setNotice(null);
    try {
      const data = await request<{ registrationOpen: boolean }>("/api/registration", {
        method: "PATCH",
        body: JSON.stringify({ registrationOpen: open }),
      });
      setRegistrationOpen(data.registrationOpen);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Could not change public registration.");
    } finally {
      setSwitching(false);
    }
  };

  const createInvite = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (creating) return;
    setCreating(true);
    setActionError(null);
    setNotice(null);
    try {
      const created = await request<CreateRegistrationInviteResponse>(
        "/api/registration/invites",
        { method: "POST", body: JSON.stringify({}) }
      );
      const link = new URL(`/invite/${created.token}`, window.location.origin).toString();
      setInvites((current) => [created.invite, ...(current ?? [])]);
      setNewInvite({ ...created.invite, link });
      try {
        await navigator.clipboard.writeText(link);
        setCopied(true);
      } catch {
        setCopied(false);
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Could not create the invite link.");
    } finally {
      setCreating(false);
    }
  };

  const copyInvite = async () => {
    if (!newInvite) return;
    try {
      await navigator.clipboard.writeText(newInvite.link);
      setCopied(true);
    } catch {
      // Clipboard access can be denied; the link stays selectable as text.
    }
  };

  const revoke = async (invite: RegistrationInvite) => {
    if (revoking) return;
    setRevoking(invite.id);
    setActionError(null);
    setNotice(null);
    try {
      await request<void>(`/api/registration/invites/${invite.id}`, { method: "DELETE" });
      setInvites((current) => current?.filter((item) => item.id !== invite.id) ?? null);
      setNotice("The invite link was revoked.");
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Could not revoke the invite link.");
    } finally {
      setRevoking(null);
    }
  };

  const loading = registrationOpen === null || invites === null;

  return (
    <>
      <SettingsPageHeader slug="registration" />

      {error && (
        <div className="mb-6 flex items-center gap-3 rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm">
          <p className="min-w-0 flex-1 text-destructive" role="alert">
            {error}
          </p>
          <Button onClick={() => void load()} size="sm" variant="outline">
            Try again
          </Button>
        </div>
      )}
      {actionError && (
        <p className="mb-6 rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-destructive text-sm" role="alert">
          {actionError}
        </p>
      )}
      {notice && (
        <p aria-live="polite" className="mb-6 rounded-lg border bg-muted/40 p-3 text-sm">
          {notice}
        </p>
      )}

      {loading ? (
        <p className="flex items-center gap-2 text-muted-foreground text-sm">
          <Spinner />
          Loading registration settings…
        </p>
      ) : (
        <div className="space-y-10">
          <div className="flex flex-col gap-3 rounded-xl border bg-card p-4 sm:flex-row sm:items-start">
            <div className="min-w-0 flex-1">
              <p className="flex items-center gap-2 font-medium text-sm">
                <DoorOpenIcon className="size-4" />
                Public registration
                <Badge variant={registrationOpen ? "secondary" : "outline"}>
                  {registrationOpen ? "Open" : "Closed"}
                </Badge>
              </p>
              <p className="mt-1 text-muted-foreground text-sm">
                {registrationOpen
                  ? "Anyone who can reach this server can create an account. Close it to require an invite link."
                  : "New accounts need an invite link. Create one below and send it to the person you want to invite."}
              </p>
            </div>
            <Button
              disabled={switching}
              onClick={() => void changeRegistration(!registrationOpen)}
              size="sm"
              variant="outline"
            >
              {switching && <Spinner />}
              {registrationOpen ? "Close registration" : "Open registration"}
            </Button>
          </div>

          <ServerUsersSettings />

          <form
            className="flex flex-col gap-3 rounded-xl border bg-card p-4 sm:flex-row sm:items-center"
            onSubmit={createInvite}
          >
            <div className="min-w-0 flex-1">
              <p className="flex items-center gap-2 font-medium text-sm">
                <UserPlusIcon className="size-4" />
                Invite people to create an account
              </p>
              <p className="mt-1 text-muted-foreground text-sm">
                {registrationOpen
                  ? "A link lets its recipient create an account now, and keeps working if you close public registration later. Each link works once and expires after 7 days."
                  : "A link lets its recipient create an account on this server. Each link works once and expires after 7 days."}
              </p>
            </div>
            <Button disabled={creating} size="sm" type="submit">
              {creating ? <Spinner /> : <UserPlusIcon />}
              Create invite link
            </Button>
          </form>

          <SettingsGroup title="Active invite links">
            {!invites.length ? (
              <p className="py-5 text-muted-foreground text-sm">
                No active invite links. Create one above when you want to invite someone.
              </p>
            ) : (
              invites.map((invite) => (
                <div className="flex min-w-0 items-center gap-3 py-4" key={invite.id}>
                  <div className="flex size-9 shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground">
                    <UserPlusIcon className="size-4" />
                  </div>
                  <div className="min-w-0 flex-1">
                    <p className="font-medium text-sm">Anyone with the link</p>
                    <p className="truncate text-muted-foreground text-xs">
                      {invite.createdBy
                        ? `Created by ${invite.createdBy.name || invite.createdBy.email} · `
                        : ""}
                      expires {shortDate(invite.expiresAt)}
                    </p>
                  </div>
                  <Button
                    disabled={revoking === invite.id}
                    onClick={() => void revoke(invite)}
                    size="sm"
                    variant="ghost"
                  >
                    {revoking === invite.id ? <Spinner /> : null}
                    Revoke
                  </Button>
                </div>
              ))
            )}
          </SettingsGroup>
        </div>
      )}

      <Dialog
        onOpenChange={(open) => {
          if (!open) {
            setNewInvite(null);
            setCopied(false);
          }
        }}
        open={newInvite !== null}
      >
        {newInvite && (
          <DialogContent className="sm:max-w-md">
            <DialogHeader>
              <DialogTitle>Invite link ready</DialogTitle>
              <DialogDescription>
                Anyone with this link can create an account on this server. The link works
                once and expires on {shortDate(newInvite.expiresAt)}; it works even while public
                registration is closed.
              </DialogDescription>
            </DialogHeader>
            <div className="flex items-center gap-2">
              <Input
                aria-label="Invite link"
                className="font-mono text-xs"
                onFocus={(event) => event.currentTarget.select()}
                readOnly
                value={newInvite.link}
              />
              <Button
                aria-label={copied ? "Copied" : "Copy invite link"}
                onClick={() => void copyInvite()}
                size="icon"
                type="button"
                variant="outline"
              >
                {copied ? <CheckIcon className="text-emerald-600 dark:text-emerald-400" /> : <CopyIcon />}
              </Button>
            </div>
            <p className={cn("text-xs", copied ? "text-emerald-600 dark:text-emerald-400" : "text-muted-foreground")}>
              {copied ? "Copied to the clipboard." : "Copy the link, or send it in an email."}
            </p>
            <DialogFooter className="sm:justify-between">
              <a
                className={cn(buttonVariants({ variant: "outline" }), "gap-2")}
                href={`mailto:?subject=${encodeURIComponent("Join ApexBuild")}&body=${encodeURIComponent(
                  `You're invited to create an ApexBuild account on this server:\n\n${newInvite.link}\n\nThe link works once and expires on ${shortDate(newInvite.expiresAt)}.`
                )}`}
              >
                <MailIcon />
                Email link
              </a>
              <DialogClose render={<Button />}>Done</DialogClose>
            </DialogFooter>
          </DialogContent>
        )}
      </Dialog>
    </>
  );
}
