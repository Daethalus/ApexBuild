import { CheckIcon, CopyIcon, PlugIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { useCurrentUser } from "@/components/auth/current-user-provider";
import { SettingsGroup } from "@/components/settings/settings-page";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { request } from "@/lib/api-client";
import type { ConnectedApp, ConnectedAppsResponse } from "@/lib/mcp-oauth/types";

const shortDate = (value: string) =>
  new Date(value).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });

/**
 * The MCP clients signed in with OAuth, on Settings → API keys: the URL that
 * connects one, and the way to disconnect it. Shows nothing on a server
 * without OAuth (`APEX_MCP_PUBLIC_URL`), where keys are the only way.
 */
export function ConnectedApps() {
  const { viaDevice } = useCurrentUser().user;
  const [data, setData] = useState<ConnectedAppsResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [disconnecting, setDisconnecting] = useState<ConnectedApp | null>(null);
  const [pending, setPending] = useState(false);

  useEffect(() => {
    let cancelled = false;
    request<ConnectedAppsResponse>("/api/connected-apps").then(
      (loaded) => {
        if (!cancelled) setData(loaded);
      },
      (err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : "Could not load your connected apps.");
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

  const copyUrl = async (url: string) => {
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
    } catch {
      // Clipboard access can be denied; the URL stays selectable as text.
    }
  };

  const disconnect = async () => {
    if (!disconnecting || pending) return;
    setPending(true);
    setError(null);
    try {
      await request<void>(`/api/connected-apps/${disconnecting.id}`, { method: "DELETE" });
      setData((current) => current && { ...current, apps: current.apps.filter((app) => app.id !== disconnecting.id) });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not disconnect the app.");
    } finally {
      setDisconnecting(null);
      setPending(false);
    }
  };

  const errorNote = error && (
    <p className="rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-destructive text-sm" role="alert">
      {error}
    </p>
  );
  if (!data?.mcpUrl) return errorNote;
  const { mcpUrl, apps } = data;

  return (
    <div className="space-y-6">
      {!viaDevice && (
        <div className="space-y-3 rounded-xl border bg-card p-4">
          <div>
            <p className="flex items-center gap-2 font-medium text-sm">
              <PlugIcon className="size-4" />
              Connect an MCP client
            </p>
            <p className="mt-1 text-muted-foreground text-sm">
              Add this URL to Claude, Claude Code, Cursor or another MCP client. It opens ApexBuild
              for you to sign in and allow it, so it needs no API key.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <Input
              aria-label="MCP server URL"
              className="font-mono text-xs"
              onFocus={(event) => event.currentTarget.select()}
              readOnly
              value={mcpUrl}
            />
            <Button
              aria-label={copied ? "Copied" : "Copy MCP server URL"}
              onClick={() => void copyUrl(mcpUrl)}
              size="icon"
              type="button"
              variant="outline"
            >
              {copied ? <CheckIcon className="text-emerald-600 dark:text-emerald-400" /> : <CopyIcon />}
            </Button>
          </div>
        </div>
      )}

      {errorNote}

      <SettingsGroup title={`Connected apps (${apps.length})`}>
        {apps.length === 0 ? (
          <p className="py-5 text-muted-foreground text-sm">No app is signed in to your account.</p>
        ) : (
          apps.map((app) => (
            <div className="flex min-w-0 items-center gap-3 py-4" key={app.id}>
              <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground">
                <PlugIcon className="size-4" />
              </span>
              <div className="min-w-0 flex-1">
                <p className="truncate font-medium text-sm">{app.name}</p>
                <p className="truncate text-muted-foreground text-xs">
                  connected {shortDate(app.connectedAt)} ·{" "}
                  {app.lastUsedAt ? `last used ${shortDate(app.lastUsedAt)}` : "never used"}
                </p>
              </div>
              <Button onClick={() => setDisconnecting(app)} size="sm" variant="ghost">
                Disconnect
              </Button>
            </div>
          ))
        )}
      </SettingsGroup>

      <Dialog onOpenChange={(open) => !open && setDisconnecting(null)} open={disconnecting !== null}>
        {disconnecting && (
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Disconnect “{disconnecting.name}”?</DialogTitle>
              <DialogDescription>
                It loses access to your account immediately, everywhere it is signed in. To use it
                again, sign in from the app.
              </DialogDescription>
            </DialogHeader>
            <DialogFooter className="sm:justify-between">
              <Button onClick={() => setDisconnecting(null)} variant="outline">
                Keep it
              </Button>
              <Button disabled={pending} onClick={() => void disconnect()} variant="destructive">
                {pending ? <Spinner /> : null}
                Disconnect
              </Button>
            </DialogFooter>
          </DialogContent>
        )}
      </Dialog>
    </div>
  );
}
