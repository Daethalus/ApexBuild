// The user's confirmation card for a tool call that must not act first:
// `github_api`'s destructive calls (docs/github-app.md §8.3) and a manager's
// knowledge base writes (docs/knowledge-base.md §2.4).
// Its Confirm button sends `confirm <code>` as the user's message; only that
// reply lets the model repeat the call with the code.
import { CheckIcon, ShieldAlertIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { Button } from "@/components/ui/button";
import { confirmationReply } from "@apex/protocol/director";
import type { ToolConfirmationRequest } from "@apex/protocol/tools";

/**
 * A tool result asking for the user's confirmation, or null. The chat keeps a
 * tool output's first 4,000 characters; should that cut the JSON short, the
 * fields are read from what is left.
 */
export function confirmationRequestOf(output: unknown): ToolConfirmationRequest | null {
  let value = output;
  if (typeof output === "string") {
    try {
      value = JSON.parse(output);
    } catch {
      value = output.startsWith('{"confirmationRequired":true') ? fieldsOf(output) : null;
    }
  }
  const request = value as Partial<ToolConfirmationRequest> | null;
  return request?.confirmationRequired === true &&
    typeof request.code === "string" &&
    typeof request.action === "string" &&
    typeof request.reason === "string"
    ? (request as ToolConfirmationRequest)
    : null;
}

/** The string fields of a JSON object whose end was cut off. */
function fieldsOf(text: string): Record<string, unknown> {
  const out: Record<string, unknown> = { confirmationRequired: true };
  for (const match of text.matchAll(/"(\w+)":"((?:[^"\\]|\\.)*)"/g)) {
    // The first of each: the answer's own fields come before its details.
    if (match[1] in out) continue;
    try {
      out[match[1]] = JSON.parse(`"${match[2]}"`);
    } catch {
      // A value cut in the middle of an escape: leave it out.
    }
  }
  return out;
}

/**
 * A call waiting for the user's confirmation: what it does, why it needs
 * confirming, and a button that sends the confirming reply. Once the user
 * confirmed it (or it expired) the button is gone.
 */
export function ToolConfirmationCard({
  request,
  confirmed,
  onConfirm,
  heading,
  expiredText = "This confirmation expired. Ask again if it is still needed.",
}: {
  request: ToolConfirmationRequest;
  confirmed: boolean;
  onConfirm?: (reply: string) => void;
  heading: string;
  expiredText?: string;
}) {
  const expired = useExpired(request.expiresAt) && !confirmed;
  const reply = confirmationReply(request.code);
  const place = request.scope
    ? `${request.scope}.`
    : `Workspace ${request.workspace}${request.account ? `, GitHub account ${request.account}` : ""}.`;

  return (
    <div className="not-prose mb-4 w-full space-y-3 rounded-md border border-amber-500/40 bg-amber-500/5 p-3 text-sm">
      <div className="flex items-start gap-2">
        <ShieldAlertIcon className="mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-400" />
        <div className="min-w-0 flex-1 space-y-1">
          <p className="font-medium">{heading}</p>
          <p className="break-all font-mono text-xs">{request.action}</p>
          <p className="text-muted-foreground text-xs">
            {place} It needs your confirmation because {request.reason}.
          </p>
        </div>
      </div>
      {request.details && (
        <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-all rounded bg-muted/60 p-2 font-mono text-xs">
          {request.details}
        </pre>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {confirmed ? (
          <span className="flex items-center gap-1.5 text-muted-foreground text-xs">
            <CheckIcon className="size-3.5" />
            You confirmed it.
          </span>
        ) : expired ? (
          <span className="text-muted-foreground text-xs">{expiredText}</span>
        ) : (
          <>
            <Button disabled={!onConfirm} onClick={() => onConfirm?.(reply)} size="sm">
              Confirm
            </Button>
            <span className="text-muted-foreground text-xs">
              or reply <code className="font-mono">{reply}</code>. Anything else leaves it undone.
            </span>
          </>
        )}
      </div>
    </div>
  );
}

/** Whether `expiresAt` (ISO 8601) has passed; turns true when it does. */
function useExpired(expiresAt: string): boolean {
  const [expired, setExpired] = useState(false);
  useEffect(() => {
    const left = new Date(expiresAt).getTime() - Date.now();
    if (!Number.isFinite(left)) return;
    const timer = setTimeout(() => setExpired(true), Math.max(0, left));
    return () => clearTimeout(timer);
  }, [expiresAt]);
  return expired;
}
