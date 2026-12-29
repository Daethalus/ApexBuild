import type { LucideIcon } from "lucide-react";

import Link from "@/lib/link";
import { usePathname } from "@/lib/navigation";
import { cn } from "@/lib/utils";

export type SidebarNavItem = {
  href: string;
  label: string;
  icon: LucideIcon;
  /** Unread items, shown at the end of the row when there are any. */
  count?: number;
};

/** How many unread items a link leads to; nothing at 0. */
function UnreadCount({ count }: { count: number }) {
  if (count === 0) return null;
  return (
    <span className="ml-auto shrink-0 rounded-full bg-primary px-1.5 py-0.5 font-medium text-[10px] text-primary-foreground tabular-nums leading-none">
      {count}
      <span className="sr-only"> unread</span>
    </span>
  );
}

/** A sidebar's links to its sections, with the one being shown marked. */
export function SidebarNav({
  label,
  heading = false,
  items,
}: {
  label: string;
  /** Show the label above the links. */
  heading?: boolean;
  items: SidebarNavItem[];
}) {
  const pathname = usePathname();
  return (
    <nav aria-label={label} className="space-y-0.5 p-3">
      {heading && (
        <p aria-hidden className="px-2 pb-1 font-medium text-muted-foreground text-xs">
          {label}
        </p>
      )}
      {items.map(({ href, label, icon: Icon, count = 0 }) => {
        const active =
          pathname === href || (href !== "/" && pathname.startsWith(`${href}/`));
        return (
          <Link
            aria-current={active ? "page" : undefined}
            className={cn(
              "flex items-center gap-2.5 rounded-md px-2 py-1.5 text-sm transition-colors hover:bg-sidebar-accent hover:text-sidebar-accent-foreground",
              active
                ? "bg-sidebar-accent font-medium text-sidebar-accent-foreground"
                : "text-sidebar-foreground/80"
            )}
            href={href}
            key={href}
          >
            <Icon className="size-4 shrink-0" />
            {label}
            <UnreadCount count={count} />
          </Link>
        );
      })}
    </nav>
  );
}
