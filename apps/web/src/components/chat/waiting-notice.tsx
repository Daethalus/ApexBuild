import { HourglassIcon } from "lucide-react";
import type { ReactNode } from "react";

import { Message, MessageContent } from "@/components/ai-elements/message";
import { useCurrentUser } from "@/components/auth/current-user-provider";
import Link from "@/lib/link";
import { workspaceHref } from "@/lib/workspaces/links";
import { useWorkspaceSlug } from "@/lib/workspaces/use-workspace";

/**
 * Why a run that no worker has claimed yet still waits, in the server's words
 * (`queue-notice.ts`). It never fails for that: it starts once one claims it.
 * The page it names is a link for those who may open it.
 */
export function WaitingNotice({ children: text }: { children: string }) {
  const { user } = useCurrentUser();
  const workspace = useWorkspaceSlug();
  const workers = user.serverAdmin ? "/settings/workers" : null;
  const pages: [name: string, href: string | null][] = [
    ["Server settings → Workers", workers],
    ["Settings → This computer", workers],
    ["Workspace settings → Image", workspace && workspaceHref(workspace, "/settings/image")],
  ];
  const [name, href] = pages.find(([name]) => text.includes(name)) ?? [null, null];
  let content: ReactNode = text;
  if (name && href) {
    const at = text.indexOf(name);
    content = (
      <>
        {text.slice(0, at)}
        <Link className="text-foreground underline underline-offset-4" href={href}>
          {name}
        </Link>
        {text.slice(at + name.length)}
      </>
    );
  }
  return (
    <Message from="assistant">
      <MessageContent>
        <p className="flex items-start gap-2 text-muted-foreground text-sm" role="status">
          <HourglassIcon className="mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-400" />
          <span className="min-w-0 break-words">{content}</span>
        </p>
      </MessageContent>
    </Message>
  );
}
