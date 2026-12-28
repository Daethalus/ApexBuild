import { CheckIcon } from "lucide-react";
import { type KeyboardEvent, useEffect, useLayoutEffect, useRef } from "react";

import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";

export type SaveStatus = "idle" | "saving" | "saved";

/** Ctrl+S or ⌘S saves the form it is on. */
export const submitOnSave = (event: KeyboardEvent<HTMLFormElement>) => {
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
    event.preventDefault();
    event.currentTarget.requestSubmit();
  }
};

/** The bar at the end of a settings form: there while something is unsaved, and for a moment after. */
export function SaveBar({
  dirty,
  status,
  error,
  onDiscard,
  onIdle,
}: {
  dirty: boolean;
  status: SaveStatus;
  error: string | null;
  onDiscard: () => void;
  /** "Changes saved" was shown long enough. */
  onIdle: () => void;
}) {
  const saving = status === "saving";
  const focused = useRef<Element | null>(null);

  // Fields are disabled while saving, which takes the focus away. Give it back.
  useLayoutEffect(() => {
    if (saving) focused.current = document.activeElement;
    else if (document.activeElement === document.body && focused.current instanceof HTMLElement) focused.current.focus();
    if (!saving) focused.current = null;
  }, [saving]);

  useEffect(() => {
    if (status !== "saved") return;
    const timer = setTimeout(onIdle, 2000);
    return () => clearTimeout(timer);
  }, [status, onIdle]);

  // Unsaved edits: ask before the tab closes.
  useEffect(() => {
    if (!dirty) return;
    const onBeforeUnload = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [dirty]);

  return (
    <>
      <p aria-live="polite" className="sr-only">
        {error ?? (status === "saved" ? "Changes saved" : "")}
      </p>
      {(dirty || status !== "idle" || error) && (
        <div className="fade-in-0 slide-in-from-bottom-2 sticky bottom-6 z-10 flex animate-in items-center gap-3 rounded-xl border bg-popover py-2 pr-2 pl-4 text-popover-foreground shadow-lg duration-200">
          {status === "saved" && !dirty ? (
            <p className="flex items-center gap-2 py-1 text-sm">
              <CheckIcon className="size-4 text-emerald-600 dark:text-emerald-400" />Changes saved
            </p>
          ) : (
            <>
              <p className={error ? "min-w-0 flex-1 text-destructive text-sm" : "min-w-0 flex-1 text-sm"}>
                {error ?? "You have unsaved changes"}
              </p>
              <Button disabled={saving || !dirty} onClick={onDiscard} type="button" variant="ghost">Discard</Button>
              <Button disabled={saving || !dirty} type="submit">
                {saving && <Spinner />}{saving ? "Saving…" : "Save changes"}
              </Button>
            </>
          )}
        </div>
      )}
    </>
  );
}
