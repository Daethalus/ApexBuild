import {
  CheckIcon,
  CopyIcon,
  DownloadIcon,
  FileArchiveIcon,
  FileCodeIcon,
  FileIcon,
  FileImageIcon,
  FileSpreadsheetIcon,
  FileTextIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useState } from "react";

import { usePromptInputAttachments } from "@/components/ai-elements/prompt-input";
import { Button, buttonVariants } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { canCopyImages, copyImage } from "@/lib/copy-image";
import { fileUrl } from "@/lib/sessions/client";
import { cn } from "@/lib/utils";
import {
  type FileAttachment,
  formatBytes,
  isPreviewableImage,
} from "@apex/protocol/files";

const CODE_TYPES = new Set([
  "application/javascript",
  "application/json",
  "application/sql",
  "application/toml",
  "application/x-ndjson",
  "application/x-sh",
  "application/xml",
  "application/x-python",
  "application/yaml",
]);

const SPREADSHEET_TYPES = new Set([
  "application/vnd.ms-excel",
  "application/vnd.oasis.opendocument.spreadsheet",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
]);

const ARCHIVE_TYPES = new Set([
  "application/gzip",
  "application/x-7z-compressed",
  "application/x-rar-compressed",
  "application/x-tar",
  "application/zip",
]);

/** The type icon of a file, used by the composer's chips and the message's cards. */
export function FileTypeIcon({ className, type }: { className?: string; type: string }) {
  const props = { "aria-hidden": true, className };
  const contentType = type.toLowerCase();
  if (contentType.startsWith("image/")) return <FileImageIcon {...props} />;
  if (
    contentType === "text/csv" ||
    contentType === "text/tab-separated-values" ||
    SPREADSHEET_TYPES.has(contentType)
  )
    return <FileSpreadsheetIcon {...props} />;
  if (ARCHIVE_TYPES.has(contentType)) return <FileArchiveIcon {...props} />;
  if (contentType === "application/pdf") return <FileTextIcon {...props} />;
  if (contentType.startsWith("text/") || CODE_TYPES.has(contentType))
    return <FileCodeIcon {...props} />;
  return <FileIcon {...props} />;
}

/**
 * The files the composer will send, above its textarea. Must be rendered inside
 * a `PromptInput`: it reads and removes that input's attachments.
 */
export function ComposerAttachments() {
  const { files, remove } = usePromptInputAttachments();
  if (files.length === 0) return null;

  return (
    <div className="flex w-full flex-wrap items-center gap-1.5">
      {files.map((file) => {
        const name = file.filename ?? "file";
        return (
          <span
            className="flex min-w-0 max-w-56 items-center gap-1.5 rounded-md border bg-muted/40 py-0.5 pr-0.5 pl-1 text-xs"
            key={file.id}
          >
            {isPreviewableImage(file.mediaType) ? (
              <img alt={name} className="size-5 shrink-0 rounded-sm object-cover" src={file.url} />
            ) : (
              <FileTypeIcon
                className="size-3.5 shrink-0 text-muted-foreground"
                type={file.mediaType}
              />
            )}
            <span className="min-w-0 flex-1 truncate" title={name}>
              {name}
            </span>
            <AttachmentSize url={file.url} />
            <button
              aria-label={`Remove ${name}`}
              className="flex size-5 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:bg-muted hover:text-foreground"
              onClick={() => remove(file.id)}
              type="button"
            >
              <XIcon className="size-3" />
            </button>
          </span>
        );
      })}
    </div>
  );
}

/**
 * A chip's size. `PromptInput` keeps only a `blob:` URL per attachment, so the
 * size is read from the blob once; until then (and if it fails) the chip shows
 * just the name.
 */
function AttachmentSize({ url }: { url: string }) {
  const [size, setSize] = useState<number | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetch(url)
      .then((res) => res.blob())
      .then(
        (blob) => {
          if (!cancelled) setSize(blob.size);
        },
        () => {} // Cosmetic: the chip keeps its name and icon.
      );
    return () => {
      cancelled = true;
    };
  }, [url]);

  if (size === null) return null;
  return (
    <span className="shrink-0 text-muted-foreground">{formatBytes(size)}</span>
  );
}

/**
 * The files attached to a message: image thumbnails that open an in-page
 * viewer, and cards with a download link.
 */
export function MessageAttachments({
  attachments,
  align = "start",
}: {
  attachments: FileAttachment[];
  /** `end` for the user's messages, which sit on the right. */
  align?: "start" | "end";
}) {
  const [viewing, setViewing] = useState<FileAttachment | null>(null);

  if (attachments.length === 0) return null;

  return (
    <>
      <div
        className={cn("flex flex-wrap gap-2", align === "end" ? "justify-end" : "justify-start")}
      >
        {attachments.map((attachment) =>
          isPreviewableImage(attachment.contentType) ? (
            <button
              aria-haspopup="dialog"
              aria-label={`View ${attachment.name}`}
              className="block cursor-zoom-in overflow-hidden rounded-lg border outline-none transition-shadow hover:ring-2 hover:ring-ring/40 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
              key={attachment.id}
              onClick={() => setViewing(attachment)}
              title={attachment.name}
              type="button"
            >
              <img
                alt={attachment.name}
                className="max-h-[200px] max-w-[240px] object-cover"
                loading="lazy"
                src={fileUrl(attachment.id)}
              />
            </button>
          ) : (
            <div
              className="flex min-w-0 max-w-72 items-center gap-2 rounded-lg border bg-muted/30 px-2.5 py-1.5"
              key={attachment.id}
            >
              <FileTypeIcon
                className="size-4 shrink-0 text-muted-foreground"
                type={attachment.contentType}
              />
              <span className="min-w-0 flex-1">
                <a
                  className="block truncate text-xs hover:underline"
                  href={fileUrl(attachment.id)}
                  rel="noreferrer"
                  target="_blank"
                  title={attachment.name}
                >
                  {attachment.name}
                </a>
                <span className="text-muted-foreground text-xs">
                  {formatBytes(attachment.size)}
                </span>
              </span>
              <a
                aria-label={`Download ${attachment.name}`}
                className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
                download
                href={fileUrl(attachment.id, { download: true })}
                title={`Download ${attachment.name}`}
              >
                <DownloadIcon className="size-3.5" />
              </a>
            </div>
          )
        )}
      </div>

      <Dialog
        onOpenChange={(open) => {
          if (!open) setViewing(null);
        }}
        open={viewing !== null}
      >
        {viewing && (
          <DialogContent className="w-fit min-w-[min(20rem,calc(100vw-2rem))] max-w-[min(56rem,calc(100vw-2rem))] gap-3 sm:max-w-[min(56rem,calc(100vw-2rem))]">
            <DialogHeader className="min-w-0">
              <DialogTitle className="truncate pr-8" title={viewing.name}>
                {viewing.name}
              </DialogTitle>
              <DialogDescription className="sr-only">
                Image attachment preview
              </DialogDescription>
            </DialogHeader>
            <div className="flex min-h-0 min-w-0 items-center justify-center overflow-hidden rounded-lg bg-muted/40">
              <img
                alt={viewing.name}
                className="block max-h-[calc(100dvh-10rem)] max-w-full object-contain"
                src={fileUrl(viewing.id)}
              />
            </div>
            <DialogFooter className="sm:justify-between">
              <span className="self-center text-muted-foreground text-xs">
                {formatBytes(viewing.size)}
              </span>
              <div className="flex gap-2 max-sm:*:flex-1">
                {canCopyImages() && <CopyImageButton url={fileUrl(viewing.id)} />}
                <a
                  className={buttonVariants({ variant: "outline", size: "sm" })}
                  download
                  href={fileUrl(viewing.id, { download: true })}
                >
                  <DownloadIcon className="size-3.5" />
                  Download
                </a>
              </div>
            </DialogFooter>
          </DialogContent>
        )}
      </Dialog>
    </>
  );
}

/** The desktop app has no "Copy image" of a browser's right-click menu. */
function CopyImageButton({ url }: { url: string }) {
  const [result, setResult] = useState<"copied" | "failed" | null>(null);

  useEffect(() => {
    if (!result) return;
    const timer = setTimeout(() => setResult(null), 1500);
    return () => clearTimeout(timer);
  }, [result]);

  const copy = () =>
    copyImage(url).then(
      () => setResult("copied"),
      () => setResult("failed")
    );

  return (
    <Button onClick={() => void copy()} size="sm" variant="outline">
      {result === "copied" ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
      <span aria-live="polite">
        {result === "copied" ? "Copied" : result === "failed" ? "Couldn't copy" : "Copy image"}
      </span>
    </Button>
  );
}
