import { MenuIcon } from "lucide-react";
import type { ReactNode } from "react";

import { Button } from "@/components/ui/button";
import { useTitle } from "@/lib/page-title";

import { useAppSidebar } from "./app-shell";

/** `tabTitle` is the browser tab's: where `title` isn't just text, or doesn't say what the page shows. */
type Titles = { title: string; tabTitle?: string } | { title: ReactNode; tabTitle: string };

/** The top of every page, once on each. It also names the browser's tab. */
export function PageHeader({
  title,
  tabTitle,
  error,
  children,
}: Titles & {
  /** A short error shown next to the title. */
  error?: string | null;
  /** Right-aligned actions. */
  children?: ReactNode;
}) {
  const { openSidebar, hasSidebar } = useAppSidebar();
  useTitle(tabTitle ?? (title as string));

  return (
    <header className="flex h-14 shrink-0 items-center gap-2 border-b px-4">
      {hasSidebar && (
        <Button
          aria-label="Open sidebar"
          className="md:hidden"
          onClick={openSidebar}
          size="icon-sm"
          variant="ghost"
        >
          <MenuIcon className="size-4" />
        </Button>
      )}
      <h1 className="truncate font-medium text-sm">{title}</h1>
      {error && <p className="truncate text-destructive text-xs">{error}</p>}
      {children && (
        <div className="ml-auto flex items-center gap-2">{children}</div>
      )}
    </header>
  );
}
