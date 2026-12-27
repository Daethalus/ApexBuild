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
import { isWorkspaceAdmin, type WorkspaceRole } from "@/lib/workspaces/types";
import { useWorkspaceSlug } from "@/lib/workspaces/use-workspace";

import { useCurrentUser } from "../auth/current-user-provider";
import { useWorkspaces } from "../workspaces/workspaces-provider";
import {
  SETTINGS_GROUPS,
  type SettingsArea,
  type SettingsSection,
  settingsArea,
  settingsHref,
  settingsSections,
} from "./settings-sections";

const isActive = (workspace: string, pathname: string | null, section: SettingsSection) => {
  if (pathname === null) return false;
  const href = settingsHref(workspace, section.slug);
  return pathname === href || pathname.startsWith(`${href}/`);
};

const matches = (section: SettingsSection, query: string) =>
  [section.label, section.group, ...section.keywords].some((term) =>
    term.toLowerCase().includes(query)
  );

/**
 * The sections `area` lists. Workspace settings list only the workspace's own
 * sections: members see the ones marked `members`, admins the rest. Account
 * settings list an account's personal sections, and server settings the
 * server's, for server admins only. A section that lives under a workspace
 * URL (Archived sessions, though personal) needs a workspace to link into, so
 * the account screen — where the URL names none — leaves it out.
 */
const visibleSections = (
  area: SettingsArea,
  role: WorkspaceRole | null,
  serverAdmin: boolean,
  hasWorkspace: boolean,
  mode: AppMode
) =>
  settingsSections.filter((section) => {
    if (settingsArea(section) !== area) return false;
    if ("serverModeOnly" in section && mode === "local") return false;
    if (section.scope === "workspace" && !hasWorkspace) return false;
    if (area === "workspace") {
      return (
        role !== null &&
        (isWorkspaceAdmin(role) || ("members" in section && section.members === true))
      );
    }
    if (area === "server") return serverAdmin;
    return true;
  });

/** The URL's workspace, and the sections the signed-in user sees there. */
function useVisibleSections(area: SettingsArea) {
  const workspace = useWorkspaceSlug();
  const { role } = useWorkspaces();
  const { user } = useCurrentUser();
  const mode = useAppMode();
  return {
    workspace,
    sections: visibleSections(area, role, user.serverAdmin, workspace !== "", mode),
  };
}

/** Searchable section list shown beside the settings content on wide screens. */
export function SettingsSidebarNav({ area }: { area: SettingsArea }) {
  const router = useRouter();
  const { workspace, sections } = useVisibleSections(area);
  const [query, setQuery] = useState("");
  const normalized = query.trim().toLowerCase();
  const results = normalized
    ? sections.filter((section) => matches(section, normalized))
    : sections;

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter" && results[0]) {
      event.preventDefault();
      router.push(settingsHref(workspace, results[0].slug));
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
        fallback={<SectionLinks pathname={null} sections={results} workspace={workspace} />}
      >
        <ActiveSectionLinks sections={results} workspace={workspace} />
      </Suspense>
    </div>
  );
}

function ActiveSectionLinks({
  sections,
  workspace,
}: {
  sections: readonly SettingsSection[];
  workspace: string;
}) {
  return <SectionLinks pathname={usePathname()} sections={sections} workspace={workspace} />;
}

function SectionLinks({
  pathname,
  sections,
  workspace,
}: {
  pathname: string | null;
  sections: readonly SettingsSection[];
  workspace: string;
}) {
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
                const active = isActive(workspace, pathname, section);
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
                      href={settingsHref(workspace, section.slug)}
                    >
                      <Icon className="size-4 shrink-0" />
                      {section.label}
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
  const { workspace, sections } = useVisibleSections(area);
  return (
    <Suspense fallback={<MobileLinks pathname={null} sections={sections} workspace={workspace} />}>
      <ActiveMobileLinks sections={sections} workspace={workspace} />
    </Suspense>
  );
}

function ActiveMobileLinks({
  sections,
  workspace,
}: {
  sections: readonly SettingsSection[];
  workspace: string;
}) {
  return <MobileLinks pathname={usePathname()} sections={sections} workspace={workspace} />;
}

function MobileLinks({
  pathname,
  sections,
  workspace,
}: {
  pathname: string | null;
  sections: readonly SettingsSection[];
  workspace: string;
}) {
  return (
    <nav
      aria-label="Settings"
      className="flex shrink-0 gap-1 overflow-x-auto border-b px-4 py-2 [scrollbar-width:none] lg:hidden"
    >
      {sections.map((section) => {
        const active = isActive(workspace, pathname, section);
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
            href={settingsHref(workspace, section.slug)}
            key={section.slug}
            ref={active ? (el) => el?.scrollIntoView({ block: "nearest", inline: "nearest" }) : undefined}
          >
            <Icon className="size-4 shrink-0" />
            {section.label}
          </Link>
        );
      })}
    </nav>
  );
}
