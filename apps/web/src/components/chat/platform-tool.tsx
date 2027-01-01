import {
  CheckCircleIcon,
  ChevronDownIcon,
  CircleIcon,
  LoaderCircleIcon,
  XCircleIcon,
} from "lucide-react";
import Link from "@/lib/link";

import {
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { sessionHref, taskHref, workspaceHref } from "@/lib/workspaces/links";
import { useWorkspaceSlug } from "@/lib/workspaces/use-workspace";
import { workerName } from "@/lib/workers/state";
import { connectorSlugOf, isConnectorToolName } from "@apex/protocol/connectors";
import type { ChatTool } from "@apex/protocol/sessions";
import type { WorkerListing, WorkspaceWorkerList } from "@apex/protocol/tools";

import { Tool, ToolContent, ToolDuration, ToolInput, ToolOutput } from "../ai-elements/tool";

/** Tools with a friendly one-line summary; list/get tools use the plain card. */
const SUMMARIZED = new Set<string>([
  // Kept for transcripts from before managers lost task creation.
  "create_task",
  "create_workspace_task",
  "update_task",
  "comment_on_task",
  "list_workers",
  "spawn_subagents",
  "cancel_subagent",
  "retry_subagent",
  "list_merges",
  "claim_merge",
  "finish_merge",
  "release_merge",
  "search_knowledge",
  "read_knowledge",
  "create_knowledge_article",
  "update_knowledge_article",
  "delete_knowledge_article",
  "list_connector_tools",
  "call_connector_tool",
]);

/** Whether a tool call gets a one-line summary: the ones above, and every connector tool (`<slug>__<tool>`). */
export const hasPlatformSummary = (name: string) => SUMMARIZED.has(name) || isConnectorToolName(name);

type TaskView = { number: number; id: string; title: string };
type SpawnView = {
  subagents: { id: string; sessionId?: string; agent: string; title: string; worker?: string }[];
};
type UpdateView = { task: TaskView; changes: string[] };
type RetryView = {
  sessionId: string;
  agent: string;
  title: string;
  attempt: number;
  maxAttempts: number;
  worker?: string;
};
type KnowledgeSearchView = { results: { article: string; title: string }[]; more?: boolean };
type KnowledgeReadView = { article: string; title: string; url?: string };
type KnowledgeWriteView = {
  article?: string;
  title?: string;
  url?: string;
  deleted?: boolean;
};
type MergeView = {
  repository: string;
  source: string;
  into: string;
  state: string;
};
type MergeQueueView = { merges: MergeView[]; more?: boolean };

type Summary = {
  title: string;
  link?: { href: string; label: string };
  items?: { key: string; href?: string; text: string }[];
};

/** A tool call the platform defined, rendered with a human header. */
export function PlatformTool({ tool }: { tool: ChatTool }) {
  const workspace = useWorkspaceSlug();
  const summary = summarize(tool, workspace);
  return (
    <Tool className="mb-3">
      <CollapsibleTrigger className="group flex w-full items-center gap-2 p-3 text-left">
        <StateIcon state={tool.state} />
        <span className="min-w-0 flex-1 truncate font-medium text-sm">{summary.title}</span>
        <ChevronDownIcon className="size-4 shrink-0 text-muted-foreground transition-transform group-data-[panel-open]:rotate-180" />
      </CollapsibleTrigger>
      {summary.link && (
        <div className="px-3 pb-2 pl-9">
          <Link
            className="text-muted-foreground text-xs underline-offset-4 hover:text-foreground hover:underline"
            href={summary.link.href}
          >
            {summary.link.label}
          </Link>
        </div>
      )}
      {summary.items && summary.items.length > 0 && (
        <ul className="space-y-0.5 px-3 pb-2 pl-9">
          {summary.items.map((item) => (
            <li className="truncate text-muted-foreground text-xs" key={item.key}>
              {item.href ? (
                <Link
                  className="underline-offset-4 hover:text-foreground hover:underline"
                  href={item.href}
                >
                  {item.text}
                </Link>
              ) : (
                item.text
              )}
            </li>
          ))}
        </ul>
      )}
      <CollapsibleContent>
        <ToolContent>
          <ToolDuration durationMs={tool.durationMs} />
          <ToolInput input={tool.input} />
          <ToolOutput errorText={tool.errorText} output={tool.output} />
        </ToolContent>
      </CollapsibleContent>
    </Tool>
  );
}

/** `send_file` is a runner tool, so it isn't in `PlatformToolName`, but it reads like one. */
export const isSendFile = (name: string) => name === "send_file";

/** A `send_file` call: one line saying what was (or is being) sent. */
export function SendFileTool({ tool }: { tool: ChatTool }) {
  const name = fileName(tool.input);
  const title =
    tool.state === "output-available"
      ? `Sent ${name}`
      : tool.state === "output-error" || tool.state === "output-denied"
        ? `Couldn't send ${name}`
        : `Sending ${name}`;

  return (
    <Tool className="mb-3">
      <CollapsibleTrigger className="group flex w-full items-center gap-2 p-3 text-left">
        <StateIcon state={tool.state} />
        <span className="min-w-0 flex-1 truncate font-medium text-sm">{title}</span>
        <ChevronDownIcon className="size-4 shrink-0 text-muted-foreground transition-transform group-data-[panel-open]:rotate-180" />
      </CollapsibleTrigger>
      {(tool.state === "output-error" || tool.state === "output-denied") && tool.errorText && (
        <p className="px-3 pb-2 pl-9 text-destructive text-xs">{tool.errorText}</p>
      )}
      <CollapsibleContent>
        <ToolContent>
          <ToolDuration durationMs={tool.durationMs} />
          <ToolInput input={tool.input} />
          <ToolOutput errorText={tool.errorText} output={tool.output} />
        </ToolContent>
      </CollapsibleContent>
    </Tool>
  );
}

/** `name` when the agent gave one, else the base name of `path`. */
function fileName(input: Record<string, unknown>): string {
  const name = input.name;
  if (typeof name === "string" && name) return name;
  const path = input.path;
  if (typeof path === "string" && path) return path.split(/[\\/]/).pop() || path;
  return "file";
}

function StateIcon({ state }: { state: ChatTool["state"] }) {
  switch (state) {
    case "output-error":
    case "output-denied":
      return <XCircleIcon className="size-4 shrink-0 text-destructive" />;
    case "output-available":
      return <CheckCircleIcon className="size-4 shrink-0 text-emerald-500" />;
    case "input-streaming":
    case "input-available":
    case "approval-requested":
    case "approval-responded":
      return <LoaderCircleIcon className="size-4 shrink-0 animate-spin text-sky-500" />;
    default:
      return <CircleIcon className="size-4 shrink-0 text-muted-foreground" />;
  }
}

/** An article's page. A director's session has no workspace to open it in. */
const articleHref = (workspace: string, article: string) =>
  workspace ? workspaceHref(workspace, `/knowledge/${encodeURIComponent(article)}`) : undefined;

const linkTo = (href: string | undefined) => (href ? { href, label: "Open" } : undefined);

function summarize(tool: ChatTool, workspace: string): Summary {
  const output = parse(tool.output);
  switch (tool.name) {
    case "create_task": {
      const task = (output as { task?: TaskView } | null)?.task;
      if (task) {
        return {
          title: `Created #${task.number} · ${task.title}`,
          link: {
            href: taskHref(task.id),
            label: `Open #${task.number}`,
          },
        };
      }
      return { title: "Creating a task" };
    }
    case "create_workspace_task": {
      const task = (output as { task?: TaskView } | null)?.task;
      if (task) {
        return {
          title: `Created #${task.number} · ${task.title}`,
          link: { href: taskHref(task.id), label: `Open #${task.number}` },
        };
      }
      return { title: "Creating a task" };
    }
    case "update_task": {
      const result = output as UpdateView | null;
      if (result?.task) {
        const changes = result.changes?.length ? `: ${result.changes.join(" · ")}` : "";
        return {
          title: `Updated #${result.task.number}${changes}`,
          link: {
            href: taskHref(result.task.id),
            label: `Open #${result.task.number}`,
          },
        };
      }
      return { title: "Updating a task" };
    }
    case "comment_on_task":
      return {
        title:
          tool.state === "output-available" && typeof tool.output === "string"
            ? tool.output
            : "Commenting on a task",
      };
    case "list_workers": {
      if (tool.state !== "output-available") {
        return {
          title:
            tool.state === "output-error" || tool.state === "output-denied"
              ? "Couldn't look at the workers"
              : "Looking at the workers",
        };
      }
      const listed = (output as WorkspaceWorkerList | null)?.workers;
      // A long listing reaches the chat cut short and no longer parses.
      if (!Array.isArray(listed)) return { title: "Looked at the workers" };
      return {
        title: `Looked at ${listed.length} worker${listed.length === 1 ? "" : "s"}`,
        items: listed.map((worker) => ({ key: worker.name, text: workerLine(worker) })),
      };
    }
    case "spawn_subagents": {
      const spawned = output as SpawnView | null;
      if (spawned?.subagents?.length) {
        const n = spawned.subagents.length;
        return {
          title: `Started ${n} subagent${n === 1 ? "" : "s"}`,
          items: spawned.subagents.map((s) => ({
            key: s.id,
            href: s.sessionId
              ? sessionHref(s.sessionId)
              : undefined,
            text: `${s.agent}: ${s.title}${onWorker(s.worker)}`,
          })),
        };
      }
      const count = Array.isArray(tool.input.subagents) ? tool.input.subagents.length : 0;
      return {
        title: count ? `Starting ${count} subagent${count === 1 ? "" : "s"}` : "Starting subagents",
      };
    }
    case "cancel_subagent":
      return {
        title:
          tool.state === "output-available" && typeof tool.output === "string"
            ? tool.output
            : "Cancelling a subagent",
      };
    case "retry_subagent": {
      const retried = output as RetryView | null;
      if (retried?.sessionId) {
        return {
          title: `Retrying ${retried.agent}: ${retried.title}${onWorker(retried.worker)} (attempt ${retried.attempt} of ${retried.maxAttempts})`,
          link: {
            href: sessionHref(retried.sessionId),
            label: "Open transcript",
          },
        };
      }
      return {
        title:
          tool.state === "output-error" || tool.state === "output-denied"
            ? "Couldn't retry the subagent"
            : "Retrying a subagent",
      };
    }
    case "list_merges": {
      const queue = output as MergeQueueView | null;
      if (tool.state !== "output-available") {
        return {
          title:
            tool.state === "output-error" || tool.state === "output-denied"
              ? "Couldn't read the merge queue"
              : "Reading the merge queue",
        };
      }
      const merges = Array.isArray(queue?.merges) ? queue.merges : [];
      return {
        title: merges.length
          ? `Merge queue: ${merges.length}${queue?.more ? "+" : ""} merge${merges.length === 1 && !queue?.more ? "" : "s"}`
          : "Merge queue: nothing queued",
        items: merges.map((merge) => ({
          key: `${merge.repository} ${merge.source}`,
          text: `${merge.repository}: ${merge.source} → ${merge.into} (${merge.state})`,
        })),
      };
    }
    case "claim_merge": {
      const claimed = (output as { merge?: MergeView } | null)?.merge;
      return {
        title: claimed
          ? `Claimed ${claimed.repository}: ${claimed.source} → ${claimed.into}`
          : tool.state === "output-available"
            ? "Claimed a merge"
            : "Claiming a merge",
      };
    }
    case "finish_merge":
      return {
        title:
          tool.state === "output-available" && typeof tool.output === "string"
            ? tool.output
            : tool.state === "output-error" || tool.state === "output-denied"
              ? "Couldn't finish the merge"
              : "Finishing a merge",
      };
    case "release_merge":
      return {
        title:
          tool.state === "output-available" && typeof tool.output === "string"
            ? tool.output
            : "Releasing a merge",
      };
    case "create_knowledge_article":
    case "update_knowledge_article": {
      const written = output as KnowledgeWriteView | null;
      const create = tool.name === "create_knowledge_article";
      const failed = tool.state === "output-error" || tool.state === "output-denied";
      if (tool.state === "output-available" && written?.article && written.title) {
        return {
          title: `${create ? "Created" : "Updated"} “${written.title}”`,
          link: linkTo(written.url ?? articleHref(workspace, written.article)),
        };
      }
      return {
        title: failed
          ? create
            ? "Couldn't create a knowledge base article"
            : "Couldn't update the knowledge base article"
          : create
            ? "Creating a knowledge base article"
            : "Updating a knowledge base article",
      };
    }
    case "delete_knowledge_article": {
      const removed = output as KnowledgeWriteView | null;
      const failed = tool.state === "output-error" || tool.state === "output-denied";
      if (tool.state === "output-available" && removed?.deleted) {
        return { title: `Deleted “${removed.title ?? removed.article ?? "article"}”` };
      }
      return {
        title: failed
          ? "Couldn't delete the knowledge base article"
          : "Deleting a knowledge base article",
      };
    }
    case "search_knowledge": {
      const query = typeof tool.input.query === "string" ? tool.input.query.trim() : "";
      const what = query ? ` for “${query}”` : "";
      if (tool.state !== "output-available") {
        return {
          title:
            tool.state === "output-error" || tool.state === "output-denied"
              ? `Couldn't search the knowledge base${what}`
              : `Searching the knowledge base${what}`,
        };
      }
      const parsed = output as KnowledgeSearchView | null;
      // A long result list reaches the chat cut short (the runner keeps the
      // start of each tool output): what it still names is listed, with a "+".
      const found: KnowledgeSearchView = Array.isArray(parsed?.results)
        ? parsed
        : { results: knowledgeRefs(tool.output), more: true };
      const n = found.results.length;
      const count = n ? `${n}${found.more ? "+" : ""} result${n === 1 && !found.more ? "" : "s"}` : "no results";
      return {
        title: `Searched the knowledge base${what}: ${count}`,
        items: found.results.map((result) => ({
          key: result.article,
          href: articleHref(workspace, result.article),
          text: result.title,
        })),
      };
    }
    case "read_knowledge": {
      // A whole article reaches the chat cut short, but its id and title come first.
      const read = (output as KnowledgeReadView | null)?.article
        ? (output as KnowledgeReadView)
        : knowledgeRefs(tool.output)[0];
      if (tool.state === "output-available" && read?.article && read.title) {
        return {
          title: `Read “${read.title}”`,
          link: linkTo(articleHref(workspace, read.article)),
        };
      }
      const id = typeof tool.input.article === "string" ? tool.input.article : "";
      return {
        title:
          tool.state === "output-error" || tool.state === "output-denied"
            ? `Couldn't read ${id ? `“${id}”` : "the article"}`
            : `Reading ${id ? `“${id}”` : "an article"}`,
      };
    }
    case "list_connector_tools": {
      const connector = typeof tool.input.connector === "string" ? tool.input.connector : "a connector";
      if (tool.state !== "output-available") {
        return {
          title:
            tool.state === "output-error" || tool.state === "output-denied"
              ? `Couldn't list the tools of ${connector}`
              : `Listing the tools of ${connector}`,
        };
      }
      const listed = output as { connector?: { name?: string }; tools?: { name: string }[] } | null;
      const label = listed?.connector?.name ?? connector;
      // A long listing reaches the chat cut short and no longer parses.
      if (!Array.isArray(listed?.tools)) return { title: `Listed the tools of ${label}` };
      return {
        title: `Listed ${listed.tools.length} tool${listed.tools.length === 1 ? "" : "s"} of ${label}`,
        items: listed.tools.slice(0, 20).map((item) => ({ key: item.name, text: item.name })),
      };
    }
    case "call_connector_tool":
      return connectorCallSummary(
        tool,
        typeof tool.input.tool === "string" ? tool.input.tool : "a tool",
        typeof tool.input.connector === "string" ? tool.input.connector : "a connector"
      );
    default:
      if (isConnectorToolName(tool.name)) {
        const connector = connectorSlugOf(tool.name) ?? "a connector";
        return connectorCallSummary(tool, tool.name.slice(connector.length + 2), connector);
      }
      return { title: tool.name };
  }
}

/** Where a subagent was put, when its manager chose. */
const onWorker = (worker: string | undefined) => (worker ? ` · on ${workerName(worker)}` : "");

/** E.g. "gpu-box: 2 of 4 slots in use · GPU · priority 10". */
function workerLine({ name, available, why, sessions, gpu, priority }: WorkerListing): string {
  return [
    `${workerName(name)}: ${available ? `${sessions.running} of ${sessions.max} slots in use` : (why ?? "not available")}`,
    ...(gpu.usable ? ["GPU"] : []),
    ...(priority ? [`priority ${priority}`] : []),
  ].join(" · ");
}

/** A connector tool's call (docs/connectors.md §8): which tool, on which connector. */
function connectorCallSummary(tool: ChatTool, name: string, connector: string): Summary {
  return {
    title:
      tool.state === "output-available"
        ? `Called ${name} on ${connector}`
        : tool.state === "output-error" || tool.state === "output-denied"
          ? `${name} on ${connector} failed`
          : `Calling ${name} on ${connector}`,
  };
}

/** `"article":"…","source":"…","title":"…"`, as the knowledge tools write each article's start. */
const KNOWLEDGE_REF =
  /"article":("(?:[^"\\]|\\.)*"),"source":"(?:apex|workspace)","title":("(?:[^"\\]|\\.)*")/g;

/** The articles a knowledge tool's output names, even when it was cut short and isn't JSON anymore. */
function knowledgeRefs(output: unknown): { article: string; title: string }[] {
  if (typeof output !== "string") return [];
  const refs: { article: string; title: string }[] = [];
  for (const match of output.matchAll(KNOWLEDGE_REF)) {
    try {
      refs.push({ article: JSON.parse(match[1]), title: JSON.parse(match[2]) });
    } catch {
      // A malformed string: skip it.
    }
  }
  return refs;
}

function parse(output: unknown): unknown {
  if (typeof output !== "string") return output;
  try {
    return JSON.parse(output);
  } catch {
    return output;
  }
}
