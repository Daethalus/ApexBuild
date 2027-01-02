import {
  ArchiveIcon,
  ClipboardListIcon,
  HourglassIcon,
  PanelRightIcon,
  PinIcon,
  PinOffIcon,
  SettingsIcon,
  Share2Icon,
  SparklesIcon,
  Undo2Icon,
  WorkflowIcon,
} from "lucide-react";

import { Button, buttonVariants } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import Link from "@/lib/link";
import { cn } from "@/lib/utils";
import { sessionHref, taskHref } from "@/lib/workspaces/links";
import type { AgentDefinition } from "@apex/protocol/agents";
import type { SessionKind } from "@apex/protocol/sessions";

import { AgentModelLogo } from "../agents/model-icon";
import { PageHeader } from "../page-header";
import { WorkspaceTile } from "../workspaces/workspace-tile";
import type { ChatSession, SessionMeta } from "./use-chat-session";

const CHIP =
  "hidden items-center gap-1.5 rounded-full border px-2.5 py-1 text-muted-foreground text-xs sm:flex";

/** "Researcher: Compare SDK pricing" → "Researcher — Compare SDK pricing". */
function subagentHeading(title: string) {
  const at = title.indexOf(": ");
  return at > 0 ? `${title.slice(0, at)} — ${title.slice(at + 2)}` : title;
}

/** A transcript's workspace, as on a task's page. The other sessions have a composer that names it. */
function TranscriptWorkspace({ meta }: { meta: SessionMeta }) {
  if (!meta.workspace) return null;
  const { name } = meta.workspace;
  return (
    <span title={name}>
      <WorkspaceTile name={name} />
      <span className="sr-only">{name}</span>
    </span>
  );
}

/** The session's title; a task's or a subagent's leads back to where it came from. */
function HeaderTitle({ title, meta }: { title: string; meta: SessionMeta | null }) {
  if (meta?.kind === "task" && meta.task) {
    return (
      <span className="flex min-w-0 items-center gap-1.5">
        <Link
          className="shrink-0 text-muted-foreground hover:text-foreground"
          href={taskHref(meta.task.id)}
        >
          ← #{meta.task.number}
        </Link>
        <span className="truncate">{meta.task.title}</span>
      </span>
    );
  }
  if (meta?.kind === "subagent" && meta.parent) {
    return (
      <span className="flex min-w-0 items-center gap-1.5">
        <TranscriptWorkspace meta={meta} />
        <Link
          className="shrink-0 text-muted-foreground hover:text-foreground"
          href={sessionHref(meta.parent.sessionId)}
        >
          ← {meta.parent.title}
        </Link>
        <span className="text-muted-foreground">·</span>
        <span className="truncate">Subagent: {subagentHeading(title)}</span>
      </span>
    );
  }
  if (meta?.kind === "workflow") {
    return (
      <span className="flex min-w-0 items-center gap-1.5">
        <TranscriptWorkspace meta={meta} />
        <span className="truncate">{title}</span>
      </span>
    );
  }
  return title;
}

/** The session page's header: what the session is, and what can be done with it. */
export function ChatHeader({
  chat,
  title,
  kind,
  agent,
  onTogglePanel,
}: {
  chat: ChatSession;
  title: string;
  kind: SessionKind;
  /** The manager that replies here, or the agent that wrote the transcript. */
  agent: Pick<AgentDefinition, "name" | "runtimes"> | undefined;
  onTogglePanel: () => void;
}) {
  const { meta, pinned, pinning } = chat;
  const director = kind === "director";
  return (
    <PageHeader tabTitle={title || "Session"} title={<HeaderTitle meta={meta} title={title} />}>
      {kind === "task" && (
        <span
          className={CHIP}
          title="The conversation of the manager working on a task. Every member of the workspace can follow it and write here; it isn't on the sidebar."
        >
          <ClipboardListIcon className="size-3.5" />
          Task conversation
        </span>
      )}
      {kind === "workflow" && (
        <span
          className={CHIP}
          title="The conversation of a workflow's agent. Every member of the workspace can follow it, and the member the workflow runs as can write here; it isn't on the sidebar."
        >
          <WorkflowIcon className="size-3.5" />
          Workflow conversation
        </span>
      )}
      {director && (
        <span className={CHIP} title="Your director works across every workspace you can open.">
          <SparklesIcon className="size-3.5" />
          Director
        </span>
      )}
      {agent && (
        <span className={CHIP}>
          <AgentModelLogo
            agent={agent}
            className="size-3.5"
            fallback={<WorkflowIcon className="size-3.5" />}
          />
          {agent.name}
        </span>
      )}
      {chat.waitingForSubagents && (
        <span
          className="hidden items-center gap-1.5 rounded-full border border-amber-500/30 bg-amber-500/10 px-2.5 py-1 text-amber-700 text-xs sm:flex dark:text-amber-400"
          title="Subagents are still working; the manager is woken when the whole batch has finished."
        >
          <HourglassIcon className="size-3.5" />
          Waiting for subagents
        </span>
      )}
      {director && (
        <Link
          className={cn(buttonVariants({ size: "sm", variant: "ghost" }), "hidden sm:inline-flex")}
          href="/settings/director"
        >
          <SettingsIcon />
          Director settings
        </Link>
      )}
      {(meta?.kind === "chat" || meta?.kind === "director") && chat.loadState === "ready" && (
        <Button
          aria-label={pinned ? "Unpin session" : "Pin session to top"}
          disabled={pinning}
          onClick={() => void chat.togglePinned()}
          size="sm"
          variant="outline"
        >
          {pinning ? (
            <Spinner className="size-4" />
          ) : pinned ? (
            <PinOffIcon className="size-4" />
          ) : (
            <PinIcon className="size-4" />
          )}
          {pinned ? "Unpin" : "Pin"}
        </Button>
      )}
      {!director && (
        <>
          <Button size="sm" variant="outline">
            <Share2Icon className="size-4" />
            Share
          </Button>
          <Button
            aria-label="Toggle session panel"
            onClick={onTogglePanel}
            size="icon-sm"
            variant="ghost"
          >
            <PanelRightIcon className="size-4" />
          </Button>
        </>
      )}
    </PageHeader>
  );
}

/** Under the header: the session is archived, or continues by itself. */
export function ChatBanners({ chat }: { chat: ChatSession }) {
  const { meta, restoring } = chat;
  // The other kinds aren't on the sidebar anyway.
  const archived = meta?.archivedAt && (meta.kind === "chat" || meta.kind === "director");
  return (
    <>
      {archived && (
        <div className="flex items-center gap-2 border-b bg-muted/40 px-4 py-1.5 text-muted-foreground text-xs">
          <ArchiveIcon className="size-3.5 shrink-0" />
          <span>This session is archived and hidden from the sidebar.</span>
          <Button
            className="ml-auto"
            disabled={restoring}
            onClick={() => void chat.restoreArchived()}
            size="sm"
            variant="outline"
          >
            {restoring ? <Spinner className="size-3.5" /> : <Undo2Icon className="size-3.5" />}
            Restore
          </Button>
        </div>
      )}
      {chat.session?.activeRun?.trigger === "wake" && (
        <div className="border-b bg-muted/40 px-4 py-1.5 text-center text-muted-foreground text-xs">
          Continuing after subagents finished
        </div>
      )}
    </>
  );
}
