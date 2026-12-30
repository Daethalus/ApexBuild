import type { ReactNode } from "react";

import { PageHeader } from "@/components/page-header";
import { sectionDescription, settingsSection, type WorkspaceSlug } from "@/components/settings/settings-sections";
import { useAppMode } from "@/lib/app-mode";

/** One of the workspace's own sections, which its sidebar lists. */
export function WorkspacePage({
  slug,
  actions,
  children,
}: {
  slug: WorkspaceSlug;
  /** Right-aligned in the page's header. */
  actions?: ReactNode;
  children: ReactNode;
}) {
  const mode = useAppMode();
  const section = settingsSection(slug);
  return (
    <main className="flex min-w-0 flex-1 flex-col">
      <PageHeader title={section.label}>{actions}</PageHeader>
      {/* `relative` keeps absolute `sr-only` content in here, not in the document. */}
      <div className="relative min-h-0 flex-1 overflow-y-auto">
        <div className="@container mx-auto w-full max-w-3xl px-4 py-6">
          <p className="mb-8 text-muted-foreground text-sm">{sectionDescription(section, mode)}</p>
          {children}
        </div>
      </div>
    </main>
  );
}
