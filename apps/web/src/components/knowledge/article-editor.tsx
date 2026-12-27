import { type FormEvent, type ReactNode, useRef, useState } from "react";

import { MessageResponse } from "@/components/ai-elements/message";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { useAdoptFieldText } from "@/lib/use-adopt-field-text";
import { cn } from "@/lib/utils";
import { KNOWLEDGE_LIMITS, type KnowledgeLevel } from "@apex/protocol/knowledge";

export type ArticleDraft = {
  title: string;
  summary: string;
  body: string;
  /** Who may read it: the workspace's agents, or the account's director. */
  level: KnowledgeLevel;
};

const levelLabel: Record<KnowledgeLevel, string> = {
  workspace: "Workspace",
  director: "Director",
};

const levelItems = (["workspace", "director"] as const).map((level) => ({
  value: level,
  label: levelLabel[level],
}));

/** The editor of a workspace article: title, one-line summary and a Markdown body with a preview. */
export function ArticleEditor({
  id,
  draft,
  onChange,
  onSubmit,
  error,
  footer,
  showLevel = false,
}: {
  /** The form's id, for submit buttons outside it (the page header's). */
  id: string;
  draft: ArticleDraft;
  onChange: (draft: ArticleDraft) => void;
  onSubmit: () => void;
  error?: ReactNode;
  /** Below the hints, e.g. a conflict notice. */
  footer?: ReactNode;
  /** Workspace admins choose the article's level; members always write workspace articles. */
  showLevel?: boolean;
}) {
  const [tab, setTab] = useState<"write" | "preview">("write");
  const titleRef = useRef<HTMLTextAreaElement>(null);
  const summaryRef = useRef<HTMLInputElement>(null);
  const bodyRef = useRef<HTMLTextAreaElement>(null);
  const update = (patch: Partial<ArticleDraft>) => onChange({ ...draft, ...patch });

  // Text typed before the page hydrated (the title is focused at once) or put
  // back by the browser isn't in the draft yet: without this, "Create article"
  // stays disabled under a title that is there.
  useAdoptFieldText({ title: titleRef, summary: summaryRef, body: bodyRef }, draft, update);

  const submit = (event?: FormEvent) => {
    event?.preventDefault();
    onSubmit();
  };

  return (
    <form
      className="mx-auto w-full max-w-3xl px-5 pt-8 pb-16 sm:px-10"
      id={id}
      noValidate
      onKeyDown={(e) => {
        if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
          e.preventDefault();
          submit();
        }
      }}
      onSubmit={submit}
    >
      <Textarea
        aria-label="Title"
        autoFocus
        className="min-h-0 resize-none overflow-hidden border-0 bg-transparent px-0 py-0 font-semibold text-2xl leading-tight tracking-tight shadow-none placeholder:text-muted-foreground/60 focus-visible:ring-0 md:text-2xl dark:bg-transparent"
        maxLength={KNOWLEDGE_LIMITS.title}
        onChange={(e) => update({ title: e.currentTarget.value })}
        onKeyDown={(e) => {
          // Titles are one line: Enter moves on to the summary.
          if (e.key === "Enter" && !e.metaKey && !e.ctrlKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            summaryRef.current?.focus();
          }
        }}
        placeholder="Article title"
        ref={titleRef}
        rows={1}
        value={draft.title}
      />

      <Input
        aria-label="Summary"
        className="mt-4"
        maxLength={KNOWLEDGE_LIMITS.summary}
        onChange={(e) => update({ summary: e.currentTarget.value })}
        placeholder="One line: what this article answers. Search shows it."
        ref={summaryRef}
        value={draft.summary}
      />

      {showLevel && (
        <div className="mt-4 flex flex-wrap items-center gap-x-3 gap-y-2">
          <span className="text-muted-foreground text-xs">Who can read it</span>
          <Select
            items={levelItems}
            onValueChange={(value) => {
              if (value === "workspace" || value === "director") update({ level: value });
            }}
            value={draft.level}
          >
            <SelectTrigger aria-label="Article level" size="sm">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="workspace">Workspace</SelectItem>
              <SelectItem value="director">Director</SelectItem>
            </SelectContent>
          </Select>
          <span className="text-muted-foreground text-xs">
            {draft.level === "director"
              ? "Only the account's director can read it; workspace agents never see it."
              : "Every agent of this workspace can search and read it."}
          </span>
        </div>
      )}

      <div className="mt-4 rounded-lg border bg-card/60 transition-[border-color,box-shadow] focus-within:border-ring focus-within:ring-3 focus-within:ring-ring/30">
        <div className="flex items-center gap-1 border-b px-2 py-1.5" role="tablist">
          {(["write", "preview"] as const).map((value) => (
            <button
              aria-selected={tab === value}
              className={cn(
                "rounded-md px-2 py-1 text-xs transition-colors",
                tab === value
                  ? "bg-muted font-medium text-foreground"
                  : "text-muted-foreground hover:text-foreground"
              )}
              key={value}
              onClick={() => setTab(value)}
              role="tab"
              type="button"
            >
              {value === "write" ? "Write" : "Preview"}
            </button>
          ))}
          <span className="ml-auto px-1 text-[11px] text-muted-foreground tabular-nums">
            {draft.body.length.toLocaleString()} / {KNOWLEDGE_LIMITS.body.toLocaleString()}
          </span>
        </div>
        {tab === "write" ? (
          <Textarea
            aria-label="Body"
            className="max-h-[65vh] min-h-72 resize-y border-0 bg-transparent px-3 py-2.5 font-mono text-sm leading-relaxed shadow-none focus-visible:ring-0 dark:bg-transparent"
            maxLength={KNOWLEDGE_LIMITS.body}
            onChange={(e) => update({ body: e.currentTarget.value })}
            placeholder="Write the article in Markdown: the how-to, the convention, the steps, with examples that work."
            ref={bodyRef}
            value={draft.body}
          />
        ) : (
          <div className="min-h-72 px-4 py-3 text-sm leading-relaxed">
            {draft.body.trim() ? (
              <MessageResponse>{draft.body}</MessageResponse>
            ) : (
              <p className="text-muted-foreground">Nothing to preview yet.</p>
            )}
          </div>
        )}
      </div>

      <p className="mt-3 text-muted-foreground text-xs">
        {draft.level === "director"
          ? "Director-level articles are for the account's director only: workspace agents never see them, and only workspace admins can write them. Don't put secrets here: model keys and git credentials have their own settings."
          : "Every agent in this workspace can read this. Don't put secrets here: model keys and git credentials have their own settings."}
      </p>
      {error && (
        <p className="mt-3 text-destructive text-sm" role="alert">
          {error}
        </p>
      )}
      {footer}
      <p className="mt-3 text-muted-foreground text-xs">
        Markdown · <kbd className="font-mono">Ctrl/⌘ Enter</kbd> to save
      </p>
    </form>
  );
}
