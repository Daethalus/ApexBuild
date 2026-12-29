import { XIcon } from "lucide-react";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";

import { UserMenu } from "@/components/auth/user-menu";
import { Button } from "@/components/ui/button";
import { ModelUsage } from "@/components/usage/model-usage";
import { usePathname } from "@/lib/navigation";
import { cn } from "@/lib/utils";

const SidebarContext = createContext<{
  openSidebar: () => void;
  closeSidebar: () => void;
  hasSidebar: boolean;
}>({
  openSidebar: () => {},
  closeSidebar: () => {},
  hasSidebar: false,
});

/** Lets page headers open the mobile sidebar drawer, and what is in it close it. */
export const useAppSidebar = () => useContext(SidebarContext);

/**
 * The frame of every page but sign-in and settings outside a workspace: a
 * sidebar, which is a drawer on a phone, and the page beside it. `AccountShell`
 * and `WorkspaceShell` fill the sidebar; the page brings its `PageHeader`.
 */
export function AppShell({
  header,
  nav,
  sidebar,
  children,
}: {
  /** The top of the sidebar: where you are. */
  header: ReactNode;
  /** The sidebar's links, a `SidebarNav`. */
  nav: ReactNode;
  /** What fills the space below the links, and scrolls by itself. Without it the links scroll. */
  sidebar?: ReactNode;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);
  const openSidebar = useCallback(() => setOpen(true), []);
  useCloseOnNavigate(close);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && close();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [close, open]);

  return (
    <SidebarContext value={{ openSidebar, closeSidebar: close, hasSidebar: true }}>
      <div className="flex h-dvh w-full overflow-hidden bg-background">
        {open && (
          <div
            aria-hidden
            className="fixed inset-0 z-40 bg-black/40 md:hidden"
            onClick={close}
          />
        )}
        <aside
          className={cn(
            "fixed inset-y-0 left-0 z-50 flex w-64 shrink-0 flex-col border-r bg-sidebar text-sidebar-foreground transition-transform md:static md:translate-x-0",
            open ? "translate-x-0" : "-translate-x-full"
          )}
          data-open={open || undefined}
          data-slot="drawer"
          // A link to the page being shown doesn't navigate, but closes the drawer too.
          onClick={(event) => (event.target as Element).closest("a") && close()}
        >
          <div className="flex h-14 shrink-0 items-center gap-1 border-b px-2.5">
            {header}
            <Button
              aria-label="Close sidebar"
              className="ml-auto md:hidden"
              onClick={close}
              size="icon-sm"
              variant="ghost"
            >
              <XIcon className="size-4" />
            </Button>
          </div>

          {sidebar ? (
            <>
              {nav}
              <div className="flex min-h-0 flex-1 flex-col border-t">{sidebar}</div>
            </>
          ) : (
            <div className="min-h-0 flex-1 overflow-y-auto">{nav}</div>
          )}

          <div className="border-t p-2">
            <ModelUsage />
            <div className="flex items-center gap-2">
              <UserMenu />
            </div>
          </div>
        </aside>
        {children}
      </div>
    </SidebarContext>
  );
}

/** Closes the mobile drawer whenever the route changes. */
function useCloseOnNavigate(onNavigate: () => void) {
  const pathname = usePathname();
  const lastPath = useRef(pathname);
  useEffect(() => {
    if (pathname !== lastPath.current) {
      lastPath.current = pathname;
      onNavigate();
    }
  }, [pathname, onNavigate]);
}
