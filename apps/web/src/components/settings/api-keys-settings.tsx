import { CheckIcon, CopyIcon, KeyIcon, PlusIcon, TerminalIcon } from "lucide-react";
import { type FormEvent, useEffect, useState } from "react";

import { useCurrentUser } from "@/components/auth/current-user-provider";
import { ConnectedApps } from "@/components/settings/connected-apps";
import { SettingsGroup, SettingsPageHeader } from "@/components/settings/settings-page";
import { Button } from "@/components/ui/button";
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import type {
  ApiKey,
  ApiKeysResponse,
  CreateApiKeyResponse,
} from "@/lib/api-keys/types";
import { request } from "@/lib/api-client";
import { cn } from "@/lib/utils";

const LIFETIMES = [
  { value: "never", label: "Never expires" },
  { value: "30", label: "30 days" },
  { value: "90", label: "90 days" },
  { value: "365", label: "1 year" },
] as const;

const shortDate = (value: string) =>
  new Date(value).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
  });

const meta = (key: ApiKey) => {
  const parts = [`created ${shortDate(key.createdAt)}`];
  parts.push(
    key.lastUsedAt ? `last used ${shortDate(key.lastUsedAt)}` : "never used"
  );
  parts.push(key.expiresAt ? `expires ${shortDate(key.expiresAt)}` : "never expires");
  return parts.join(" · ");
};

/**
 * Settings → API keys: the long-lived keys an account uses outside the
 * browser, such as the MCP server. The key is shown once, when it is created;
 * after that only its prefix and timestamps are listed.
 */
export function ApiKeysSettings() {
  const { viaDevice } = useCurrentUser().user;
  const [keys, setKeys] = useState<ApiKey[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [lifetime, setLifetime] = useState<(typeof LIFETIMES)[number]["value"]>("never");
  const [creating, setCreating] = useState(false);
  const [newKey, setNewKey] = useState<CreateApiKeyResponse | null>(null);
  const [copied, setCopied] = useState(false);
  const [revoking, setRevoking] = useState<ApiKey | null>(null);
  const [revokePending, setRevokePending] = useState(false);

  const load = async () => {
    setError(null);
    try {
      const data = await request<ApiKeysResponse>("/api/api-keys");
      setKeys(data.keys);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load your API keys.");
    }
  };

  useEffect(() => {
    let cancelled = false;
    request<ApiKeysResponse>("/api/api-keys").then(
      (data) => {
        if (!cancelled) setKeys(data.keys);
      },
      (err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : "Could not load your API keys.");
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

  const create = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (creating) return;
    setCreating(true);
    setActionError(null);
    setNotice(null);
    try {
      const created = await request<CreateApiKeyResponse>("/api/api-keys", {
        method: "POST",
        body: JSON.stringify({
          ...(name.trim() ? { name: name.trim() } : {}),
          ...(lifetime === "never" ? {} : { expiresInDays: Number(lifetime) }),
        }),
      });
      setKeys((current) => [created.key, ...(current ?? [])]);
      setNewKey(created);
      setName("");
      setLifetime("never");
      setCopied(false);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Could not create the API key.");
    } finally {
      setCreating(false);
    }
  };

  const copyKey = async () => {
    if (!newKey) return;
    try {
      await navigator.clipboard.writeText(newKey.token);
      setCopied(true);
    } catch {
      // Clipboard access can be denied; the key stays selectable as text.
    }
  };

  const revoke = async () => {
    if (!revoking || revokePending) return;
    setRevokePending(true);
    setActionError(null);
    setNotice(null);
    try {
      await request<void>(`/api/api-keys/${revoking.id}`, { method: "DELETE" });
      setKeys((current) => current?.filter((key) => key.id !== revoking.id) ?? null);
      setNotice(`"${revoking.name}" was revoked. Anything using it stops working now.`);
      setRevoking(null);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Could not revoke the API key.");
    } finally {
      setRevokePending(false);
    }
  };

  return (
    <>
      <SettingsPageHeader slug="api-keys" />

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

      <div className="space-y-10">
        <ConnectedApps />

        <div className="flex flex-col gap-3 rounded-xl border bg-card p-4">
          <div>
            <p className="flex items-center gap-2 font-medium text-sm">
              <TerminalIcon className="size-4" />
              Use Apex outside the browser
            </p>
            <p className="mt-1 text-muted-foreground text-sm">
              An API key lets tools such as the MCP server, a script or an integration act as
              you: the same workspaces, sessions, tasks and workflows. A key can&apos;t change
              your password or create other keys, and revoking it stops it at once.
            </p>
            {viaDevice && (
              <p className="mt-2 text-sm">
                Keys are created, and MCP clients connected, on the computer ApexBuild runs on: they would keep
                working after this device is removed.
              </p>
            )}
          </div>
        </div>

        {!viaDevice && (
          <form
            className="flex flex-col gap-3 rounded-xl border bg-card p-4 sm:flex-row sm:items-end"
            onSubmit={create}
          >
            <div className="min-w-0 flex-1 space-y-1.5">
              <label className="font-medium text-sm" htmlFor="api-key-name">
                Name
              </label>
              <Input
                disabled={creating}
                id="api-key-name"
                maxLength={80}
                onChange={(event) => setName(event.target.value)}
                placeholder="What will use it, e.g. Claude Desktop"
                value={name}
              />
            </div>
            <div className="space-y-1.5">
              <span className="font-medium text-sm">Expires</span>
              <Select
                items={LIFETIMES}
                onValueChange={(value) => {
                  if (typeof value === "string") {
                    setLifetime(value as (typeof LIFETIMES)[number]["value"]);
                  }
                }}
                value={lifetime}
              >
                <SelectTrigger aria-label="When the API key expires" className="w-full sm:w-40">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {LIFETIMES.map((item) => (
                    <SelectItem key={item.value} value={item.value}>
                      {item.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <Button disabled={creating} type="submit">
              {creating ? <Spinner /> : <PlusIcon />}
              Create key
            </Button>
          </form>
        )}

        <SettingsGroup title={`API keys${keys ? ` (${keys.length})` : ""}`}>
          {keys === null ? (
            <p className="flex items-center gap-2 py-5 text-muted-foreground text-sm">
              <Spinner />
              Loading your keys…
            </p>
          ) : keys.length === 0 ? (
            <p className="py-5 text-muted-foreground text-sm">
              No API keys yet.{!viaDevice && " Create one above to connect the MCP server or another tool."}
            </p>
          ) : (
            keys.map((key) => (
              <div className="flex min-w-0 items-center gap-3 py-4" key={key.id}>
                <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground">
                  <KeyIcon className="size-4" />
                </span>
                <div className="min-w-0 flex-1">
                  <p className="font-medium text-sm">{key.name}</p>
                  <p className="truncate font-mono text-muted-foreground text-xs">
                    {key.prefix}…
                  </p>
                  <p className="truncate text-muted-foreground text-xs">{meta(key)}</p>
                </div>
                <Button
                  disabled={revokePending && revoking?.id === key.id}
                  onClick={() => setRevoking(key)}
                  size="sm"
                  variant="ghost"
                >
                  Revoke
                </Button>
              </div>
            ))
          )}
        </SettingsGroup>
      </div>

      <Dialog
        onOpenChange={(open) => {
          if (!open) {
            setNewKey(null);
            setCopied(false);
          }
        }}
        open={newKey !== null}
      >
        {newKey && (
          <DialogContent className="sm:max-w-md">
            <DialogHeader>
              <DialogTitle>Copy your API key</DialogTitle>
              <DialogDescription>
                This is the only time the key is shown: only its hash is stored. Put it in the
                MCP server&apos;s <code className="font-mono text-xs">APEX_API_KEY</code> or send it
                as <code className="font-mono text-xs">Authorization: Bearer &lt;key&gt;</code>.
              </DialogDescription>
            </DialogHeader>
            <div className="flex items-center gap-2">
              <Input
                aria-label="API key"
                className="font-mono text-xs"
                onFocus={(event) => event.currentTarget.select()}
                readOnly
                value={newKey.token}
              />
              <Button
                aria-label={copied ? "Copied" : "Copy API key"}
                onClick={() => void copyKey()}
                size="icon"
                type="button"
                variant="outline"
              >
                {copied ? <CheckIcon className="text-emerald-600 dark:text-emerald-400" /> : <CopyIcon />}
              </Button>
            </div>
            <p className={cn("text-xs", copied ? "text-emerald-600 dark:text-emerald-400" : "text-muted-foreground")}>
              {copied ? "Copied to the clipboard." : `Keep it somewhere safe. ${newKey.key.expiresAt ? `It expires on ${shortDate(newKey.key.expiresAt)}.` : "It never expires."}`}
            </p>
            <DialogFooter>
              <DialogClose render={<Button />}>Done</DialogClose>
            </DialogFooter>
          </DialogContent>
        )}
      </Dialog>

      <Dialog onOpenChange={(open) => !open && setRevoking(null)} open={revoking !== null}>
        {revoking && (
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Revoke “{revoking.name}”?</DialogTitle>
              <DialogDescription>
                Anything using this key, including the MCP server, loses access immediately.
                This can&apos;t be undone; create a new key instead.
              </DialogDescription>
            </DialogHeader>
            <DialogFooter className="sm:justify-between">
              <Button onClick={() => setRevoking(null)} variant="outline">
                Keep it
              </Button>
              <Button disabled={revokePending} onClick={() => void revoke()} variant="destructive">
                {revokePending ? <Spinner /> : null}
                Revoke key
              </Button>
            </DialogFooter>
          </DialogContent>
        )}
      </Dialog>
    </>
  );
}
