// A prompt textarea that understands workflow variables: `{{Node.output}}`
// tokens are highlighted (red when they can't be read there), typing `{{`
// offers the nodes that run before this one, typing `{{Node.output` offers
// paths to one value of its JSON output (`.webhook.body.email`), and the
// chips under it insert a variable at the cursor.
//
// The highlights are a backdrop with the same text and metrics as the
// textarea, drawn behind its transparent background. The textarea grows with
// its content instead of scrolling, so both always wrap at the same width.
import { BotIcon, BracesIcon, CircleAlertIcon } from "lucide-react";
import {
  type KeyboardEvent,
  type ReactNode,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { cn } from "@/lib/utils";
import {
  findWorkflowVariables,
  type WorkflowVariableIssue,
  workflowNameKey,
  workflowOutputVariable,
} from "@apex/protocol/workflows";

/** A node whose output this prompt may read. */
export type VariableSource = {
  id: string;
  name: string;
  /**
   * Paths into its output worth offering after `.output` (`.webhook.body`),
   * from the output's known shape and its latest run; empty when unknown.
   */
  paths: string[];
};

/** One row of the suggestion list: a node's whole output, or one path into it. */
type Suggestion = { key: string; source: VariableSource; path: string };

/** Where `.output` ends the node name in a variable being typed. */
const OUTPUT_BOUNDARY = /\.\s*output(?=\s*(?:$|[.[]))/;
/** Most paths listed at once; typing more of the path narrows them. */
const MAX_PATH_SUGGESTIONS = 40;

const TEXT = "px-3 py-2.5 text-sm leading-6 whitespace-pre-wrap break-words";
const MIN_HEIGHT = 168;

export function PromptEditor({
  id,
  value,
  onChange,
  sources,
  issues,
  maxLength,
  placeholder,
}: {
  id: string;
  value: string;
  onChange: (value: string) => void;
  /** Nodes that run before this one, in a sensible order. */
  sources: VariableSource[];
  /** This node's variable issues, as `workflowVariableIssues` reports them. */
  issues: WorkflowVariableIssue[];
  maxLength: number;
  placeholder?: string;
}) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  /** The last selection the textarea had; chips insert there (at the end before any). */
  const selectionRef = useRef<{ start: number; end: number } | null>(null);
  /** The caret while the textarea has focus; null hides the suggestions. */
  const [caret, setCaret] = useState<number | null>(null);
  const [active, setActive] = useState(0);
  const [dismissedAt, setDismissedAt] = useState<number | null>(null);

  useLayoutEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    textarea.style.height = "0px";
    textarea.style.height = `${Math.max(textarea.scrollHeight, MIN_HEIGHT)}px`;
  }, [value]);

  // `{{` typed before the caret, not closed yet: the start of a variable.
  // Once `.output` follows a name, what comes after it is a path (`path`).
  const query = useMemo(() => {
    if (caret === null || caret === dismissedAt) return null;
    const match = /\{\{([^{}\n]*)$/.exec(value.slice(0, caret));
    if (!match) return null;
    const inner = match[1];
    const boundary = OUTPUT_BOUNDARY.exec(inner);
    const named = boundary ? inner.slice(0, boundary.index).trim() : "";
    if (boundary && named) {
      const path = inner.slice(boundary.index + boundary[0].length).trim();
      return { start: match.index, typed: named, path };
    }
    const typed = inner.replace(/\.[A-Za-z_]*$/, "");
    return { start: match.index, typed, path: null };
  }, [value, caret, dismissedAt]);

  /** The node a path is being typed for; null while a name is typed. */
  const pathSource = useMemo(() => {
    if (query?.path == null) return null;
    const key = workflowNameKey(query.typed);
    return sources.find((source) => workflowNameKey(source.name) === key) ?? null;
  }, [query, sources]);

  const suggestions = useMemo((): Suggestion[] => {
    if (!query) return [];
    if (query.path !== null) {
      if (!pathSource) return [];
      const typed = query.path.toLowerCase();
      return ["", ...pathSource.paths]
        .filter((path) => path.toLowerCase().startsWith(typed))
        .slice(0, MAX_PATH_SUGGESTIONS)
        .map((path) => ({ key: `${pathSource.id}:${path}`, source: pathSource, path }));
    }
    const typed = workflowNameKey(query.typed);
    return sources
      .filter((source) => workflowNameKey(source.name).includes(typed))
      .map((source) => ({ key: source.id, source, path: "" }));
  }, [query, pathSource, sources]);

  // A path with nothing to offer (a free-text reply, a key typed past every
  // known one) closes the list instead of saying no node matches.
  const listOpen = !!query && (query.path === null || !pathSource || suggestions.length > 0);

  /** A path variable for the help line, from the first source that has paths. */
  const pathExample = useMemo(() => {
    const source = sources.find((item) => item.paths.length) ?? sources[0];
    if (!source) return null;
    // The first offered path (the main section, e.g. `.webhook.body`), taken
    // as deep as a sample goes; `.field` when nothing is known.
    const [first = ""] = source.paths;
    const depth = (path: string) => path.split(/[.[]/).length;
    const path = source.paths
      .filter((item) => item.startsWith(first))
      .reduce((best, item) => (depth(item) > depth(best) ? item : best), first);
    return workflowOutputVariable(source.name, path || ".field");
  }, [sources]);

  const badStarts = useMemo(() => new Set(issues.map((issue) => issue.start)), [issues]);

  const backdrop = useMemo(() => {
    const parts: ReactNode[] = [];
    let at = 0;
    for (const variable of findWorkflowVariables(value)) {
      if (variable.start > at) parts.push(value.slice(at, variable.start));
      parts.push(
        <mark
          className={cn(
            "rounded-[3px] text-transparent shadow-[0_0_0_1px]",
            badStarts.has(variable.start)
              ? "bg-destructive/20 shadow-destructive/60"
              : "bg-violet-500/20 shadow-violet-500/45"
          )}
          key={variable.start}
        >
          {variable.text}
        </mark>
      );
      at = variable.end;
    }
    parts.push(value.slice(at));
    // A trailing newline needs a character after it to take up its line.
    parts.push("​");
    return parts;
  }, [value, badStarts]);

  const focusAt = (position: number) => {
    requestAnimationFrame(() => {
      const textarea = textareaRef.current;
      if (!textarea) return;
      textarea.focus();
      textarea.setSelectionRange(position, position);
      selectionRef.current = { start: position, end: position };
      setCaret(position);
    });
  };

  /** Replace `from..to` with the variable for `name` (and `path`) and put the caret after it. */
  const insert = (name: string, from: number, to: number, path = "") => {
    const variable = workflowOutputVariable(name, path);
    // Swallow a closing `}}` the user already typed after the caret.
    const rest = value.slice(to);
    const closing = /^[^{}\n]*\}\}/.exec(rest)?.[0].length ?? 0;
    const tail = query && from === query.start ? rest.slice(closing) : rest;
    const next = value.slice(0, from) + variable + tail;
    if (next.length > maxLength) return;
    onChange(next);
    focusAt(from + variable.length);
  };

  const insertAtCursor = (name: string) => {
    const selection = selectionRef.current;
    const start = Math.min(selection?.start ?? value.length, value.length);
    const end = Math.min(selection?.end ?? value.length, value.length);
    insert(name, start, end);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (!query || !listOpen) return;
    if (event.key === "Escape") {
      event.preventDefault();
      setDismissedAt(caret);
      return;
    }
    if (!suggestions.length) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : -1;
      setActive((index) => (index + step + suggestions.length) % suggestions.length);
    } else if (event.key === "Enter" || event.key === "Tab") {
      event.preventDefault();
      const pick = suggestions[Math.min(active, suggestions.length - 1)];
      insert(pick.source.name, query.start, caret ?? value.length, pick.path);
    }
  };

  const syncCaret = () => {
    const textarea = textareaRef.current;
    if (!textarea || document.activeElement !== textarea) return;
    selectionRef.current = { start: textarea.selectionStart, end: textarea.selectionEnd };
    setCaret(textarea.selectionStart);
  };

  return (
    <div className="space-y-2">
      <div className="relative">
        <div
          className={cn(
            "relative rounded-lg border border-input bg-transparent transition-colors focus-within:border-ring focus-within:ring-3 focus-within:ring-ring/50 dark:bg-input/30",
            issues.length > 0 && "border-destructive/50"
          )}
        >
          <div aria-hidden className={cn(TEXT, "pointer-events-none absolute inset-0 text-transparent")}>
            {backdrop}
          </div>
          <textarea
            aria-describedby={`${id}-help`}
            className={cn(
              TEXT,
              "relative block w-full resize-none overflow-hidden bg-transparent text-foreground outline-none placeholder:text-muted-foreground"
            )}
            id={id}
            maxLength={maxLength}
            onBlur={() => setCaret(null)}
            onChange={(event) => {
              const textarea = event.currentTarget;
              onChange(textarea.value);
              selectionRef.current = { start: textarea.selectionStart, end: textarea.selectionEnd };
              setCaret(textarea.selectionStart);
              setActive(0);
              setDismissedAt(null);
            }}
            onFocus={syncCaret}
            onKeyDown={onKeyDown}
            onSelect={syncCaret}
            placeholder={placeholder}
            ref={textareaRef}
            spellCheck
            value={value}
          />
        </div>

        {query && listOpen && (
          <div
            className="absolute inset-x-0 top-full z-20 mt-1 max-h-72 overflow-y-auto rounded-lg border bg-popover p-1 text-popover-foreground shadow-lg"
            role="listbox"
          >
            <p className="px-2 pt-1 pb-1.5 font-medium text-[11px] text-muted-foreground">
              {pathSource ? `Insert from ${pathSource.name}'s output…` : "Insert the output of…"}
            </p>
            {suggestions.length ? (
              suggestions.map((suggestion, index) => (
                <button
                  aria-selected={index === active}
                  className={cn(
                    "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm",
                    index === active ? "bg-muted" : "hover:bg-muted/60"
                  )}
                  key={suggestion.key}
                  // Keep the focus (and the caret) in the textarea.
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() =>
                    insert(suggestion.source.name, query.start, caret ?? value.length, suggestion.path)
                  }
                  onMouseEnter={() => setActive(index)}
                  role="option"
                  type="button"
                >
                  {pathSource ? (
                    <>
                      <BracesIcon className="size-3.5 shrink-0 text-violet-600 dark:text-violet-400" />
                      <span className="truncate font-mono text-xs">
                        .output{suggestion.path}
                      </span>
                      {!suggestion.path && (
                        <span className="ml-auto shrink-0 text-[10px] text-muted-foreground">
                          whole output
                        </span>
                      )}
                    </>
                  ) : (
                    <>
                      <BotIcon className="size-3.5 shrink-0 text-violet-600 dark:text-violet-400" />
                      <span className="truncate">{suggestion.source.name}</span>
                      <span className="ml-auto truncate font-mono text-[10px] text-muted-foreground">
                        .output
                      </span>
                    </>
                  )}
                </button>
              ))
            ) : (
              <p className="px-2 pb-1.5 text-muted-foreground text-xs">
                {sources.length
                  ? "No earlier node matches."
                  : "No node runs before this one yet. Connect one upstream to read its output."}
              </p>
            )}
          </div>
        )}
      </div>

      {issues.length > 0 && (
        <ul className="space-y-1">
          {issues.map((issue) => (
            <li className="flex gap-1.5 text-destructive text-xs" key={`${issue.start}`}>
              <CircleAlertIcon className="mt-px size-3.5 shrink-0" />
              <span>
                <code className="rounded bg-destructive/10 px-1 font-mono text-[11px]">
                  {issue.text}
                </code>{" "}
                can&apos;t be read here: {issue.message}.
              </span>
            </li>
          ))}
        </ul>
      )}

      <div className="flex items-start justify-between gap-3" id={`${id}-help`}>
        <div className="min-w-0 space-y-1.5">
          <p className="flex items-center gap-1 text-muted-foreground text-xs">
            <BracesIcon className="size-3.5" />
            {sources.length
              ? "Read an earlier node's output — click to insert, or type {{"
              : "Nodes connected before this one can be read here with {{Node name.output}}."}
          </p>
          {pathExample && (
            <p className="text-muted-foreground text-xs">
              Add a path to read one value of a JSON output:{" "}
              <code className="rounded bg-muted px-1 font-mono text-[11px]">{pathExample}</code>
            </p>
          )}
          {sources.length > 0 && (
            <div className="flex flex-wrap gap-1">
              {sources.map((source) => (
                <button
                  className="inline-flex max-w-full items-center gap-1 rounded-md border border-violet-500/25 bg-violet-500/10 px-1.5 py-0.5 font-mono text-[11px] text-violet-700 transition-colors hover:border-violet-500/50 hover:bg-violet-500/20 dark:text-violet-300"
                  key={source.id}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => insertAtCursor(source.name)}
                  title={`Insert ${workflowOutputVariable(source.name)}`}
                  type="button"
                >
                  <span className="truncate">{source.name}</span>
                  <span className="opacity-60">.output</span>
                </button>
              ))}
            </div>
          )}
        </div>
        <p className="shrink-0 text-muted-foreground text-[11px] tabular-nums">
          {value.length.toLocaleString()} / {maxLength.toLocaleString()}
        </p>
      </div>
    </div>
  );
}
