import { CheckIcon, PlugIcon } from "lucide-react";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { request } from "@/lib/api-client";
import type { AuthorizeDecisionRequest, AuthorizeDecisionResponse } from "@/lib/mcp-oauth/types";

type Decision = AuthorizeDecisionRequest["decision"];

/**
 * The consent page of an MCP client. Its name is only what it calls itself,
 * so the page also says where the answer goes, which the client can't fake.
 */
export function AuthorizeAppScreen({
  appName,
  account,
  target,
  params,
}: {
  appName: string;
  account: { name: string; email: string; serverAdmin: boolean };
  target: { kind: "site" | "computer" | "app"; label: string };
  /** The client's own parameters, sent back with the answer. */
  params: Record<string, string>;
}) {
  const [pending, setPending] = useState<Decision | null>(null);
  const [answered, setAnswered] = useState<Decision | null>(null);
  const [error, setError] = useState<string | null>(null);

  const answer = async (decision: Decision) => {
    if (pending) return;
    setPending(decision);
    setError(null);
    try {
      const { redirectTo } = await request<AuthorizeDecisionResponse>("/api/oauth/authorize", {
        method: "POST",
        body: JSON.stringify({ ...params, decision } satisfies AuthorizeDecisionRequest),
      });
      // An app's own scheme (cursor://) opens the app and leaves this page open.
      setAnswered(decision);
      window.location.assign(redirectTo);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not answer the app.");
      setPending(null);
    }
  };

  if (answered) {
    return (
      <div aria-live="polite" className="w-full max-w-sm space-y-1 text-center">
        <h1 className="font-semibold text-2xl tracking-tight">
          {answered === "allow" ? "Access allowed" : "Access denied"}
        </h1>
        <p className="text-muted-foreground text-sm">
          Taking you back to {appName}. You can close this page if it stays open.
        </p>
      </div>
    );
  }

  const access = [
    "Read and change everything you can in your workspaces: sessions, tasks, agents, workflows and repositories",
    "Start agent runs, which use your model accounts and git access",
    ...(account.serverAdmin ? ["Manage this server, because you are a server admin"] : []),
  ];

  return (
    <div className="w-full max-w-sm space-y-6">
      <div className="space-y-3 text-center">
        <span className="mx-auto flex size-11 items-center justify-center rounded-xl bg-primary text-primary-foreground">
          <PlugIcon className="size-5" />
        </span>
        <div className="space-y-1">
          <h1 className="break-words font-semibold text-2xl tracking-tight">Connect {appName}?</h1>
          <p className="break-words text-muted-foreground text-sm">
            It will act as {account.name ? `${account.name} (${account.email})` : account.email}.
          </p>
        </div>
      </div>

      <div className="space-y-4 rounded-xl border bg-card p-4 text-sm">
        <ul className="space-y-2">
          {access.map((item) => (
            <li className="flex gap-2" key={item}>
              <CheckIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
              {item}
            </li>
          ))}
        </ul>
        <p className="border-t pt-4 text-muted-foreground">
          It can&apos;t change your password, create API keys or connect other apps. Disconnect it
          any time in Settings → API keys.
        </p>
      </div>

      <p className="text-center text-sm">
        {target.kind === "site" && (
          <>
            Access goes to <strong className="break-all font-medium">{target.label}</strong>.
          </>
        )}
        {target.kind === "computer" && (
          <>
            Access goes to an app on <strong className="font-medium">this computer</strong> ({target.label}).
          </>
        )}
        {target.kind === "app" && (
          <>
            Access goes to the app that opens{" "}
            <strong className="break-all font-medium">{target.label}://</strong> links.
          </>
        )}{" "}
        <span className="text-muted-foreground">
          ApexBuild hasn&apos;t verified it: only allow this if you just started it yourself.
        </span>
      </p>

      {error && (
        <p className="rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-destructive text-sm" role="alert">
          {error}
        </p>
      )}

      <div className="grid grid-cols-2 gap-2">
        <Button className="h-10" disabled={pending !== null} onClick={() => void answer("deny")} variant="outline">
          {pending === "deny" && <Spinner />}
          Cancel
        </Button>
        <Button className="h-10" disabled={pending !== null} onClick={() => void answer("allow")}>
          {pending === "allow" && <Spinner />}
          Allow access
        </Button>
      </div>
    </div>
  );
}
