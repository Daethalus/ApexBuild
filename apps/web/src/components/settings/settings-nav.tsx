import { SearchIcon, XIcon } from "lucide-react";
import Link from "@/lib/link";
import { usePathname, useRouter } from "@/lib/navigation";
import { type KeyboardEvent, Suspense, useState } from "react";

import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "@/components/ui/input-group";
import { type AppMode, useAppMode } from "@/lib/app-mode";
import { cn } from "@/lib/utils";

import { useCurrentUser } from "../auth/current-user-provider";
import {
  sectionLabel,
  SETTINGS_GROUPS,
  type SettingsArea,
  type SettingsSection,
  settingsHref,
  settingsSections,
} from "./settings-sections";

type GlobalSection = Extract<SettingsSection, { scope: "global" }>;

const isActive = (pathname: string | null, section: GlobalSection) => {
  if (pathname === null) return false;
  const href = settingsHref(section.slug);
  return pathname === href || pathname.startsWith(`${href}/`);
};

const matches = (section: SettingsSection, query: string, mode: AppMode) =>
  [sectionLabel(section, mode), section.group, ...section.keywords].some((term) =>
    term.toLowerCase().includes(query)
  );

/**
 * The sections `area` lists: an account's personal ones, or the server's, for
 * server admins only. A workspace's own are in its sidebar.
 */
function useVisibleSections(area: SettingsArea): GlobalSection[] {
  const { user } = useCurrentUser();
  const mode = useAppMode();
  if (area === "server" && !user.serverAdmin) return [];
  const group = area === "server" ? "Server" : "Personal";
  return settingsSections.filter(
    (section): section is GlobalSection =>
      section.group === group && !("serverModeOnly" in section && mode === "local")
  );
}

/** Searchable section list shown beside the settings content on wide screens. */
export function SettingsSidebarNav({ area }: { area: SettingsArea }) {
  const router = useRouter();
  const sections = useVisibleSections(area);
  const mode = useAppMode();
  const [query, setQuery] = useState("");
  const normalized = query.trim().toLowerCase();
  const results = normalized
    ? sections.filter((section) => matches(section, normalized, mode))
    : sections;

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter" && results[0]) {
      event.preventDefault();
      router.push(settingsHref(results[0].slug));
    } else if (event.key === "Escape" && query) {
      event.preventDefault();
      setQuery("");
    }
  };

  return (
    <div className="space-y-5">
      <InputGroup className="h-9">
        <InputGroupAddon>
          <SearchIcon />
        </InputGroupAddon>
        <InputGroupInput
          aria-label="Search settings"
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={onKeyDown}
          placeholder="Search"
          value={query}
        />
        {query && (
          <InputGroupAddon align="inline-end">
            <InputGroupButton
              aria-label="Clear search"
              onClick={() => setQuery("")}
              size="icon-xs"
            >
              <XIcon />
            </InputGroupButton>
          </InputGroupAddon>
        )}
      </InputGroup>
      {/* URL reads live behind Suspense so the settings shell stays URL-independent. */}
      <Suspense
        fallback={<SectionLinks pathname={null} sections={results} />}
      >
        <ActiveSectionLinks sections={results} />
      </Suspense>
    </div>
  );
}

function ActiveSectionLinks({
  sections,
}: {
  sections: readonly GlobalSection[];
}) {
  return <SectionLinks pathname={usePathname()} sections={sections} />;
}

function SectionLinks({
  pathname,
  sections,
}: {
  pathname: string | null;
  sections: readonly GlobalSection[];
}) {
  const mode = useAppMode();
  if (sections.length === 0) {
    return <p className="px-2 text-muted-foreground text-sm">No settings match your search.</p>;
  }
  return (
    <nav aria-label="Settings" className="space-y-5">
      {SETTINGS_GROUPS.map((group) => {
        const items = sections.filter((section) => section.group === group);
        if (items.length === 0) return null;
        return (
          <div key={group}>
            <p className="px-2 pb-1.5 font-medium text-muted-foreground text-xs">{group}</p>
            <ul aria-label={group} className="space-y-0.5">
              {items.map((section) => {
                const active = isActive(pathname, section);
                const Icon = section.icon;
                return (
                  <li key={section.slug}>
                    <Link
                      aria-current={active ? "page" : undefined}
                      className={cn(
                        "flex items-center gap-2.5 rounded-md px-2 py-1.5 text-sm transition-colors",
                        active
                          ? "bg-muted font-medium text-foreground"
                          : "text-muted-foreground hover:bg-muted/60 hover:text-foreground"
                      )}
                      href={settingsHref(section.slug)}
                    >
                      <Icon className="size-4 shrink-0" />
                      {sectionLabel(section, mode)}
                    </Link>
                  </li>
                );
              })}
            </ul>
          </div>
        );
      })}
    </nav>
  );
}

/** Horizontal section strip that replaces the sidebar nav on narrow screens. */
export function SettingsMobileNav({ area }: { area: SettingsArea }) {
  const sections = useVisibleSections(area);
  return (
    <Suspense fallback={<MobileLinks pathname={null} sections={sections} />}>
      <ActiveMobileLinks sections={sections} />
    </Suspense>
  );
}

function ActiveMobileLinks({
  sections,
}: {
  sections: readonly GlobalSection[];
}) {
  return <MobileLinks pathname={usePathname()} sections={sections} />;
}

function MobileLinks({
  pathname,
  sections,
}: {
  pathname: string | null;
  sections: readonly GlobalSection[];
}) {
  const mode = useAppMode();
  return (
    <nav
      aria-label="Settings"
      className="flex shrink-0 gap-1 overflow-x-auto border-b px-4 py-2 [scrollbar-width:none] lg:hidden"
    >
      {sections.map((section) => {
        const active = isActive(pathname, section);
        const Icon = section.icon;
        return (
          <Link
            aria-current={active ? "page" : undefined}
            className={cn(
              "flex shrink-0 items-center gap-1.5 rounded-md px-2.5 py-1.5 text-sm transition-colors",
              active
                ? "bg-muted font-medium text-foreground"
                : "text-muted-foreground hover:bg-muted/60 hover:text-foreground"
            )}
            href={settingsHref(section.slug)}
            key={section.slug}
            ref={active ? (el) => el?.scrollIntoView({ block: "nearest", inline: "nearest" }) : undefined}
          >
            <Icon className="size-4 shrink-0" />
            {sectionLabel(section, mode)}
          </Link>
        );
      })}
    </nav>
  );
}
