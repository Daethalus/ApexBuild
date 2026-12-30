import {
  ArchiveIcon,
  BellIcon,
  Building2Icon,
  CircleArrowUpIcon,
  GitBranchIcon,
  KeyIcon,
  KeyRoundIcon,
  LockKeyholeIcon,
  type LucideIcon,
  PlugIcon,
  PlugZapIcon,
  ServerIcon,
  SlidersHorizontalIcon,
  SparklesIcon,
  UserIcon,
  UserPlusIcon,
  UsersIcon,
  VariableIcon,
  ContainerIcon,
} from "lucide-react";

import type { AppMode } from "@/lib/app-mode";
import { isWorkspaceAdmin, type WorkspaceRole } from "@/lib/workspaces/types";

export const SETTINGS_GROUPS = ["Workspace", "Server", "Personal"] as const;

/**
 * Where a section's page lives. A `workspace` section belongs to one workspace:
 * it is one of the workspace's own pages, listed in its sidebar. A `global` one
 * — an account's own settings, the server's — is the same on every workspace, so
 * its URL names none.
 */
export type SettingsScope = "workspace" | "global";

/**
 * Which settings screen lists a `global` section: an account's personal
 * settings, or the server's own screen, Server settings, which server admins
 * open from the user menu.
 */
export type SettingsArea = "personal" | "server";

type SettingsSectionDef = {
  slug: string;
  label: string;
  group: (typeof SETTINGS_GROUPS)[number];
  scope: SettingsScope;
  icon: LucideIcon;
  description: string;
  /** The label in the desktop app, where it differs. */
  localLabel?: string;
  /** The description in the desktop app, where it differs. */
  localDescription?: string;
  /** Extra terms the settings search matches besides the label. */
  keywords: readonly string[];
  /**
   * Whether workspace members see the section too, not only its admins. Their
   * API lets members read them; editing stays with workspace admins.
   */
  members?: true;
  /** Not in the desktop app, which has one account that signs in by itself. */
  serverModeOnly?: true;
};

export const settingsSections = [
  {
    slug: "general",
    scope: "workspace",
    label: "General",
    group: "Workspace",
    icon: SlidersHorizontalIcon,
    description: "Manage the name, description, and organization of your workspace.",
    localDescription: "Manage the name, description, and details of your workspace.",
    keywords: ["name", "description", "id", "workspace", "organization", "move", "delete"],
  },
  {
    // Repositories are the workspace's; reaching them is each member's own
    // (Git access, docs/user-git-access.md). Members see the list and connect
    // their access; admins add repositories and set automatic merge.
    slug: "repositories",
    scope: "workspace",
    label: "Repositories",
    group: "Workspace",
    icon: GitBranchIcon,
    members: true,
    description:
      "The git repositories agents in this workspace work on, your own access to each, and whether finished work is merged into the default branch.",
    keywords: ["git", "github", "gitlab", "clone", "repository", "branch", "access", "merge", "auto-merge", "ci", "actions", "checks"],
  },
  {
    // Remote MCP servers every agent of the workspace gets (docs/connectors.md).
    slug: "connectors",
    scope: "workspace",
    label: "Connectors",
    group: "Workspace",
    icon: PlugZapIcon,
    description:
      "Add remote MCP servers, with their credentials, so every agent of this workspace can use their tools.",
    keywords: [
      "connectors",
      "custom connectors",
      "mcp",
      "mcp server",
      "remote mcp",
      "integrations",
      "tools",
      "api key",
      "bearer",
      "token",
      "oauth",
      "headers",
      "sse",
      "streamable http",
    ],
  },
  {
    // Workspace environment variables (docs/environment-variables.md): the
    // encrypted name/value pairs every agent run of the workspace gets in its
    // sandbox environment. Members see the names; admins edit them.
    slug: "environment-variables",
    scope: "workspace",
    label: "Environment variables",
    group: "Workspace",
    icon: VariableIcon,
    members: true,
    description:
      "Keep API keys and other variables every agent of this workspace gets in its sandbox environment, encrypted and never shown again.",
    keywords: [
      "environment variables",
      "env",
      "env vars",
      "secrets",
      "api key",
      "token",
      "password",
      "variables",
      "sandbox",
      "credentials",
      "elevenlabs",
    ],
  },
  {
    // The image the workspace's runs start from (docs/runtimes.md §4). Members
    // see it and how far each worker is with it; admins choose it.
    slug: "image",
    scope: "workspace",
    label: "Image",
    group: "Workspace",
    icon: ContainerIcon,
    members: true,
    description: "What this workspace's agents start from: the system and the tools installed in it.",
    keywords: [
      "image",
      "container",
      "docker",
      "dockerfile",
      "registry",
      "build",
      "rebuild",
      "log",
      "tools",
      "packages",
      "sandbox",
      "environment",
    ],
  },
  {
    slug: "members",
    scope: "workspace",
    serverModeOnly: true,
    label: "Members",
    group: "Workspace",
    icon: UsersIcon,
    description: "The people of the workspace's organization, who can open this workspace.",
    keywords: ["add", "search", "team", "people", "roles", "users", "organization"],
  },
  {
    slug: "registration",
    scope: "global",
    serverModeOnly: true,
    label: "Registration",
    group: "Server",
    icon: UserPlusIcon,
    description:
      "Manage the accounts on this server: server admins, invite links, and public sign-up.",
    keywords: [
      "invite",
      "link",
      "sign up",
      "signup",
      "register",
      "accounts",
      "users",
      "people",
      "delete",
      "closed",
      "server",
      "admin",
      "role",
    ],
  },
  {
    slug: "github-app",
    scope: "global",
    label: "GitHub App",
    group: "Server",
    icon: PlugIcon,
    description: "Create the GitHub App this server's people connect GitHub with.",
    keywords: ["github", "app", "installation", "manifest", "server", "admin"],
  },
  {
    // Every worker, each with a page of its own; in the desktop app only the
    // one of this computer (docs/runtimes.md §2).
    slug: "workers",
    scope: "global",
    label: "Workers",
    localLabel: "This computer",
    group: "Server",
    icon: ServerIcon,
    description: "The processes that run agents, on this server and on other machines.",
    localDescription: "How agents run on this computer, and what they may use of it.",
    keywords: [
      "workers",
      "slots",
      "queue",
      "runs",
      "runtime",
      "docker",
      "podman",
      "container",
      "sandbox",
      "boxlite",
      "micro-vm",
      "isolation",
      "full access",
      "gpu",
      "nvidia",
      "clone",
      "repository copies",
      "cpu",
      "memory",
      "image",
      "session files",
      "disk",
      "space",
      "token",
      "computer",
      "machine",
      "server",
      "admin",
    ],
  },
  {
    // Of the server and its external workers (docs/architecture.md §5.10). The
    // desktop app has installers.
    slug: "updates",
    scope: "global",
    serverModeOnly: true,
    label: "Updates",
    group: "Server",
    icon: CircleArrowUpIcon,
    description: "Which version of ApexBuild this server and its workers are, and how they get a newer one.",
    keywords: [
      "update",
      "upgrade",
      "version",
      "build",
      "automatic",
      "nightly",
      "restart",
      "coolify",
      "webhook",
      "token",
      "workers",
      "image",
      "server",
      "admin",
    ],
  },
  {
    slug: "account",
    scope: "global",
    label: "Account",
    group: "Personal",
    icon: UserIcon,
    description: "Manage your profile, password, and connected accounts.",
    localDescription: "Your profile on this computer.",
    keywords: ["profile", "email", "password", "providers", "github", "google", "sign out"],
  },
  {
    // Organizations own the workspaces; people and workers are added to them
    // (docs/organizations.md).
    slug: "organizations",
    scope: "global",
    serverModeOnly: true,
    label: "Organizations",
    group: "Personal",
    icon: Building2Icon,
    description:
      "The organizations you belong to: their people, their workspaces and the workers that run their work.",
    keywords: [
      "organization",
      "company",
      "team",
      "people",
      "members",
      "add",
      "invite",
      "roles",
      "workspaces",
      "workers",
    ],
  },
  {
    // Model secrets are the user's own (docs/user-ownership.md): every run
    // of theirs uses them, in every workspace.
    slug: "model-secrets",
    scope: "global",
    label: "Model secrets",
    group: "Personal",
    icon: LockKeyholeIcon,
    description:
      "Keep the API keys and tokens your agents, workflows and director use to call their models, in every workspace.",
    keywords: [
      "models",
      "api key",
      "token",
      "credentials",
      "anthropic",
      "claude code",
      "oauth",
      "openai",
      "codex",
      "chatgpt",
      "pi",
      "opencode",
      "providers",
    ],
  },
  {
    // A person's git access (docs/user-git-access.md): their tokens, GitHub
    // connections and commit author, for every workspace's repositories.
    slug: "git-access",
    scope: "global",
    label: "Git access",
    group: "Personal",
    icon: KeyRoundIcon,
    description:
      "Connect GitHub and keep the access tokens your agents clone and push with, and the name your commits carry, in every workspace.",
    keywords: [
      "git",
      "github",
      "gitlab",
      "token",
      "access token",
      "connect",
      "installation",
      "commit",
      "author",
      "email",
      "push",
      "clone",
    ],
  },
  {
    slug: "director",
    scope: "global",
    label: "Director",
    group: "Personal",
    icon: SparklesIcon,
    description:
      "Set up your account's director: its name, instructions and models, across every workspace.",
    keywords: [
      "director",
      "account",
      "agent",
      "instructions",
      "runtimes",
      "models",
      "workspaces",
      "escalations",
      "watchdog",
    ],
  },
  {
    slug: "notifications",
    scope: "global",
    label: "Notifications",
    group: "Personal",
    icon: BellIcon,
    description: "Choose how this browser tells you when something lands in your inbox.",
    keywords: ["inbox", "browser", "desktop", "alerts", "bell", "mentions", "push"],
  },
  {
    slug: "api-keys",
    scope: "global",
    label: "API keys",
    group: "Personal",
    icon: KeyIcon,
    description: "Connect MCP clients, and create keys that let scripts and other tools act as you.",
    keywords: [
      "api",
      "key",
      "token",
      "mcp",
      "claude",
      "cursor",
      "integration",
      "automation",
      "bearer",
      "access",
      "oauth",
      "connected apps",
    ],
  },
  {
    slug: "archived-sessions",
    scope: "global",
    label: "Archived sessions",
    group: "Personal",
    icon: ArchiveIcon,
    description: "Restore sessions you archived, or delete them for good.",
    keywords: ["archive", "archived", "sessions", "chats", "restore", "delete", "hidden"],
  },
] as const satisfies readonly SettingsSectionDef[];

export type SettingsSection = (typeof settingsSections)[number];
export type SettingsSlug = SettingsSection["slug"];
export type WorkspaceSection = Extract<SettingsSection, { scope: "workspace" }>;
export type WorkspaceSlug = WorkspaceSection["slug"];

/**
 * The workspace's own sections `role` may open: members see the ones marked
 * `members`, admins all of them.
 */
export const workspaceSections = (role: WorkspaceRole | null, mode: AppMode): WorkspaceSection[] =>
  settingsSections.filter(
    (section): section is WorkspaceSection =>
      section.scope === "workspace" &&
      !("serverModeOnly" in section && mode === "local") &&
      role !== null &&
      (isWorkspaceAdmin(role) || "members" in section)
  );

/** The page of an account or server section: the same whichever workspace the visitor is in. */
export const settingsHref = (slug: Exclude<SettingsSlug, WorkspaceSlug>) => `/settings/${slug}`;

export function settingsSection(slug: SettingsSlug): SettingsSection {
  return settingsSections.find((section) => section.slug === slug)!;
}

/** What a section is called in the app. */
export const sectionLabel = (section: SettingsSection, mode: AppMode): string =>
  mode === "local" && "localLabel" in section ? section.localLabel : section.label;

/** What a section's page says it is for. */
export const sectionDescription = (section: SettingsSection, mode: AppMode): string =>
  mode === "local" && "localDescription" in section ? section.localDescription : section.description;

/**
 * Where the user menu's "Server settings" item goes: the first server section.
 * Its URL names no workspace, so the link is the same in every workspace.
 */
export const serverSettingsHref = (mode: AppMode) =>
  settingsHref(mode === "local" ? "github-app" : "registration");
