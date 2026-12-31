import type { ChatStatus, FileUIPart } from "ai";
import { PaperclipIcon, SquareIcon, TriangleAlertIcon } from "lucide-react";
import { type Dispatch, type KeyboardEvent, type ReactNode, type Ref, type SetStateAction, useRef } from "react";

import {
  PromptInput,
  PromptInputBody,
  PromptInputButton,
  PromptInputFooter,
  PromptInputHeader,
  PromptInputSubmit,
  PromptInputTextarea,
  PromptInputTools,
  usePromptInputAttachments,
} from "@/components/ai-elements/prompt-input";
import { AutonomyMenu } from "@/components/director/autonomy-menu";
import { Button } from "@/components/ui/button";
import Link from "@/lib/link";
import type { DirectorAgent } from "@apex/protocol/director";
import { type FileLimits, formatBytes } from "@apex/protocol/files";
import type { SessionAutonomy } from "@apex/protocol/sessions";

import { ComposerAttachments } from "./attachments";
import type { ComposerFile } from "./drafts";
import { isSendNow } from "./queued-messages";

/** A friendly explanation of a file the composer refused. */
function fileErrorMessage(
  err: { code: "max_files" | "max_file_size" | "accept" },
  limits: FileLimits | undefined
) {
  switch (err.code) {
    case "max_file_size":
      return limits
        ? `Files must be ${formatBytes(limits.maxBytes)} or smaller.`
        : "That file is too large.";
    case "max_files":
      return `You can attach at most ${limits?.maxPerMessage ?? 10} files to a message.`;
    case "accept":
      return "That file type can't be attached.";
  }
}


/** The composer's paperclip: opens the enclosing `PromptInput`'s file dialog. */
function AttachFilesButton() {
  const { openFileDialog } = usePromptInputAttachments();
  return (
    <PromptInputButton aria-label="Attach files" onClick={openFileDialog} tooltip="Attach files">
      <PaperclipIcon className="size-4" />
    </PromptInputButton>
  );
}

/** What the composer needs to write to the director instead of a workspace's agents. */
export type DirectorComposer = {
  autonomy: SessionAutonomy;
  onAutonomyChange: (next: SessionAutonomy) => void;
  savingAutonomy: boolean;
};

/**
 * Where a message is written. It stays mounted when what it is for changes, so
 * the text and the files do too.
 */
export function ChatComposer({
  value,
  onChange,
  attachments,
  onSend,
  onSendQueued,
  onStop,
  onError,
  status,
  ready,
  hasQueued,
  files,
  workspaceSelect,
  agentSelect,
  director,
  textareaRef,
}: {
  value: string;
  onChange: (text: string) => void;
  /** The files it holds, and what changes them. */
  attachments: [ComposerFile[], Dispatch<SetStateAction<ComposerFile[]>>];
  /**
   * Rejects when the message didn't go out: the text and files then stay.
   * `now`: to the agent while it replies, not after its reply.
   */
  onSend: (text: string, files: FileUIPart[], now: boolean) => Promise<void>;
  /** Send the messages that wait for the reply to end to the agent now. */
  onSendQueued: () => void;
  onStop: () => void;
  onError: (message: string) => void;
  status: ChatStatus;
  /** Whether a message can go out. */
  ready: boolean;
  /** A message waits for the reply to end. */
  hasQueued: boolean;
  files: FileLimits | undefined;
  workspaceSelect: ReactNode;
  agentSelect: ReactNode;
  /** Set while the session is, or will be, the director's. */
  director: DirectorComposer | null;
  textareaRef: Ref<HTMLTextAreaElement>;
}) {
  const attachedCount = attachments[0].length;
  const cannotSend = director
    ? !value.trim() || attachedCount > 0 || !ready
    : (!value.trim() && attachedCount === 0) || !ready;

  /** What is being submitted goes to the agent now. */
  const nowRef = useRef(false);
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    // The director has no queue and nothing reads a message while it works.
    if (director || !isSendNow(event)) return;
    event.preventDefault();
    if (!cannotSend) {
      nowRef.current = true;
      event.currentTarget.form?.requestSubmit();
    } else if (ready && status !== "ready" && hasQueued) {
      onSendQueued();
    }
  };

  return (
    <>
      <PromptInput
        attachments={attachments}
        globalDrop
        maxFiles={files?.maxPerMessage ?? 10}
        maxFileSize={files?.maxBytes}
        multiple
        onError={(err) => onError(fileErrorMessage(err, files))}
        onSubmit={(message) => {
          const now = nowRef.current;
          nowRef.current = false;
          return onSend(message.text, message.files, now);
        }}
      >

        {attachedCount > 0 && (
          <PromptInputHeader className="px-2.5 pt-2 pb-0">
            <ComposerAttachments />
          </PromptInputHeader>
        )}
        <PromptInputBody>
          <PromptInputTextarea
            onChange={(e) => onChange(e.currentTarget.value)}
            onKeyDown={onKeyDown}
            placeholder={director ? "Ask your director…" : "Message ApexBuild..."}
            ref={textareaRef}
            value={value}
          />
        </PromptInputBody>
        <PromptInputFooter>
          <PromptInputTools className="min-w-0 flex-1">
            {!director && <AttachFilesButton />}
            {workspaceSelect}
            {director ? (
              <>
                <AutonomyMenu
                  disabled={director.savingAutonomy}
                  onChange={director.onAutonomyChange}
                  value={director.autonomy}
                />
                <p className="hidden min-w-0 flex-1 truncate text-muted-foreground text-xs sm:block">
                  {status !== "ready"
                    ? "Working…"
                    : director.autonomy === "automatic"
                      ? "Automatic approval: destructive GitHub calls go through without asking."
                      : "Ask first: destructive GitHub calls wait for your confirmation."}
                </p>
              </>
            ) : (
              agentSelect
            )}
          </PromptInputTools>

          {director ? (
            // The director has no queue: while it works, the button stops it.
            <PromptInputSubmit
              disabled={status === "ready" && cannotSend}
              onStop={onStop}
              status={status}
            />
          ) : (
            <div className="flex shrink-0 items-center gap-1.5">
              {status !== "ready" && (
                <Button
                  aria-label="Stop"
                  onClick={onStop}
                  size="icon-sm"
                  title={
                    hasQueued
                      ? "Stop this reply; the queued message starts next"
                      : "Stop this reply"
                  }
                  type="button"
                  variant="outline"
                >
                  <SquareIcon className="size-3.5" />
                </Button>
              )}
              <PromptInputSubmit disabled={cannotSend} queueWhileGenerating status={status} />
            </div>
          )}
        </PromptInputFooter>
      </PromptInput>
      {director && attachedCount > 0 && (
        <p className="text-center text-muted-foreground text-xs" role="status">
          The director takes no files. Remove them to send your message, or pick a workspace.
        </p>
      )}
    </>
  );
}

/** Above the composer: the director has no model to run on. */
export function DirectorIssue({ director }: { director: DirectorAgent | null }) {
  if (!director?.issues.some((issue) => issue.level === "error")) return null;
  return (
    <p className="flex items-center gap-2 rounded-md bg-amber-500/10 px-2 py-1.5 text-amber-700 text-xs dark:text-amber-400">
      <TriangleAlertIcon className="size-3.5 shrink-0" />
      <span className="min-w-0 flex-1">
        Your director can&apos;t run yet: its runtime chain has no available model.
      </span>
      <Link className="shrink-0 underline underline-offset-4" href="/settings/director">
        Choose one
      </Link>
    </p>
  );
}
