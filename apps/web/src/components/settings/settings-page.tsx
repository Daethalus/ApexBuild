import type { ReactNode } from "react";

import { useAppMode } from "@/lib/app-mode";

import { type SettingsSlug, settingsSection, sectionLabel } from "./settings-sections";

export function SettingsPageHeader({ slug, children }: { slug: SettingsSlug; children?: ReactNode }) {
  const mode = useAppMode();
  const section = settingsSection(slug);
  const label = sectionLabel(section, mode);
  const description =
    "localDescription" in section && mode === "local"
      ? section.localDescription
      : section.description;

  return (
    <div className="mb-8 flex items-start justify-between gap-4">
      <div className="space-y-1">
        <h2 className="font-semibold text-2xl tracking-tight">{label}</h2>
        <p className="text-muted-foreground text-sm">{description}</p>
      </div>
      {/* Right-aligned actions, like a full page's PageHeader. */}
      {children && <div className="flex shrink-0 items-center gap-2 pt-1.5">{children}</div>}
    </div>
  );
}

export function SettingsGroup({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section>
      <h3 className="pb-2 font-medium text-sm">{title}</h3>
      <div className="divide-y border-y">{children}</div>
    </section>
  );
}

/**
 * One setting: label and help text on the left, control on the right. Stacks
 * when the content column is narrow. With `htmlFor`, the help text gets the id
 * `${htmlFor}-description` for the control's `aria-describedby`.
 */
export function SettingsRow({
  label,
  description,
  htmlFor,
  children,
}: {
  label: string;
  description?: string;
  htmlFor?: string;
  children: ReactNode;
}) {
  return (
    <div className="grid gap-3 py-5 @2xl:grid-cols-[13rem_minmax(0,1fr)] @2xl:gap-10">
      <div className="space-y-1">
        {htmlFor ? (
          <label className="font-medium text-sm" htmlFor={htmlFor}>{label}</label>
        ) : (
          <p className="font-medium text-sm">{label}</p>
        )}
        {description && (
          <p className="text-muted-foreground text-sm" id={htmlFor && `${htmlFor}-description`}>
            {description}
          </p>
        )}
      </div>
      <div className="min-w-0 @2xl:pt-0.5">{children}</div>
    </div>
  );
}

/** Body for sections that are listed in the nav but not built yet. */
export function SettingsPlaceholder({ slug }: { slug: SettingsSlug }) {
  const { label, icon: Icon } = settingsSection(slug);
  return (
    <>
      <SettingsPageHeader slug={slug} />
      <div className="flex flex-col items-center gap-3 rounded-xl border border-dashed px-6 py-16 text-center">
        <div className="flex size-10 items-center justify-center rounded-lg border bg-muted/50 text-muted-foreground">
          <Icon className="size-5" />
        </div>
        <p className="font-medium text-sm">{label} settings aren&apos;t available yet</p>
        <p className="max-w-xs text-muted-foreground text-sm">
          This section is planned and will show up here once it&apos;s built.
        </p>
        <span className="rounded-full border border-dashed px-2.5 py-1 font-mono text-muted-foreground text-xs">
          TODO
        </span>
      </div>
    </>
  );
}
