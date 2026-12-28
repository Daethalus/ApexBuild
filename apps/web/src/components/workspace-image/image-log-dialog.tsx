import { useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";
import { workspaceImageApi } from "@/lib/workspaces/image";
import type { WorkerImage } from "@apex/protocol/workspace-image";

import { ImageStateBadge, isGoing } from "./image-state";

/** How often the log of an image that is being made is read. */
const POLL_MS = 2_000;

/**
 * What a worker wrote while it made the image. It follows the end until the
 * reader scrolls up, and is read until the image is done.
 */
export function ImageLogDialog({
  workspace,
  image,
  imageId,
  workerName,
  pulls,
  onClose,
}: {
  workspace: string;
  image: WorkerImage;
  /** A new one (saved, rebuilt) starts a new log. */
  imageId: string | null;
  workerName: string;
  pulls: boolean;
  onClose: () => void;
}) {
  const { workerId, state } = image;
  const [log, setLog] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [follow, setFollow] = useState(true);
  const boxRef = useRef<HTMLDivElement>(null);
  const going = isGoing(state);

  // Once more when it is done, for the lines since the last read.
  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = async () => {
      try {
        const next = await workspaceImageApi.log(workspace, workerId);
        if (cancelled) return;
        setLog(next.log);
        setError(null);
      } catch (err) {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : "Couldn't load the log.");
      }
      if (going) timer = setTimeout(() => void read(), POLL_MS);
    };
    void read();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [workspace, workerId, imageId, going]);

  useEffect(() => {
    const box = boxRef.current;
    if (follow && box) box.scrollTop = box.scrollHeight;
  }, [log, follow]);

  const onScroll = () => {
    const box = boxRef.current;
    if (box) setFollow(box.scrollHeight - box.scrollTop - box.clientHeight < 24);
  };

  return (
    <Dialog onOpenChange={(open) => !open && onClose()} open>
      <DialogContent className="sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle className="flex flex-wrap items-center gap-2">
            Log
            <ImageStateBadge pulls={pulls} state={state} />
          </DialogTitle>
          <DialogDescription>
            What {workerName} wrote while it {pulls ? "pulled" : "built"} the image.
          </DialogDescription>
        </DialogHeader>

        {error && (
          <p
            className="rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-destructive text-sm"
            role="alert"
          >
            Couldn&apos;t load the log: {error}
          </p>
        )}

        <div
          aria-label="Log"
          className="max-h-[55vh] min-h-40 min-w-0 overflow-auto overscroll-contain whitespace-pre-wrap break-words rounded-lg border bg-muted/40 p-3 font-mono text-xs leading-relaxed focus-visible:outline-2 focus-visible:outline-ring"
          onScroll={onScroll}
          ref={boxRef}
          role="log"
          tabIndex={0}
        >
          {log === null && !error ? (
            <span className="flex items-center gap-2 text-muted-foreground">
              <Spinner />
              Loading the log…
            </span>
          ) : (
            log || <span className="text-muted-foreground">Nothing yet.</span>
          )}
        </div>

        {image.error && (
          <p className="break-words rounded-md bg-destructive/10 px-3 py-2 text-destructive text-sm">{image.error}</p>
        )}

        <DialogFooter>
          <span className="mr-auto self-center text-muted-foreground text-xs">
            {!follow
              ? "Scrolled back; new lines aren't followed."
              : going
                ? "New lines show up by themselves."
                : "Showing the end of the log."}
          </span>
          <DialogClose render={<Button variant="outline" />}>Close</DialogClose>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
