import { ArrowLeftIcon } from "lucide-react";
import Link from "@/lib/link";
import type { ReactNode } from "react";

import { PageHeader } from "@/components/page-header";
import { buttonVariants } from "@/components/ui/button";

import { SettingsMobileNav, SettingsSidebarNav } from "./settings-nav";
import type { SettingsArea } from "./settings-sections";

const TITLES: Record<SettingsArea, string> = {
  personal: "Settings",
  server: "Server settings",
};

/**
 * A settings screen's chrome: the section nav beside (or above, on narrow
 * screens) the content. `area` picks the screen, and the sections its nav
 * lists: an account's personal ones, or the server's. These have no sidebar of
 * the app, and their URL names no workspace; `back` is the way out.
 */
export function SettingsShell({
  children,
  area,
  back,
}: {
  children: ReactNode;
  area: SettingsArea;
  back: string;
}) {
  return (
    <main className="flex min-w-0 flex-1 flex-col">
      <PageHeader title={TITLES[area]}>
        <Link className={buttonVariants({ size: "sm", variant: "ghost" })} href={back}>
          <ArrowLeftIcon />
          Back to app
        </Link>
      </PageHeader>
      <SettingsMobileNav area={area} />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex w-full max-w-5xl gap-10 px-4 py-6 sm:px-8 lg:py-10">
          <aside className="sticky top-10 hidden w-52 shrink-0 self-start lg:block">
            <SettingsSidebarNav area={area} />
          </aside>
          <div className="@container min-w-0 flex-1">{children}</div>
        </div>
      </div>
    </main>
  );
}
