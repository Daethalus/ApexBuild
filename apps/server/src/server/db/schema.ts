// Database schema (Drizzle, SQLite). After changing it, run
// `npm run db:generate -w apps/server` to rewrite `database/schema.sql`, the
// script that creates the database, and add a migration for the ones there are
// (`database/migrations/`, docs/architecture.md §5.5).
//
// - Ids are UUIDs as text, timestamps integer milliseconds, JSON and lists
//   text. Defaults for ids and times come from the
//   application, so a raw `insert` has to give them.
// - `sessions` + `messages` are the materialized state of each session: what
//   `GET /api/sessions/:id` returns.
// - `queued_messages` are the messages people wrote while a run was still
//   working; each becomes a message and a run when the run before it ends.
// - `session_events` is each session's event log (the tail of it, see
//   `MAX_RETAINED_EVENTS`), replayed to SSE clients that resume from a cursor.
//   Every change goes through `appendEvents`, which updates both in one
//   transaction, so a snapshot's `cursor` is always exact.
// - `runs` is the run manager's state: one row per reply a worker generates.
// - `users` + `auth_sessions` + `oauth_accounts` are sign-in accounts;
//   `api_keys` are an account's keys for the API outside the browser, and
//   `mcp_oauth_*` the MCP clients signed in to it with OAuth instead;
//   `registration_invites` are the links that let people sign up while public
//   registration is closed, and `server_settings` says whether it is.
// - `git_credentials` (+ `github_installations` for GitHub App connections) are
//   a user's git access and `account_model_secrets` their model provider
//   credentials, encrypted at rest. `github_app` is the server's one GitHub App.
// - `connectors` are the remote MCP servers an admin added for the workspace's
//   agents, `connector_sessions` the MCP session each session talks to one in.
// - `files` are the files attached to messages; their content is in the data
//   directory (`../files/`).
// - `knowledge_articles` are a workspace's knowledge base articles. ApexBuild's
//   own articles are files in `knowledge/`, never rows. The FTS5 table
//   `knowledge_search` follows it through triggers (written by hand in
//   `database/search.sql`); Drizzle doesn't know it.
// - Director sessions are `sessions.kind = 'director'`; their `workspace_id` is
//   only an optional anchor, and every director query filters by `user_id` and
//   `kind`.
// - `workers` are the workers that connected, `worker_settings` what an admin set
//   for them. `workspace_images` is each workspace's choice of an image and
//   `worker_images` how far each worker is with it (docs/runtimes.md §4).
//   `server_updates` is about newer builds of the server, which workers follow
//   (docs/architecture.md §5.10).
// - `escalations` is the watchdog's queue: workspace problems a director (or the
//   user) must look at, deduplicated by source key.
import { randomUUID } from "node:crypto";

import { sql } from "drizzle-orm";
import {
  type AnySQLiteColumn,
  check,
  foreignKey,
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

import type {
  AgentSession,
  ChatBlock,
  ChatMessage,
  ChatSource,
  ChatTool,
  CiFailureReport,
  RunInfo,
  RunStats,
  SessionAutonomy,
  SessionEvent,
  SubagentReport,
} from "@apex/protocol/sessions";
import type { ConnectorAuthConfig } from "@apex/protocol/connectors";
import type { FileAttachment } from "@apex/protocol/files";
import type { CiRun, SessionAutoMerge, SessionCi, SessionPullRequest } from "@apex/protocol/git";
import type { RuntimeChoice, RuntimeModel } from "@apex/protocol/agents";
import type { TaskActor, TaskActivityKind, TaskLabelColor } from "@apex/protocol/tasks";
import type { PlatformToolResult, RunAssignment, RunWorkspaceState } from "@apex/protocol/runner";
import type { KnownVersion, UpdateSettings, WorkerUpdate } from "@apex/protocol/updates";
import type { RemoteAccessSettings } from "@apex/protocol/remote-access";
import type { RunIssueSource, RunnerHealth } from "@apex/protocol/run-issues";
import type { WantedImage } from "@apex/protocol/dispatch";
import type { WorkerCapabilities, WorkerLoad, WorkerSettings, WorkerStatus } from "@apex/protocol/worker-settings";
import type { WorkerInfo } from "@apex/protocol/workers";
import type { RebuildSchedule } from "@apex/protocol/workspace-image";
import type {
  WorkflowGraph,
  WorkflowNodeKind,
  WorkflowTriggerKind,
} from "@apex/protocol/workflows";
import type { OrganizationRole } from "../../lib/organizations/types.ts";
import type { WorkspaceRole } from "../../lib/workspaces/types.ts";
import { type EndpointCatalog, MODEL_ENDPOINT_APIS } from "@apex/protocol/model-endpoints";
import { MODEL_SECRET_STRATEGIES } from "@apex/protocol/model-secrets";
import type { KnowledgeLevel } from "@apex/protocol/knowledge";

// Column types, under the names ApexAgent's Postgres schema used.
const uuid = (name: string) => text(name);
/** Integer milliseconds, a `Date` in code. */
const timestamptz = (name: string) => integer(name, { mode: "timestamp_ms" });
const boolean = (name: string) => integer(name, { mode: "boolean" });
/** JSON as text. In raw SQL it comes back as the text: parse it there. */
const jsonb = (name: string) => text(name, { mode: "json" });
const now = () => new Date();
/** A text column with a fixed set of values; `enumValues` lists them. */
const enumColumn = <const T extends readonly [string, ...string[]]>(values: T) =>
  Object.assign((name: string) => text(name, { enum: values as unknown as [T[number], ...T[number][]] }), {
    enumValues: values,
  });

/**
 * What a run stores when it is queued. The isolation and git assignment are
 * known only when a runner fetches it, so the assignment route adds them. The
 * model secrets are added there too, so they are never stored with a run.
 * `fullAccess` is what the computer's settings said when the run was queued; the
 * route checks them again.
 */
export type StoredRunAssignment = Omit<
  RunAssignment,
  "isolation" | "fullAccessOffered" | "git" | "modelSecrets" | "secretChoices" | "modelEndpoints" | "environmentVariables"
>;

export const sessionKind = enumColumn(["chat", "subagent", "workflow", "task", "director"]);

export const modelSecretStrategy = enumColumn(MODEL_SECRET_STRATEGIES);

const modelEndpointApi = enumColumn(MODEL_ENDPOINT_APIS);

/**
 * Accounts that can sign in. A user signs in with a password, an OAuth
 * account, or both; `passwordHash` is null for OAuth-only accounts.
 */
export const users = sqliteTable("users", {
  id: uuid("id").primaryKey().$defaultFn(randomUUID),
  /** Normalized (trimmed, lowercased) and unique. */
  email: text("email").notNull(),
  name: text("name").notNull().default(""),
  passwordHash: text("password_hash"),
  avatarUrl: text("avatar_url"),
  /**
   * Manages what belongs to the whole server (Settings → Registration and the
   * GitHub App, workers). Granted to another account there; a server keeps at
   * least one. `APEX_ADMIN_EMAIL` and the first account are made admins at
   * startup when no admin exists (`ensureAdminAccount` in `auth-store`).
   */
  serverAdmin: boolean("server_admin").notNull().default(false),
  /**
   * The identity of the commits the user's runs make, in every workspace
   * (Settings → Git access). Empty: "<agent name>
   * (ApexBuild)" and `DEFAULT_GIT_AUTHOR_EMAIL`.
   */
  gitAuthorName: text("git_author_name").notNull().default(""),
  gitAuthorEmail: text("git_author_email").notNull().default(""),
  /** Which of a provider's model secrets a run gets (Settings → Model secrets). */
  modelSecretStrategy: modelSecretStrategy("model_secret_strategy").notNull().default("round-robin"),
  /** When they left the welcome setup (`/onboarding`) for the app. Null: signing in still leads there. */
  setupDoneAt: timestamptz("setup_done_at"),
  createdAt: timestamptz("created_at").notNull().$defaultFn(now),
  updatedAt: timestamptz("updated_at").notNull().$defaultFn(now),
}, (t) => [uniqueIndex("users_email_idx").on(t.email)]);

/**
 * The signed-in user's director: an account-level agent
 * that watches every workspace the user can open. One per account for now.
 * It never runs in a sandbox: its runs are queued with `sandbox = false` and
 * carry no git assignment, no files and no runner tools.
 */
export const directorAgents = sqliteTable(
  "director_agents",
  {
    id: uuid("id").primaryKey().$defaultFn(randomUUID),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull().default("Director"),
    /** System prompt: how the user wants their director to work. */
    instructions: text("instructions").notNull(),
    /** The models it runs on (same shape as an agent's). */
    runtimes: jsonb("runtimes").$type<RuntimeChoice[]>().notNull(),
    createdAt: timestamptz("created_at").notNull().$defaultFn(now),
    updatedAt: timestamptz("updated_at").notNull().$defaultFn(now),
    /** As in `agents`. */
    modelTurns: jsonb("model_turns").$type<string[]>().notNull().default([]),
  },
  (t) => [uniqueIndex("director_agents_user_idx").on(t.userId)]
);

/**
 * A user's model credentials (Settings → Model secrets), any number per
 * provider and variable:
 * every run of a session the user owns gets them (chats, the task sessions
 * they start, subagents, the workflows they execute, their director), and
 * their model checks run with them. Values are encrypted and never returned
 * to a browser.
 */
export const accountModelSecrets = sqliteTable(
  "account_model_secrets",
  {
    id: uuid("id").primaryKey().$defaultFn(randomUUID),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** The environment variable, e.g. "ANTHROPIC_API_KEY". */
    name: text("name").notNull(),
    /** Tells a provider's secrets apart, for people. */
    label: text("label").notNull(),
    valueCiphertext: text("value_ciphertext").notNull(),
    /** The value's last 4 characters, for settings. */
    valueHint: text("value_hint").notNull(),
    /** For an OpenAI-compatible endpoint: its base URL and which API it speaks. Null for every other secret. */
    baseUrl: text("base_url"),
    api: modelEndpointApi("api"),
    /** The endpoint's models as a runner last read them. Null: not since the endpoint or its key changed. */
    endpointCatalog: jsonb("endpoint_catalog").$type<EndpointCatalog>(),
    /** When a run last started with it. Null: never. */
    lastUsedAt: timestamptz("last_used_at"),
    createdAt: timestamptz("created_at").notNull().$defaultFn(now),
    updatedAt: timestamptz("updated_at").notNull().$defaultFn(now),
  },
  (t) => [index("account_model_secrets_user_idx").on(t.userId, t.createdAt)]
);

/** A GitHub or Google identity linked to a user. */
export const oauthAccounts = sqliteTable(
  "oauth_accounts",
  {
    id: uuid("id").primaryKey().$defaultFn(randomUUID),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** "github" or "google" (see `@/lib/auth/types`). */
    provider: text("provider").notNull(),
    /** The provider's stable id for the account (GitHub user id, Google sub). */
    providerAccountId: text("provider_account_id").notNull(),
    createdAt: timestamptz("created_at").notNull().$defaultFn(now),
  },
  (t) => [
    uniqueIndex("oauth_accounts_provider_idx").on(t.provider, t.providerAccountId),
    index("oauth_accounts_user_idx").on(t.userId),
  ]
);

/**
 * Browser sign-in sessions. The cookie holds a random token; only its SHA-256
 * hash is stored, so a database leak does not leak live sessions.
 */
export const authSessions = sqliteTable(
  "auth_sessions",
  {
    id: uuid("id").primaryKey().$defaultFn(randomUUID),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull(),
    /** What a paired device is called (docs/architecture.md §5.9). Null for every other browser. */
    device: text("device"),
    expiresAt: timestamptz("expires_at").notNull(),
    createdAt: timestamptz("created_at").notNull().$defaultFn(now),
    /** Kept up to date for paired devices only. */
    lastUsedAt: timestamptz("last_used_at").notNull().$defaultFn(now),
  },
  (t) => [
    uniqueIndex("auth_sessions_token_idx").on(t.tokenHash),
    index("auth_sessions_user_idx").on(t.userId),
    index("auth_sessions_expires_idx").on(t.expiresAt),
  ]
);

/**
 * Personal API keys: long-lived credentials an account uses to call the API
 * from outside the browser (the MCP server, scripts, integrations). A key acts
 * as its user — the same workspaces, sessions and tasks — but it can't manage
 * the account itself (change the password, create or revoke keys); those
 * routes need the browser session. Only the key's SHA-256 hash is stored, so a
 * database leak does not leak live keys; `prefix` is what Settings → API keys
 * shows instead.
 */
export const apiKeys = sqliteTable(
  "api_keys",
  {
    id: uuid("id").primaryKey().$defaultFn(randomUUID),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** What the user called it, e.g. "Claude Desktop". */
    name: text("name").notNull(),
    /** The start of the key (`apex_ab12cd34`), so keys can be told apart. */
    prefix: text("prefix").notNull(),
    tokenHash: text("token_hash").notNull(),
    /** Null: the key never expires. */
    expiresAt: timestamptz("expires_at"),
    /** Last request the key authenticated, for the settings list. */
    lastUsedAt: timestamptz("last_used_at"),
    createdAt: timestamptz("created_at").notNull().$defaultFn(now),
  },
  (t) => [
    uniqueIndex("api_keys_token_idx").on(t.tokenHash),
    index("api_keys_user_idx").on(t.userId, t.createdAt),
  ]
);

/**
 * MCP clients that registered themselves to sign people in with OAuth
 * (RFC 7591): Claude, Cursor, … Anyone can register one, so a
 * row says nothing about who is behind it; the consent page does the asking.
 * All are public clients: there is no client secret, PKCE protects the code.
 */
export const mcpOauthClients = sqliteTable("mcp_oauth_clients", {
  /** The `client_id`. */
  id: uuid("id").primaryKey().$defaultFn(randomUUID),
  /** What the client calls itself. Not verified. */
  name: text("name").notNull(),
  redirectUris: jsonb("redirect_uris").$type<string[]>().notNull(),
  /** Null: nobody ever allowed it, and it is deleted after a day. */
  lastAuthorizedAt: timestamptz("last_authorized_at"),
  createdAt: timestamptz("created_at").notNull().$defaultFn(now),
});

/**
 * One "Allow" on the consent page: a client may act as a user at one MCP
 * endpoint. Deleting the row disconnects it, tokens included.
 */
export const mcpOauthGrants = sqliteTable(
  "mcp_oauth_grants",
  {
    id: uuid("id").primaryKey().$defaultFn(randomUUID),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    clientId: uuid("client_id")
      .notNull()
      .references(() => mcpOauthClients.id, { onDelete: "cascade" }),
    /** The MCP endpoint the tokens are for (RFC 8707). */
    resource: text("resource").notNull(),
    /** What the authorization code was issued for: checked when it is exchanged. */
    redirectUri: text("redirect_uri").notNull(),
    codeChallenge: text("code_challenge").notNull(),
    lastUsedAt: timestamptz("last_used_at"),
    createdAt: timestamptz("created_at").notNull().$defaultFn(now),
  },
  (t) => [
    index("mcp_oauth_grants_user_idx").on(t.userId, t.clientId),
    index("mcp_oauth_grants_client_idx").on(t.clientId),
  ]
);

/** A grant's authorization code, access tokens and refresh tokens, as SHA-256 hashes. */
export const mcpOauthTokens = sqliteTable(
  "mcp_oauth_tokens",
  {
    id: uuid("id").primaryKey().$defaultFn(randomUUID),
    grantId: uuid("grant_id")
      .notNull()
      .references(() => mcpOauthGrants.id, { onDelete: "cascade" }),
    kind: text("kind").$type<"code" | "access" | "refresh">().notNull(),
    tokenHash: text("token_hash").notNull(),
    expiresAt: timestamptz("expires_at").notNull(),
    /** When a code or refresh token was exchanged. Kept, to notice it being used again. */
    usedAt: timestamptz("used_at"),
    createdAt: timestamptz("created_at").notNull().$defaultFn(now),
  },
  (t) => [
    uniqueIndex("mcp_oauth_tokens_hash_idx").on(t.tokenHash),
    index("mcp_oauth_tokens_grant_idx").on(t.grantId, t.kind),
  ]
);

/**
 * Who owns workspaces (docs/architecture.md §5.7): people and workers are added to
 * an organization, and its members can open every workspace it has.
 */
export const organizations = sqliteTable(
  "organizations",
  {
    id: uuid("id").primaryKey().$defaultFn(randomUUID),
    name: text("name").notNull(),
    /**
     * The account this organization was created for when it signed up: where
     * their new workspaces go by default. Always one of its admins; cleared
     * when they stop being one, and they get a new one when they need it.
     */
    personalUserId: uuid("personal_user_id").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamptz("created_at").notNull().$defaultFn(now),
    updatedAt: timestamptz("updated_at").notNull().$defaultFn(now),
  },
  (t) => [uniqueIndex("organizations_personal_user_idx").on(t.personalUserId)]
);

export type OrganizationRow = typeof organizations.$inferSelect;

/**
 * An organization's people. The role holds in every workspace of the
 * organization: `admin` manages the organization, its members and its
 * workspaces' settings; `member` uses the workspaces.
 */
export const organizationMembers = sqliteTable(
  "organization_members",
  {
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    role: text("role").$type<OrganizationRole>().notNull().default("member"),
    createdAt: timestamptz("created_at").notNull().$defaultFn(now),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.userId] }),
    index("organization_members_user_idx").on(t.userId),
  ]
);

/**
 * Who can open a workspace, and as what. Derived: one row per member of the
 * workspace's organization, with their role there, written only by
 * `syncWorkspaceAccess` (organizations-store.ts). Everything that asks "may
 * they open this workspace?" reads it, so access can be narrowed per workspace
 * later in one place. Never add someone here directly: add them to the
 * organization.
 */
export const workspaceMembers = sqliteTable(
  "workspace_members",
  {
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    role: text("role").$type<WorkspaceRole>().notNull().default("member"),
    createdAt: timestamptz("created_at").notNull().$defaultFn(now),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.userId] }),
    index("workspace_members_user_idx").on(t.userId),
  ]
);

export const workspaces = sqliteTable("workspaces", {
  id: uuid("id").primaryKey().$defaultFn(randomUUID),
  /** The organization that owns it. One with workspaces can't be deleted. */
  organizationId: uuid("organization_id")
    .notNull()
    .references(() => organizations.id),
  name: text("name").notNull(),
  /** The workspace's path segment (`/{slug}/...`). Set once from the name; never changes. */
  slug: text("slug").notNull().unique(),
  description: text("description").notNull().default(""),
  /** The number the workspace's next task gets (`tasks.number`). Numbers are never reused. */
  nextTaskNumber: integer("next_task_number").notNull().default(1),
  /**
   * Merge a session's finished work into its repository's default branch
   * (Workspace → Repositories). Off unless an admin opts in.
   */
  autoMerge: boolean("auto_merge").notNull().default(false),
  /**
   * Watch GitHub Actions on what sessions push (`ci_watches`): merges into the
   * default branch wait for it. Off unless an admin opts in.
   */
  waitForCi: boolean("wait_for_ci").notNull().default(false),
  /**
   * The names of the only workers that take its work (`worker-organizations.ts`).
   * Null: every worker of its organization and every public one. A name stays
   * when its worker is removed: without it the others would take the work.
   */
  workers: jsonb("workers").$type<string[]>(),
  createdAt: timestamptz("created_at").notNull().$defaultFn(now),
  updatedAt: timestamptz("updated_at").notNull().$defaultFn(now),
}, (t) => [index("workspaces_organization_idx").on(t.organizationId)]);

/**
 * Links that let people create an account while public registration is closed
 * (Settings → Registration). A link joins no workspace: the new account
 * continues to the welcome setup like any other.
 * Only the token's SHA-256 hash is stored, and a link works once, until it
 * expires or a server admin revokes it.
 */
export const registrationInvites = sqliteTable(
  "registration_invites",
  {
    id: uuid("id").primaryKey().$defaultFn(randomUUID),
    tokenHash: text("token_hash").notNull(),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    expiresAt: timestamptz("expires_at").notNull(),
    revokedAt: timestamptz("revoked_at"),
    /** Set when the link has been used; a used link can't be used again. */
    usedAt: timestamptz("used_at"),
    /** The account it let in, while that account exists. */
    usedBy: uuid("used_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamptz("created_at").notNull().$defaultFn(now),
  },
  (t) => [
    uniqueIndex("registration_invites_token_idx").on(t.tokenHash),
    index("registration_invites_created_idx").on(t.createdAt),
  ]
);

/**
 * How a user reaches git hosts (Settings → Git access,
 * git access): access tokens they paste (`token`), or their
 * connections to installations of the server's GitHub App (`github-app`, with
 * the installation in `github_installations`). One credential serves any
 * number of repositories, in every workspace of its user; `repository_access`
 * records which. Secrets are encrypted at rest, bound to the credential's id.
 */
export const gitCredentials = sqliteTable(
  "git_credentials",
  {
    id: uuid("id").primaryKey().$defaultFn(randomUUID),
    /** The owner. Null only for rows an earlier release wrote during a rolling deploy. */
    userId: uuid("user_id").references(() => users.id, { onDelete: "cascade" }),
    /** `token` or `github-app`. */
    kind: text("kind").$type<"token" | "github-app">().notNull().default("token"),
    /** Shown in settings, e.g. "GitHub (acme)". */
    name: text("name").notNull(),
    /** Lowercase `host[:port]`, e.g. "github.com". */
    host: text("host").notNull(),
    /** The Basic-auth user name sent with the token. */
    username: text("username").notNull(),
    /** Set for `token`, null for `github-app`. */
    tokenCiphertext: text("token_ciphertext"),
    /** The token's last 4 characters, for settings. Null for `github-app`. */
    tokenHint: text("token_hint"),
    createdAt: timestamptz("created_at").notNull().$defaultFn(now),
    updatedAt: timestamptz("updated_at").notNull().$defaultFn(now),
    lastUsedAt: timestamptz("last_used_at"),
  },
  (t) => [
    uniqueIndex("git_credentials_owner_name_idx").on(t.userId, sql`lower(${t.name})`),
    index("git_credentials_owner_host_idx").on(t.userId, t.host),
    check(
      "git_credentials_kind_check",
      sql`(${t.kind} = 'token' and ${t.tokenCiphertext} is not null and ${t.tokenHint} is not null)
        or (${t.kind} = 'github-app' and ${t.tokenCiphertext} is null and ${t.tokenHint} is null)`
    ),
  ]
);

/**
 * The server's GitHub App, created by a server admin through GitHub's
 * manifest flow. At most one row. Workspaces connect its installations
 * (`github_installations`).
 */
export const githubApp = sqliteTable(
  "github_app",
  {
    id: integer("id").primaryKey().default(1),
    appId: integer("app_id").notNull(),
    /** For URLs: github.com/apps/<slug>. */
    slug: text("slug").notNull(),
    name: text("name").notNull(),
    /** The JWT issuer and the OAuth client. */
    clientId: text("client_id").notNull(),
    /** The account that owns the app. */
    ownerLogin: text("owner_login").notNull(),
    /** `User` or `Organization`. */
    ownerType: text("owner_type").$type<"User" | "Organization">().notNull(),
    /** Whether any account may install it, or only its owner. */
    public: boolean("public").notNull(),
    /** Context `github_app:<app_id>:private_key`. */
    privateKeyCiphertext: text("private_key_ciphertext").notNull(),
    /** Context `github_app:<app_id>:client_secret`. */
    clientSecretCiphertext: text("client_secret_ciphertext").notNull(),
    /** Context `github_app:<app_id>:webhook_secret`. Null when GitHub sent none. */
    webhookSecretCiphertext: text("webhook_secret_ciphertext"),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamptz("created_at").notNull().$defaultFn(now),
    updatedAt: timestamptz("updated_at").notNull().$defaultFn(now),
  },
  (t) => [check("github_app_singleton_check", sql`${t.id} = 1`)]
);

/**
 * A user's connection to an installation of the server's GitHub App, one to
 * one with their `github-app` credential. Users who connect the same account
 * share GitHub's one installation there.
 */
export const githubInstallations = sqliteTable(
  "github_installations",
  {
    credentialId: uuid("credential_id")
      .primaryKey()
      .references(() => gitCredentials.id, { onDelete: "cascade" }),
    /** The credential's owner. Null only for rows an earlier release wrote. */
    userId: uuid("user_id").references(() => users.id, { onDelete: "cascade" }),
    installationId: integer("installation_id").notNull(),
    /** The account it is installed on. */
    accountLogin: text("account_login").notNull(),
    accountType: text("account_type").$type<"User" | "Organization">().notNull(),
    /** `all` or `selected`. */
    repositorySelection: text("repository_selection").$type<"all" | "selected">().notNull(),
    suspended: boolean("suspended").notNull().default(false),
    /** Whether push tokens get `workflows: write`. */
    allowWorkflowChanges: boolean("allow_workflow_changes").notNull().default(false),
    connectedBy: uuid("connected_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamptz("created_at").notNull().$defaultFn(now),
    updatedAt: timestamptz("updated_at").notNull().$defaultFn(now),
  },
  (t) => [
    uniqueIndex("github_installations_owner_idx").on(t.userId, t.installationId),
    index("github_installations_installation_idx").on(t.installationId),
  ]
);

/** The git repositories of a workspace. Agents know them by `name`. */
export const repositories = sqliteTable(
  "repositories",
  {
    id: uuid("id").primaryKey().$defaultFn(randomUUID),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    /** What agents call it, and the clone's directory name. */
    name: text("name").notNull(),
    /** Normalized HTTPS URL. */
    url: text("url").notNull(),
    /** What the repository holds; agents choose repositories by it. */
    description: text("description").notNull().default(""),
    defaultBranch: text("default_branch").notNull(),
    /**
     * Added without a credential, so anyone can clone it: members without
     * access of their own may still clone it, but not push.
     */
    public: boolean("public").notNull().default(false),
    /**
     * Read-only in this workspace: members may still clone it when they have
     * access (or it is public), but no run can push to it, and ApexBuild
     * won't open or merge pull requests, auto-merge or delete its branches.
     * Admins set it in Workspace → Repositories.
     */
    readOnly: boolean("read_only").notNull().default(false),
    /**
     * Delete a session's branch through GitHub's API once its work is merged,
     * into the default branch or a manager's. Off
     * unless an admin opts in: the branch is the session's work.
     */
    deleteBranchAfterMerge: boolean("delete_branch_after_merge").notNull().default(false),
    createdAt: timestamptz("created_at").notNull().$defaultFn(now),
    updatedAt: timestamptz("updated_at").notNull().$defaultFn(now),
  },
  (t) => [
    uniqueIndex("repositories_name_idx").on(t.workspaceId, t.name),
    uniqueIndex("repositories_url_idx").on(t.workspaceId, t.url),
  ]
);

/**
 * Which of a member's own credentials reaches a workspace repository
 *. Recorded once the host said the credential can
 * read it: when the member adds the repository, connects a credential, or
 * asks from the repository's row. A run reaches a repository only through its
 * user's row here, or read-only when the repository is public. Deleting the
 * credential, the repository or the account removes the row.
 */
export const repositoryAccess = sqliteTable(
  "repository_access",
  {
    repositoryId: uuid("repository_id")
      .notNull()
      .references(() => repositories.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    credentialId: uuid("credential_id")
      .notNull()
      .references(() => gitCredentials.id, { onDelete: "cascade" }),
    createdAt: timestamptz("created_at").notNull().$defaultFn(now),
    updatedAt: timestamptz("updated_at").notNull().$defaultFn(now),
  },
  (t) => [
    primaryKey({ columns: [t.repositoryId, t.userId] }),
    index("repository_access_user_idx").on(t.userId),
    index("repository_access_credential_idx").on(t.credentialId),
  ]
);

/**
 * A workspace's environment variables (Workspace → Environment
 * variables): name/value pairs a workspace admin sets,
 * encrypted at rest and injected into every agent run's sandbox environment.
 * Values are write-only: the API and UI never return them, only names.
 * Ciphertext is bound to the workspace and variable name
 * (`workspace_environment_variables:<workspaceId>:<name>`).
 */
export const workspaceEnvironmentVariables = sqliteTable(
  "workspace_environment_variables",
  {
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    /** The environment variable, e.g. "ELEVENLABS_API_KEY". */
    name: text("name").notNull(),
    valueCiphertext: text("value_ciphertext").notNull(),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    updatedBy: uuid("updated_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamptz("created_at").notNull().$defaultFn(now),
    updatedAt: timestamptz("updated_at").notNull().$defaultFn(now),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.name] })]
);

/** One of a connector's tools as ApexBuild caches it from `tools/list`. */
export type ConnectorCachedTool = {
  name: string;
  title?: string;
  description: string;
  /** As the server wrote it. */
  inputSchema: Record<string, unknown>;
  /** The portable schema it gets as a tool of its own; null when it can't be one. */
  schema: Record<string, unknown> | null;
  readOnly?: boolean;
  destructive?: boolean;
};

/**
 * A workspace's connectors: remote MCP servers a
 * workspace admin added in Workspace → Connectors, whose tools every agent of
 * the workspace gets. The URL, the transport and the non-secret part of the
 * authentication are kept in clear; secrets, custom header values and OAuth
 * grants encrypted, each bound to its row and column.
 */
export const connectors = sqliteTable(
  "connectors",
  {
    id: uuid("id").primaryKey().$defaultFn(randomUUID),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    /** The prefix of its tools' names: `<slug>__<tool>`. Unique in the workspace. */
    slug: text("slug").notNull(),
    url: text("url").notNull(),
    /** `auto`, `http` (Streamable HTTP) or `sse`. */
    transport: text("transport").notNull().default("auto"),
    /** What `auto` found to work. */
    resolvedTransport: text("resolved_transport"),
    /** What agents should know about it, written by an admin. */
    description: text("description").notNull().default(""),
    enabled: boolean("enabled").notNull().default(true),
    /** `ConnectorAuthConfig`: the auth type and its non-secret fields. */
    auth: jsonb("auth").$type<ConnectorAuthConfig>().notNull(),
    /** Encrypted JSON: the auth type's secrets and the custom headers (names and values). */
    secretsCiphertext: text("secrets_ciphertext"),
    /** Custom header names, in clear for Settings; their values are in `secrets_ciphertext`. */
    headerNames: jsonb("header_names").$type<string[]>().notNull().default([]),
    /** Encrypted JSON: an OAuth grant (sign-in), or the last client credentials token. */
    grantCiphertext: text("grant_ciphertext"),
    /** The OAuth grant was refused for good: agents lose the connector until an admin signs in again. */
    expiredAt: timestamptz("expired_at"),
    pendingCiphertext: text("pending_ciphertext"),
    /** SHA-256 (hex) of a sign-in's OAuth `state`: how the callback finds the row. */
    pendingStateHash: text("pending_state_hash"),
    pendingBy: uuid("pending_by").references(() => users.id, { onDelete: "set null" }),
    pendingExpiresAt: timestamptz("pending_expires_at"),
    connectedBy: uuid("connected_by").references(() => users.id, { onDelete: "set null" }),
    connectedAt: timestamptz("connected_at"),
    /** The server's tools, its instructions and what it called itself, read by each check. */
    tools: jsonb("tools").$type<ConnectorCachedTool[]>(),
    instructions: text("instructions"),
    serverInfo: jsonb("server_info").$type<{ name?: string; version?: string }>(),
    /** Tools an admin turned off, by the server's names. */
    disabledTools: jsonb("disabled_tools").$type<string[]>().notNull().default([]),
    checkedAt: timestamptz("checked_at"),
    lastError: text("last_error"),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamptz("created_at").notNull().$defaultFn(now),
    updatedAt: timestamptz("updated_at").notNull().$defaultFn(now),
  },
  (t) => [
    uniqueIndex("connectors_workspace_slug_idx").on(t.workspaceId, t.slug),
    uniqueIndex("connectors_pending_state_idx").on(t.pendingStateHash),
  ]
);

/**
 * The MCP session each conversation talks to a connector in (Streamable HTTP
 * only), so a stateful server keeps its state across
 * a conversation's calls. `session_id` is a manager's session: its subagents
 * share it. Cleared when the connector's URL or credentials change.
 */
export const connectorSessions = sqliteTable(
  "connector_sessions",
  {
    connectorId: uuid("connector_id")
      .notNull()
      .references(() => connectors.id, { onDelete: "cascade" }),
    sessionId: uuid("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    mcpSessionId: text("mcp_session_id").notNull(),
    protocolVersion: text("protocol_version"),
    updatedAt: timestamptz("updated_at").notNull().$defaultFn(now),
  },
  (t) => [primaryKey({ columns: [t.connectorId, t.sessionId] })]
);

export const sessions = sqliteTable(
  "sessions",
  {
    id: uuid("id").primaryKey().$defaultFn(randomUUID),
    /**
     * Null only for an account-level session (a director session) whose user
     * belongs to no workspace yet; workspace sessions always have one. The
     * anchor is not an access boundary: director queries filter by user and
     * kind, never by this column.
     */
    workspaceId: uuid("workspace_id").references(() => workspaces.id, { onDelete: "cascade" }),
    /**
     * The user whose sessions these are. Nullable in the database, but every
     * session (including subagent sessions) has one, and queries always filter
     * by it.
     */
    userId: uuid("user_id").references(() => users.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    createdAt: timestamptz("created_at").notNull().$defaultFn(now),
    updatedAt: timestamptz("updated_at").notNull().$defaultFn(now),
    /**
     * Real last activity in the conversation: updated by `appendEvents` on
     * every event (message, tool call, streamed text), unlike `updatedAt`,
     * which only moves on the turn's changes.
     */
    lastActivityAt: timestamptz("last_activity_at").notNull().$defaultFn(now),
    agent: jsonb("agent").$type<AgentSession>(),
    activeRun: jsonb("active_run").$type<RunInfo>(),
    /**
     * The last run that finished, so the sidebar can show how the session's
     * latest turn ended. It stays after the session is opened, and a new run
     * replaces it (or clears it while it is queued or running).
     */
    lastRun: jsonb("last_run").$type<RunInfo>(),
    /**
     * Manager agent of the latest run. Not a foreign key: the agent may be
     * deleted later (new runs then use the default manager), and an FK
     * action would lock session rows from the agents side, against the
     * session-first lock order.
     */
    agentId: uuid("agent_id"),
    /** Seq of the last event appended to the session's log (the snapshot cursor). */
    lastSeq: integer("last_seq").notNull().default(0),
    kind: sessionKind("kind").notNull().default("chat"),
    /** For a subagent session: the session of the manager that spawned it. */
    parentSessionId: uuid("parent_session_id").references((): AnySQLiteColumn => sessions.id, {
      onDelete: "cascade",
    }),
    /** Wake runs started since the user last wrote. Capped by `MAX_AUTO_WAKES`. */
    autoWakes: integer("auto_wakes").notNull().default(0),
    /**
     * When the user archived the session. Archived sessions leave the sidebar
     * and are listed under Settings → Archived sessions, where they can be
     * restored or deleted for good.
     */
    archivedAt: timestamptz("archived_at"),
    /**
     * When the user pinned the session. Pinned sessions stay at the top of the
     * sidebar, above the "Recent" group, until they are unpinned.
     */
    pinnedAt: timestamptz("pinned_at"),
    /**
     * How much autonomy the session has when the platform would otherwise
     * ask the user first: `ask_first` (the default)
     * makes destructive GitHub calls wait for the user's confirmation;
     * `automatic` approves them automatically. Director sessions use it;
     * workspace sessions keep the default.
     */
    autonomy: text("autonomy").$type<SessionAutonomy>().notNull().default("ask_first"),
    /**
     * For a task session: the task its manager works
     * on. Deleting the task deletes the session (`deleteTask` stops its runs
     * first). Null for every other kind.
     */
    taskId: uuid("task_id").references((): AnySQLiteColumn => tasks.id, { onDelete: "cascade" }),
  },
  (t) => [
    index("sessions_parent_idx").on(t.parentSessionId),
    // A task has at most one session. Only task sessions set the column, so
    // the index needs no `where`.
    uniqueIndex("sessions_task_idx").on(t.taskId),
    // The sidebar only lists chats; subagent transcripts are reached from them.
    index("sessions_updated_at_idx")
      .on(t.workspaceId, t.updatedAt)
      .where(sql`${t.kind} = 'chat'`),
    // The account's list of sessions: one user's, in every workspace, archived
    // or not. The transcripts, which are many more, are left out.
    index("sessions_user_idx")
      .on(t.userId, t.updatedAt)
      .where(sql`${t.kind} in ('chat', 'director')`),
  ]
);

/**
 * The Inbox: notifications for one user in one workspace. Rows are produced by
 * the backend (there is no public create endpoint); each user only sees their
 * own.
 */
export const inboxItems = sqliteTable(
  "inbox_items",
  {
    id: uuid("id").primaryKey().$defaultFn(randomUUID),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    kind: text("kind")
      .$type<"approval" | "review" | "failure" | "mention" | "done" | "workflow">()
      .notNull(),
    title: text("title").notNull(),
    /** Who or what produced it, e.g. "Manager agent". */
    sender: text("sender").notNull(),
    preview: text("preview").notNull().default(""),
    body: text("body").notNull().default(""),
    unread: boolean("unread").notNull().default(true),
    archived: boolean("archived").notNull().default(false),
    /** When it was archived; the archived list is ordered by it. */
    archivedAt: timestamptz("archived_at"),
    sessionId: uuid("session_id").references(() => sessions.id, { onDelete: "set null" }),
    actions: jsonb("actions").$type<string[]>(),
    createdAt: timestamptz("created_at").notNull().$defaultFn(now),
    updatedAt: timestamptz("updated_at").notNull().$defaultFn(now),
  },
  (t) => [
    index("inbox_items_user_idx").on(t.workspaceId, t.userId, t.updatedAt),
    // The inbox's "Archived" view reads one user's archived items, of one
    // workspace or of all. Both are partial, so active items never pay for the index.
    index("inbox_items_archived_idx")
      .on(t.workspaceId, t.userId, t.archivedAt)
      .where(sql`${t.archivedAt} is not null`),
    index("inbox_items_user_archived_idx")
      .on(t.userId, t.archivedAt)
      .where(sql`${t.archivedAt} is not null`),
  ]
);

/**
 * Watchdog escalations: a workspace problem that needs
 * a person's or a director's decision. `source_key` deduplicates (a run and
 * its issue kind), so a repeated sweep doesn't notify twice. Runs lost to the
 * same cause on the same worker share one escalation (`group_key`), and
 * `escalation_runs` says which runs it covers. `director_session_id`
 * is not a foreign key: a session may be deleted while the escalation stays as
 * an audit trail.
 */
export const escalations = sqliteTable(
  "escalations",
  {
    id: uuid("id").primaryKey().$defaultFn(randomUUID),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    source: text("source")
      .$type<"run_issue" | "failed_run" | "watchdog">()
      .notNull(),
    /** Stable per problem: "<run id>:<issue kind>" or "<run id>:failed", of its first run. */
    sourceKey: text("source_key").notNull(),
    /** Who hears about it, the worker and the cause; null when it stands alone. */
    groupKey: text("group_key"),
    severity: text("severity").$type<"warning" | "critical">().notNull().default("warning"),
    title: text("title").notNull(),
    body: text("body").notNull().default(""),
    status: text("status")
      .$type<"open" | "in_progress" | "resolved" | "dismissed">()
      .notNull()
      .default("open"),
    /** The session that had the problem, for `read_session`. */
    sessionId: uuid("session_id").references(() => sessions.id, { onDelete: "set null" }),
    /** The director session that took it, when one did. Not a FK. */
    directorSessionId: uuid("director_session_id"),
    /** The director's note when it resolved or dismissed it. */
    resolution: text("resolution").notNull().default(""),
    createdAt: timestamptz("created_at").notNull().$defaultFn(now),
    updatedAt: timestamptz("updated_at").notNull().$defaultFn(now),
  },
  (t) => [
    uniqueIndex("escalations_source_idx").on(t.source, t.sourceKey),
    index("escalations_open_idx").on(t.workspaceId, t.status, t.createdAt),
    index("escalations_group_idx")
      .on(t.workspaceId, t.groupKey, t.updatedAt)
      .where(sql`${t.groupKey} is not null`),
  ]
);

/**
 * The runs an escalation covers. A run belongs to one
 * escalation, so the primary key is what keeps a later sweep, or a second
 * issue of the same run, from alerting again. Not a foreign key to `runs`:
 * like `run_issues`, it outlives the run.
 */
export const escalationRuns = sqliteTable(
  "escalation_runs",
  {
    runId: text("run_id").primaryKey(),
    escalationId: uuid("escalation_id")
      .notNull()
      .references(() => escalations.id, { onDelete: "cascade" }),
    sessionId: uuid("session_id"),
    /** The run issue that says most about it; null for a failed run without one. */
    kind: text("kind"),
    message: text("message").notNull(),
    /** When the run's last issue was recorded. */
    at: timestamptz("at").notNull(),
  },
  (t) => [index("escalation_runs_escalation_idx").on(t.escalationId, t.at)]
);

/** What each session works on, restored by its next run. */
export const sessionRepositories = sqliteTable(
  "session_repositories",
  {
    sessionId: uuid("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    repositoryId: uuid("repository_id")
      .notNull()
      .references(() => repositories.id, { onDelete: "cascade" }),
    /** The session's branch in that repository. */
    branch: text("branch").notNull(),
    /** The branch it was created from. */
    baseBranch: text("base_branch").notNull(),
    /** The last commit pushed. Null: never pushed. */
    pushedSha: text("pushed_sha"),
    /** The pull request opened from `branch` through the GitHub API. */
    pullRequestNumber: integer("pull_request_number"),
    pullRequestUrl: text("pull_request_url"),
    pullRequestTitle: text("pull_request_title"),
    /** GitHub's state as last read: `open`, `merged` or `closed`. */
    pullRequestState: text("pull_request_state").$type<SessionPullRequest["state"]>(),
    /** GitHub's `mergeable`, as last read; null means unknown or not read yet. */
    pullRequestMergeable: boolean("pull_request_mergeable"),
    /** The subagent resolving the pull request's merge conflicts, while one runs. Not a FK. */
    conflictSubagentId: uuid("conflict_subagent_id"),
    /**
     * The automatic merge of `branch`: a chat session's
     * into the default branch when the workspace has it on, a delegated
     * subagent's into its manager's branch always. `pending`/`merging` are the
     * sweeper's steps; null: nothing queued, or new work was pushed since the
     * last result.
     */
    autoMergeState: text("auto_merge_state").$type<SessionAutoMerge["state"]>(),
    /** The branch the automatic merge lands on: the default branch, or the manager's. */
    autoMergeInto: text("auto_merge_into"),
    /** The merge commit GitHub made on that branch. */
    autoMergeSha: text("auto_merge_sha"),
    /** Why the automatic merge stopped, for `blocked`. */
    autoMergeError: text("auto_merge_error"),
    /** Conflict fixers started for the pushed commit; reset when the branch is pushed again. */
    autoMergeAttempts: integer("auto_merge_attempts").notNull().default(0),
    /** When the state was last written; a stale `merging` row is requeued. */
    autoMergeAt: timestamptz("auto_merge_at"),
    /**
     * Who is merging the row, while an agent holds the merge: a merger that
     * claimed a queued one, or the conflict fixer started for it
     *. Null when nobody is. Not a FK.
     */
    mergeClaimSessionId: uuid("merge_claim_session_id"),
    /** The claiming agent's name. */
    mergeClaimAgent: text("merge_claim_agent"),
    /** When the claim was taken; one older than `MERGE_CLAIM_STALE_MS` is free. */
    mergeClaimAt: timestamptz("merge_claim_at"),
    /** The holder's note: what it is doing, or why it stopped. */
    mergeNote: text("merge_note"),
    updatedAt: timestamptz("updated_at").notNull().$defaultFn(now),
  },
  (t) => [primaryKey({ columns: [t.sessionId, t.repositoryId] })]
);

/** One workflow run as a watch remembers it. */
export type WatchedCiRun = CiRun & {
  /** GitHub's id and attempt: a re-run keeps the id and is the next attempt. */
  id: number;
  attempt: number;
  /** Its failure is in `ci_watches.failures`, or was sent to the manager. */
  reported?: boolean;
};

/** A failed workflow run, with what the manager needs to fix it. */
export type CiFailure = {
  workflow: string;
  url: string;
  /** GitHub's conclusion in words: "failure", "timed out"… */
  conclusion: string;
  /** The failed jobs; `log` is the part around the error, null when it can't be read. */
  jobs: { name: string; url: string; step: string | null; log: string | null }[];
};

/**
 * GitHub Actions on a commit a session pushed, for workspaces that wait for it
 * (`workspaces.wait_for_ci`, see `ci-watch.ts`). A row says something only
 * while `sha` is the `pushed_sha` of its `session_repositories` row: after
 * another push it is about an old commit, and the next watch replaces it.
 */
export const ciWatches = sqliteTable(
  "ci_watches",
  {
    sessionId: uuid("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    repositoryId: uuid("repository_id")
      .notNull()
      .references(() => repositories.id, { onDelete: "cascade" }),
    sha: text("sha").notNull(),
    state: text("state").$type<SessionCi["state"]>().notNull().default("waiting"),
    runs: jsonb("runs").$type<WatchedCiRun[]>().notNull().$defaultFn(() => []),
    /** Why the workflows can't be read. */
    error: text("error"),
    /** Failures the manager hasn't been told about yet. */
    failures: jsonb("failures").$type<CiFailure[]>(),
    /** The commit's workflow files were read, and a pull request opened if they need one. */
    prepared: boolean("prepared").notNull().default(false),
    /** When the wait began; again after a re-run or a new pull request. */
    startedAt: timestamptz("started_at").notNull().$defaultFn(now),
    /** When to ask GitHub next. Null: never again. */
    checkAt: timestamptz("check_at").$defaultFn(now),
  },
  (t) => [
    primaryKey({ columns: [t.sessionId, t.repositoryId] }),
    index("ci_watches_check_idx").on(t.checkAt),
  ]
);

export const messages = sqliteTable(
  "messages",
  {
    sessionId: uuid("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    id: text("id").notNull(),
    /** Seq of the event that added the message; orders the conversation. */
    position: integer("position").notNull(),
    role: text("role").$type<ChatMessage["role"]>().notNull(),
    /** When a person wrote the message, or the reply was finished (`ChatMessage.sentAt`). */
    sentAt: timestamptz("sent_at").notNull().$defaultFn(now),
    /**
     * The run the message belongs to: the run a user message started, or the
     * run whose worker wrote an assistant message.
     */
    runId: text("run_id"),
    versions: jsonb("versions").$type<string[]>().notNull(),
    /** The reply's segments in the order the agent produced them. */
    blocks: jsonb("blocks").$type<ChatBlock[]>(),
    reasoning: jsonb("reasoning").$type<NonNullable<ChatMessage["reasoning"]>>(),
    tools: jsonb("tools").$type<ChatTool[]>(),
    sources: jsonb("sources").$type<ChatSource[]>(),
    streaming: boolean("streaming").notNull().default(false),
    /** Null for ordinary messages. */
    kind: text("kind").$type<NonNullable<ChatMessage["kind"]>>(),
    /** For kind 'subagent-report': which subagents the report covers (for the UI). */
    report: jsonb("report").$type<SubagentReport>(),
    /** For kind 'ci-failure': the workflows that failed (for the UI). */
    ci: jsonb("ci").$type<CiFailureReport>(),
    /** The files on the message, in the order added. Null: none. */
    attachments: jsonb("attachments").$type<FileAttachment[]>(),
  },
  (t) => [
    primaryKey({ columns: [t.sessionId, t.id] }),
    index("messages_session_position_idx").on(t.sessionId, t.position),
  ]
);

export const sessionEvents = sqliteTable(
  "session_events",
  {
    sessionId: uuid("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    seq: integer("seq").notNull(),
    at: timestamptz("at").notNull(),
    runId: text("run_id"),
    event: jsonb("event").$type<SessionEvent>().notNull(),
  },
  (t) => [primaryKey({ columns: [t.sessionId, t.seq] })]
);

/**
 * Messages a person wrote while the session's run was still working
 *. They are not in the conversation yet: each one
 * becomes a user message and a run when the run before it ends, in `id`
 * order, so the conversation's order is never in doubt.
 *
 * The files the message carries are already uploaded and point at
 * `message_id` (the id the message will have), so the unattached-upload
 * sweeper leaves them alone.
 */
export const queuedMessages = sqliteTable(
  "queued_messages",
  {
    /** Insertion order: the session's queue is FIFO. */
    id: integer("id").primaryKey({ autoIncrement: true }),
    sessionId: uuid("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    /** The id the user message gets when the turn starts (client-generated). */
    messageId: text("message_id").notNull(),
    /**
     * The manager that answers it, resolved when the message was written. Not
     * a FK: the agent may be deleted before the turn starts, and the turn then
     * falls back to the session's manager or the workspace's default.
     */
    agentId: uuid("agent_id"),
    /** What the person wrote. Empty when the message only carries files. */
    text: text("text").notNull(),
    createdAt: timestamptz("created_at").notNull().$defaultFn(now),
    /**
     * The run whose agent is to read it while it works. It leaves the queue
     * when the runner says the agent read it; if the run ends first, it is a
     * message like any other here. Not a FK: a run that is over means nothing.
     */
    steerRunId: text("steer_run_id"),
  },
  (t) => [
    uniqueIndex("queued_messages_session_message_idx").on(t.sessionId, t.messageId),
    index("queued_messages_session_idx").on(t.sessionId, t.id),
  ]
);

/**
 * Files attached to messages: uploaded by the session's user, or sent by an
 * agent with `send_file`. The content is in the file storage under
 * `storage_key`; deleting a row doesn't delete it (see `deleteSession` and the
 * sweeper in `lib/server/files/`).
 */
export const files = sqliteTable(
  "files",
  {
    id: uuid("id").primaryKey().$defaultFn(randomUUID),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    /** The session it was uploaded to or sent in. */
    sessionId: uuid("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    /** The message it was first attached to. Null: uploaded, not attached yet. */
    messageId: text("message_id"),
    /** The run that sent it. Null: the user uploaded it. */
    runId: text("run_id"),
    /** `sanitizeFileName`d. */
    name: text("name").notNull(),
    contentType: text("content_type").notNull(),
    size: integer("size").notNull(),
    /** `<workspace id>/<session id>/<file id>`. */
    storageKey: text("storage_key").notNull(),
    createdAt: timestamptz("created_at").notNull().$defaultFn(now),
  },
  (t) => [
    index("files_session_idx").on(t.sessionId),
    index("files_run_idx").on(t.runId),
    // For the sweeper that deletes uploads never attached to a message.
    index("files_unattached_idx")
      .on(t.createdAt)
      .where(sql`${t.messageId} is null`),
  ]
);

export const runStatus = enumColumn([
  "queued",
  "running",
  "completed",
  "cancelled",
  "failed",
]);

export const runTrigger = enumColumn(["user", "wake", "subagent", "workflow"]);

/** Statuses of a run that has not ended. */
export const ACTIVE_RUN_STATUSES = ["queued", "running"] as const;

export const runs = sqliteTable(
  "runs",
  {
    id: text("id").primaryKey(),
    sessionId: uuid("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    status: runStatus("status").notNull(),
    error: text("error"),
    /**
     * SHA-256 (hex) of the token the runner authenticates with. Null until a
     * worker claims the run; replaced on every claim.
     */
    tokenHash: text("token_hash"),
    /**
     * The model secret chosen for the run when its runner fetched it. Null:
     * none, so it uses the worker's own credentials. Not a FK: history
     * outlives secrets.
     */
    modelSecretId: uuid("model_secret_id"),
    /** The runner has fetched its assignment or reported events. */
    attached: boolean("attached").notNull().default(false),
    /** The worker holding the current attempt. Not a FK: history outlives workers. */
    workerId: text("worker_id"),
    /** Claims of this run so far. */
    dispatchAttempts: integer("dispatch_attempts").notNull().default(0),
    /** When the current attempt was claimed. */
    claimedAt: timestamptz("claimed_at"),
    /** The provider's id for the current attempt's sandbox, from the heartbeat. */
    sandboxId: text("sandbox_id"),
    /**
     * `SandboxIsolation` of the worker that claimed the current attempt, or
     * null before the first claim and after a requeue. `none` runs the agent
     * guarded.
     */
    isolation: text("isolation"),
    /**
     * The engine that has the files the run worked in (`SessionDataItem.engine`),
     * set and reset with `isolation`. Also reset when its worker is removed: one
     * with the same name may be another machine.
     */
    engine: text("engine"),
    /** Last worker event seq applied; lower ones are duplicates. */
    workerSeq: integer("worker_seq").notNull().default(0),
    cancelRequested: boolean("cancel_requested").notNull().default(false),
    /**
     * Worker requests push this forward. Once it passes, the run is closed:
     * as failed (the worker went silent) or, after a cancel, as cancelled.
     */
    leaseExpiresAt: timestamptz("lease_expires_at").notNull(),
    createdAt: timestamptz("created_at").notNull().$defaultFn(now),
    /** When its runner started. Null: it didn't. */
    startedAt: timestamptz("started_at"),
    finishedAt: timestamptz("finished_at"),
    trigger: runTrigger("trigger").notNull().default("user"),
    /** Who ran it, as its runner last reported (`SessionRun`). */
    agentName: text("agent_name"),
    model: text("model"),
    runtime: text("runtime"),
    /** What it used, from the same report. */
    stats: jsonb("stats").$type<RunStats>(),
    /** For a subagent's run: the manager run that spawned it. Not a FK. */
    parentRunId: text("parent_run_id"),
    /**
     * When a runner request last reached the backend (assignment or events).
     * A run that goes silent keeps it, so its run issue says how long it was
     * quiet.
     */
    lastContactAt: timestamptz("last_contact_at"),
    /** When the claiming worker's heartbeat last listed this run's sandbox. */
    sandboxSeenAt: timestamptz("sandbox_seen_at"),
    /** The latest health the runner sent with its events (`RunnerHealth`). */
    runnerHealth: jsonb("runner_health").$type<RunnerHealth>(),
    /** What the run left in its working directory. Null when its runner didn't say. */
    workspaceState: jsonb("workspace_state").$type<RunWorkspaceState>(),
    // The long columns come last: SQLite reads a row up to the last column a
    // query wants, and a session's list of runs wants none of these.
    assignment: jsonb("assignment").$type<StoredRunAssignment>().notNull(),
    /**
     * The workspace's environment variables as they were when the run was
     * queued, encrypted JSON bound to the run.
     * An empty string marks a run queued with no variables; null is a run
     * from before the feature (snapshotted on its first assignment fetch).
     * Never stored in `assignment`, so a queued run keeps its values even
     * after an edit or deletion, without exposing them in the assignment.
     */
    environmentVariablesCiphertext: text("environment_variables_ciphertext"),
  },
  (t) => {
    const active = sql`${t.status} in ('queued', 'running')`;
    return [
      // A session's runs, newest last. It holds everything the session files'
      // rules ask of the last ones (`session-files-store.ts`), so they read no row.
      index("runs_session_idx").on(
        t.sessionId,
        t.createdAt,
        t.finishedAt,
        t.workerId,
        t.isolation,
        t.engine,
        sql`(${t.workspaceState} ->> 'clean')`
      ),
      // At most one reply in progress per session.
      uniqueIndex("runs_one_active_per_session_idx").on(t.sessionId).where(active),
      // For the sweeper that closes runs whose lease expired.
      index("runs_active_lease_idx").on(t.leaseExpiresAt).where(active),
      // For workers claiming queued runs, oldest first.
      index("runs_dispatch_queue_idx")
        .on(t.createdAt)
        .where(sql`${t.status} = 'queued' and ${t.workerId} is null`),
    ];
  }
);

/**
 * Everything that went wrong around a run, with the context to tell why
 *: every failed run, requeue and expired lease, every
 * sandbox that exited badly or was destroyed while running, and what runners
 * report about losing the backend. Append-only; the sweeper deletes rows
 * older than `RUN_ISSUE_RETENTION_DAYS`.
 *
 * `run_id` and `session_id` are not FKs: an issue must outlive the run's
 * retry and survive long enough to investigate. Deleting the workspace
 * deletes them.
 */
export const runIssues = sqliteTable(
  "run_issues",
  {
    id: uuid("id").primaryKey().$defaultFn(randomUUID),
    runId: text("run_id").notNull(),
    sessionId: uuid("session_id"),
    workspaceId: uuid("workspace_id").references(() => workspaces.id, { onDelete: "cascade" }),
    /** The run's attempt (`runs.dispatch_attempts`) the issue belongs to, when known. */
    attempt: integer("attempt"),
    workerId: text("worker_id"),
    source: text("source").$type<RunIssueSource>().notNull(),
    kind: text("kind").notNull(),
    message: text("message").notNull(),
    details: jsonb("details").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamptz("created_at").notNull().$defaultFn(now),
  },
  (t) => [
    index("run_issues_run_idx").on(t.runId, t.createdAt),
    index("run_issues_session_idx").on(t.sessionId, t.createdAt),
    index("run_issues_created_idx").on(t.createdAt),
  ]
);

/**
 * The runtime transcript a run saved: its SDK
 * session (Claude Code's, Pi's), gzip in the file storage, which a later run
 * of the session continues instead of starting over from the text history.
 * A run saves it while it goes and once it is done, replacing the object each
 * time. Saving one drops the session's others except the one it continued.
 */
export const runTranscripts = sqliteTable(
  "run_transcripts",
  {
    runId: text("run_id")
      .primaryKey()
      .references(() => runs.id, { onDelete: "cascade" }),
    sessionId: uuid("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    /** Null for an account-level session with no workspace anchor (director). */
    workspaceId: uuid("workspace_id").references(() => workspaces.id, { onDelete: "cascade" }),
    /** `RuntimeInfo.id` of the runtime that wrote it; only it can read it. */
    runtime: text("runtime").notNull(),
    /** The model secret it was written with, when one was chosen. Not a FK, as in `runs`. */
    modelSecretId: uuid("model_secret_id"),
    /** `<workspace id or account>/<session id>/transcript-<run id>`. */
    storageKey: text("storage_key").notNull(),
    /** Compressed size in bytes. */
    size: integer("size").notNull(),
    updatedAt: timestamptz("updated_at").notNull().$defaultFn(now),
  },
  (t) => [index("run_transcripts_session_idx").on(t.sessionId)]
);

export type RunTranscriptRow = typeof runTranscripts.$inferSelect;

/**
 * The external workers a server admin added, each with a token of its own.
 * The built-in worker has no row, so it is always public. Deleting a row
 * revokes the token.
 */
export const externalWorkers = sqliteTable("external_workers", {
  /** The name the admin gave it, also its id in `workers` and `runs`. */
  id: text("id").primaryKey(),
  /** SHA-256 of the token, which is shown once and never stored. */
  tokenHash: text("token_hash").notNull().unique(),
  /**
   * The organization whose work it takes, and nobody else's, set by a server
   * admin in Server settings → Workers. Null: public, it takes every
   * organization's. No `on delete`: an organization with workers can't be
   * deleted, or they would silently turn public.
   */
  organizationId: uuid("organization_id").references(() => organizations.id),
  createdAt: timestamptz("created_at").notNull().$defaultFn(now),
});

/**
 * The workers that have connected, built-in or external. A worker is online
 * while `last_seen_at` is newer than `WORKER_LEASE_MS`. Claims and heartbeats
 * upsert the row; it goes when the worker is removed.
 */
export const workers = sqliteTable("workers", {
  /** The external worker's name; `local` for the built-in one. */
  id: text("id").primaryKey(),
  /** Random per process. Tells a restart apart from two processes sharing an id. */
  instanceId: text("instance_id").notNull(),
  /** `SandboxProvider.name`, e.g. "local". */
  provider: text("provider").notNull(),
  /** `SandboxProvider.isolation`, updated by claims and heartbeats. */
  isolation: text("isolation").notNull().default("none"),
  slots: integer("slots").notNull(),
  /** Sandboxes it held at its last heartbeat. */
  active: integer("active").notNull().default(0),
  startedAt: timestamptz("started_at").notNull().$defaultFn(now),
  lastSeenAt: timestamptz("last_seen_at").notNull().$defaultFn(now),
  /** What this process found on its machine. Null until it said. */
  capabilities: jsonb("capabilities").$type<WorkerCapabilities>(),
  /** How far this process is with its settings. Null until it said, and for a worker that never does. */
  status: jsonb("status").$type<WorkerStatus>(),
  /** How busy its machine was at the last heartbeat. Null until it said. */
  load: jsonb("load").$type<WorkerLoad>(),
  /** The session files it keeps, in sum. Null until it said. */
  sessionData: jsonb("session_data").$type<NonNullable<WorkerInfo["sessionData"]>>(),
  /** Its own build, as of its last heartbeat. Null for one that doesn't say. */
  version: jsonb("version").$type<KnownVersion>(),
  /** How far it is with this server's build (`worker-updates.ts`). Outlives the process: the next one is the new build, or isn't. */
  update: jsonb("update").$type<WorkerUpdate>(),
});

/**
 * The settings of a worker, once an admin changed them (docs/runtimes.md §2).
 * No row: `defaultWorkerSettings`. The built-in worker has one like the others,
 * so there is no FK to `external_workers`; removing a worker deletes its row.
 */
export const workerSettings = sqliteTable("worker_settings", {
  workerId: text("worker_id").primaryKey(),
  /** Grows with every change. */
  revision: integer("revision").notNull(),
  /**
   * The revision that last changed how runs are made, as opposed to how many or
   * for how long. A worker that hasn't got that far gets no runs: it would
   * still make them the old way.
   */
  runtimeRevision: integer("runtime_revision").notNull(),
  value: jsonb("value").$type<WorkerSettings>().notNull(),
  updatedAt: timestamptz("updated_at").notNull().$defaultFn(now),
});

/**
 * Names this installation, one row that is made with the database
 * (`database/installation.sql`). Workers label what they create with it, so two
 * servers can share a machine.
 */
export const installation = sqliteTable(
  "installation",
  {
    id: integer("id").primaryKey().default(1),
    installId: text("install_id").notNull(),
  },
  (t) => [check("installation_single_row", sql`${t.id} = 1`)]
);

/**
 * The image a workspace's runs start from (docs/runtimes.md §4). No row: nobody
 * chose one, the worker's default image.
 */
export const workspaceImages = sqliteTable(
  "workspace_images",
  {
    workspaceId: uuid("workspace_id")
      .primaryKey()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: ["default", "registry", "dockerfile"] }).notNull(),
    /** `registry`: what to pull. */
    image: text("image"),
    /**
     * `dockerfile`: whose repository. No `on delete`: `deleteRepository` refuses
     * one that is in use here, or the workspace's runs would wait forever.
     */
    repositoryId: uuid("repository_id").references(() => repositories.id),
    dockerfile: text("dockerfile"),
    context: text("context"),
    /** Null: the default branch. */
    branch: text("branch"),
    /** `img_` and 20 characters, new with every save and rebuild. Null for the default. */
    imageId: text("image_id").unique(),
    /** Whose git access the workers read the repository with. */
    savedBy: uuid("saved_by").references(() => users.id, { onDelete: "set null" }),
    /** When `image_id` was made. */
    updatedAt: timestamptz("updated_at").notNull().$defaultFn(now),
    /** This version was started by the schedule: workers make it without their build cache. */
    fresh: boolean("fresh").notNull().default(false),
    /** Stays while the image is the default one, for when it no longer is. */
    schedule: jsonb("schedule").$type<RebuildSchedule>(),
    /** When the sweeper makes the next version. Null without a schedule, and for the default. */
    nextRebuildAt: timestamptz("next_rebuild_at"),
  },
  (t) => [
    index("workspace_images_next_rebuild_idx").on(t.nextRebuildAt),
    index("workspace_images_repository_idx").on(t.repositoryId),
    index("workspace_images_saved_by_idx").on(t.savedBy),
  ]
);

/**
 * Where a worker is with a workspace's image: the current one, and until that is
 * ready there, the last one that was. Written from its heartbeats
 * (`worker-images.ts`), which also delete what is no longer either.
 */
export const workerImages = sqliteTable(
  "worker_images",
  {
    imageId: text("image_id").notNull(),
    workerId: text("worker_id").notNull(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    /** What it is made from: the workspace may have chosen another since. */
    source: jsonb("source").$type<WantedImage["source"]>().notNull(),
    /** `workspace_images.updated_at` when the image was the current one: which of two is newer. */
    chosenAt: timestamptz("chosen_at").notNull(),
    state: text("state", { enum: ["queued", "preparing", "ready", "failed"] }).notNull(),
    error: text("error"),
    commit: text("commit"),
    sizeBytes: integer("size_bytes"),
    updatedAt: timestamptz("updated_at").notNull().$defaultFn(now),
  },
  (t) => [
    primaryKey({ columns: [t.imageId, t.workerId] }),
    index("worker_images_worker_idx").on(t.workerId, t.workspaceId),
    index("worker_images_workspace_idx").on(t.workspaceId),
  ]
);

/** The end of the log of a `worker_images` row's latest build. Apart, so that row stays small. */
export const workerImageLogs = sqliteTable(
  "worker_image_logs",
  {
    imageId: text("image_id").notNull(),
    workerId: text("worker_id").notNull(),
    /** The last chunk in `text` (`ImageLogChunk.seq`). */
    seq: integer("seq").notNull(),
    /** At most `MAX_IMAGE_LOG_CHARS`. */
    text: text("text").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.imageId, t.workerId] }),
    foreignKey({
      columns: [t.imageId, t.workerId],
      foreignColumns: [workerImages.imageId, workerImages.workerId],
    }).onDelete("cascade"),
  ]
);

/**
 * The backend's own bookkeeping, one row (`id = 1`). The run sweeper records
 * when it last ran: a gap means no instance was sweeping, because the app or
 * the database was away, and the leases measured across it are shifted by the
 * gap so an outage doesn't look like a silent runner
 *.
 */
export const controlPlane = sqliteTable(
  "control_plane",
  {
    id: integer("id").primaryKey().default(1),
    /** When a sweeper last started a tick, on the database's clock. */
    sweptAt: timestamptz("swept_at").notNull(),
  },
  (t) => [check("control_plane_single_row", sql`${t.id} = 1`)]
);

/**
 * Instance ids a worker id has used. The first request from a new instance
 * takes the worker id over; later requests from any other instance get 409.
 * Kept apart from `workers` so a takeover can't be undone by the old process.
 */
export const workerInstances = sqliteTable(
  "worker_instances",
  {
    workerId: text("worker_id").notNull(),
    instanceId: text("instance_id").notNull(),
    firstSeenAt: timestamptz("first_seen_at").notNull().$defaultFn(now),
  },
  (t) => [primaryKey({ columns: [t.workerId, t.instanceId] })]
);

export const agentRole = enumColumn(["manager", "worker"]);

/**
 * Platform tool calls the backend executed, keyed by the run and the call id
 * the worker generated. Makes retries idempotent and leaves an audit trail.
 */
export const runToolCalls = sqliteTable(
  "run_tool_calls",
  {
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    /** Generated by the worker per call; reused on retries. */
    callId: text("call_id").notNull(),
    tool: text("tool").notNull(),
    input: jsonb("input").$type<Record<string, unknown>>().notNull(),
    result: jsonb("result").$type<PlatformToolResult>().notNull(),
    createdAt: timestamptz("created_at").notNull().$defaultFn(now),
  },
  (t) => [primaryKey({ columns: [t.runId, t.callId] })]
);

/**
 * Calls a director or manager asked to make, waiting for the user's
 * confirmation. The
 * tool answers with `code` instead of acting; the call goes through only when
 * it is made again with the same request and that code, after the user's own
 * message in the same session said "confirm <code>". A code works once, until
 * `expires_at`.
 */
export const toolConfirmations = sqliteTable(
  "tool_confirmations",
  {
    id: uuid("id").primaryKey().$defaultFn(randomUUID),
    /** The director or manager session it was asked in; only its user confirms it. */
    sessionId: uuid("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** The run that asked. Not a foreign key: the record outlives a pruned run. */
    runId: text("run_id").notNull(),
    tool: text("tool").notNull(),
    code: text("code").notNull(),
    /** sha256 of the exact request (`requestFingerprint`). */
    fingerprint: text("fingerprint").notNull(),
    /** What the call does, as the user is asked: "DELETE /repos/acme/web/git/refs/heads/old". */
    action: text("action").notNull(),
    reason: text("reason").notNull(),
    /**
     * The session's last message position when it was asked: the user's
     * confirming message comes after it.
     */
    afterPosition: integer("after_position").notNull(),
    createdAt: timestamptz("created_at").notNull().$defaultFn(now),
    expiresAt: timestamptz("expires_at").notNull(),
    /** When a confirmed call used it, and which run. */
    usedAt: timestamptz("used_at"),
    usedByRunId: text("used_by_run_id"),
  },
  (t) => [uniqueIndex("tool_confirmations_session_code_idx").on(t.sessionId, t.code)]
);

export type ToolConfirmationRow = typeof toolConfirmations.$inferSelect;

/**
 * The model catalog each runner reported, per run or model check. Runners
 * replace their rows at startup and every minute; `getRuntimes` combines the
 * reports that are still fresh. When no runner has reported a runtime
 * recently, its last report (or the built-in list) supplies the models.
 */
export const runtimeModels = sqliteTable(
  "runtime_models",
  {
    /**
     * The run or model check that reported these models. Not a foreign key:
     * a report outlives its run (and session), because the newest report per
     * runtime is the fallback catalog when no worker is active.
     */
    runId: text("run_id").notNull(),
    /** `RuntimeInfo.id`, e.g. "claude-agent-sdk". */
    runtimeId: text("runtime_id").notNull(),
    models: jsonb("models").$type<RuntimeModel[]>().notNull(),
    reportedAt: timestamptz("reported_at").notNull().$defaultFn(now),
  },
  (t) => [
    primaryKey({ columns: [t.runId, t.runtimeId] }),
    index("runtime_models_reported_at_idx").on(t.reportedAt),
  ]
);

/**
 * Model checks (`ModelDiscovery`): a sandbox whose runner only reports its
 * runtimes' models with a user's model secrets, then exits. Workers
 * claim them with the runs, after the runs, and the same dispatch rules apply:
 * a token per claim, leases, requeues and heartbeat cleanup. Ids start with
 * `discovery-`, so dispatch can tell them from runs.
 */
export const modelDiscoveries = sqliteTable(
  "model_discoveries",
  {
    id: text("id").primaryKey(),
    /**
     * The workspace the check was asked from, if any (the agent editor's).
     * Null when the user's model secrets changed: they are account-level.
     */
    workspaceId: uuid("workspace_id").references(() => workspaces.id, { onDelete: "cascade" }),
    /**
     * Whose model secrets the runner gets. Null only
     * for checks queued before model secrets belonged to users.
     */
    userId: uuid("user_id").references(() => users.id, { onDelete: "cascade" }),
    /** `queued` until the runner fetches its assignment, then `running`. Never `cancelled`. */
    status: runStatus("status").notNull(),
    /** `ModelDiscovery["trigger"]`: auto, manual or secrets. */
    trigger: text("trigger").notNull(),
    error: text("error"),
    /** SHA-256 (hex) of the current claim's token, as for runs. */
    tokenHash: text("token_hash"),
    /** The runner has fetched its assignment. */
    attached: boolean("attached").notNull().default(false),
    workerId: text("worker_id"),
    dispatchAttempts: integer("dispatch_attempts").notNull().default(0),
    claimedAt: timestamptz("claimed_at"),
    /** Queue, provisioning and check deadlines, as `runs.lease_expires_at`. */
    leaseExpiresAt: timestamptz("lease_expires_at").notNull(),
    createdAt: timestamptz("created_at").notNull().$defaultFn(now),
    finishedAt: timestamptz("finished_at"),
  },
  (t) => {
    const active = sql`${t.status} in ('queued', 'running')`;
    return [
      index("model_discoveries_workspace_idx").on(t.workspaceId, t.createdAt),
      index("model_discoveries_user_idx").on(t.userId, t.createdAt),
      index("model_discoveries_active_lease_idx").on(t.leaseExpiresAt).where(active),
      index("model_discoveries_queue_idx")
        .on(t.createdAt)
        .where(sql`${t.status} = 'queued' and ${t.workerId} is null`),
    ];
  }
);

export type ModelDiscoveryRow = typeof modelDiscoveries.$inferSelect;

/**
 * Registered agents (see `@apex/protocol/agents`). Each belongs to one member
 * of one workspace: only they see and edit it, and
 * its runs use their model secrets.
 */
export const agents = sqliteTable(
  "agents",
  {
    id: uuid("id").primaryKey().$defaultFn(randomUUID),
    workspaceId: uuid("workspace_id").notNull().references(() => workspaces.id),
    /**
     * The member who owns the agent. Nullable in the database, but every
     * agent has one.
     */
    userId: uuid("user_id").references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    description: text("description").notNull().default(""),
    role: agentRole("role").notNull(),
    instructions: text("instructions").notNull(),
    /** The models it runs on, with their priorities. Checked against the catalog on write. */
    runtimes: jsonb("runtimes").$type<RuntimeChoice[]>().notNull(),
    isDefault: boolean("is_default").notNull().default(false),
    /**
     * Not used any more: full access is a setting of the computer
     * (`WorkerSettings.fullAccess`). The column stays until the schema changes
     * for another reason, because a changed one makes existing databases unusable.
     */
    fullAccess: boolean("full_access").notNull().default(false),
    createdAt: timestamptz("created_at").notNull().$defaultFn(now),
    updatedAt: timestamptz("updated_at").notNull().$defaultFn(now),
    /**
     * Whose turn it is among models with the same priority: those that had
     * one, the latest last, as `<runtime>/<model>` (`model-turns.ts`).
     */
    modelTurns: jsonb("model_turns").$type<string[]>().notNull().default([]),
  },
  (t) => [
    // Names are unique among one member's agents, ignoring case.
    uniqueIndex("agents_owner_name_idx").on(t.workspaceId, t.userId, sql`lower(${t.name})`),
    // At most one default manager per member of a workspace.
    uniqueIndex("agents_owner_default_idx").on(t.workspaceId, t.userId).where(sql`${t.isDefault}`),
  ]
);

export const taskStatus = enumColumn([
  "backlog",
  "todo",
  "in_progress",
  "in_review",
  "done",
  "cancelled",
]);

export const taskPriority = enumColumn(["urgent", "high", "medium", "low", "none"]);

/**
 * The tasks board. Each task has a per-workspace `number` (its key), taken
 * from `workspaces.next_task_number` when it is created.
 */
export const tasks = sqliteTable(
  "tasks",
  {
    id: uuid("id").primaryKey().$defaultFn(randomUUID),
    workspaceId: uuid("workspace_id").notNull().references(() => workspaces.id),
    number: integer("number").notNull(),
    title: text("title").notNull(),
    description: text("description").notNull().default(""),
    status: taskStatus("status").notNull().default("backlog"),
    priority: taskPriority("priority").notNull().default("none"),
    /**
     * The member the task is assigned to, one of the workspace's (checked on
     * write). Only they can start a manager on it, and its runs use their
     * agents and model secrets.
     */
    assigneeUserId: uuid("assignee_user_id").references(() => users.id, { onDelete: "set null" }),
    /**
     * The task's labels: ids of `task_labels` rows of the same workspace, in
     * the order they were added. Checked on write (the label rows are locked
     * while a task takes them), and deleting a label removes its id from every
     * task in the same transaction, so no foreign key is needed.
     */
    labelIds: jsonb("label_ids").$type<string[]>().notNull().default([]),
    createdAt: timestamptz("created_at").notNull().$defaultFn(now),
    updatedAt: timestamptz("updated_at").notNull().$defaultFn(now),
    completedAt: timestamptz("completed_at"),
    /** Set when the task is archived: it leaves the board but nothing is removed. */
    archivedAt: timestamptz("archived_at"),
  },
  (t) => [
    index("tasks_status_created_at_idx").on(t.workspaceId, t.status, t.createdAt),
    uniqueIndex("tasks_number_idx").on(t.workspaceId, t.number),
    index("tasks_assignee_user_idx").on(t.assigneeUserId),
    index("tasks_archived_idx")
      .on(t.workspaceId, t.archivedAt)
      .where(sql`${t.archivedAt} is not null`),
  ]
);

/**
 * The labels a workspace's tasks can carry. Names are
 * unique per workspace, ignoring case; `color` is one of
 * `TASK_LABEL_COLORS`, checked on write.
 */
export const taskLabels = sqliteTable(
  "task_labels",
  {
    id: uuid("id").primaryKey().$defaultFn(randomUUID),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    color: text("color").$type<TaskLabelColor>().notNull().default("gray"),
    description: text("description").notNull().default(""),
    createdAt: timestamptz("created_at").notNull().$defaultFn(now),
    updatedAt: timestamptz("updated_at").notNull().$defaultFn(now),
  },
  (t) => [uniqueIndex("task_labels_name_idx").on(t.workspaceId, sql`lower(${t.name})`)]
);

/**
 * Each task's activity log: comments and the changes made to it. `data`
 * holds the kind's fields (see `TaskActivity` in `@apex/protocol/tasks`).
 */
export const taskActivity = sqliteTable(
  "task_activity",
  {
    id: uuid("id").primaryKey().$defaultFn(randomUUID),
    taskId: uuid("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    kind: text("kind").$type<TaskActivityKind>().notNull(),
    data: jsonb("data").$type<Record<string, unknown>>().notNull().default({}),
    actor: jsonb("actor").$type<TaskActor>().notNull().default({ kind: "user" }),
    createdAt: timestamptz("created_at").notNull().$defaultFn(now),
  },
  (t) => [index("task_activity_task_idx").on(t.taskId, t.createdAt)]
);

export const subagentDelivery = enumColumn([
  "pending",
  "delivered",
  "suppressed",
]);

/**
 * One delegated assignment: a child session and its run, tracked so the
 * manager's panel can show it and the backend can wake the manager when a
 * batch finishes.
 */
export const subagents = sqliteTable(
  "subagents",
  {
    id: uuid("id").primaryKey().$defaultFn(randomUUID),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id),
    /** The manager's session. */
    parentSessionId: uuid("parent_session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    /** The subagent's own session: its transcript. */
    sessionId: uuid("session_id")
      .notNull()
      .unique()
      .references(() => sessions.id, { onDelete: "cascade" }),
    batchId: uuid("batch_id").notNull(),
    /**
     * The manager run whose tool call spawned it. Null for a subagent the
     * platform started on its own: a merge-conflict fix
     *.
     */
    spawnedByRunId: text("spawned_by_run_id"),
    /** Worker-role agent, as configured at spawn time. Not a FK (agents can be deleted). */
    agentId: uuid("agent_id").notNull(),
    agentName: text("agent_name").notNull(),
    title: text("title").notNull(),
    prompt: text("prompt").notNull(),
    taskId: uuid("task_id").references(() => tasks.id, { onDelete: "set null" }),
    /**
     * The worker its manager chose: no other takes its runs (`servesRun`). Null:
     * any. Not a FK: a worker can be removed.
     */
    worker: text("worker"),
    /**
     * The subagent's current run (on `sessionId`). `retry_subagent` replaces
     * it with a new run on the same session.
     */
    runId: text("run_id").notNull(),
    /** Runs it has been given: 1, plus one per `retry_subagent` (at most `MAX_SUBAGENT_ATTEMPTS`). */
    attempts: integer("attempts").notNull().default(1),
    status: runStatus("status").notNull().default("queued"),
    /** Mirrors the child run's agent panel: step, model, runtime. What it used is on its runs. */
    step: text("step").notNull().default("Queued"),
    model: text("model"),
    runtime: text("runtime"),
    /** Final reply text of the subagent's run, cut to `MAX_RESULT_CHARS` by `reportResult` (start and end kept). */
    result: text("result"),
    error: text("error"),
    delivery: subagentDelivery("delivery").notNull().default("pending"),
    /** The parent-session run that received the result (wake or user run). */
    deliveredInRunId: text("delivered_in_run_id"),
    createdAt: timestamptz("created_at").notNull().$defaultFn(now),
    startedAt: timestamptz("started_at"),
    finishedAt: timestamptz("finished_at"),
    /** Last time the panel mirror was written, for throttling. */
    mirroredAt: timestamptz("mirrored_at"),
  },
  (t) => [
    index("subagents_parent_idx").on(t.parentSessionId, t.createdAt),
    index("subagents_batch_idx").on(t.batchId),
    index("subagents_run_idx").on(t.runId),
    // Wake reconciliation scans only undelivered rows.
    index("subagents_pending_idx")
      .on(t.parentSessionId)
      .where(sql`${t.delivery} = 'pending'`),
    index("subagents_task_idx").on(t.taskId),
  ]
);

/** What a server admin sets for the whole server, one row (`id = 1`), once something was set. */
export const serverSettings = sqliteTable(
  "server_settings",
  {
    id: integer("id").primaryKey().default(1),
    /** Anyone may create an account. Off: only with a registration invite. */
    registrationOpen: boolean("registration_open").notNull().default(false),
    /** `local` mode: whether other devices may connect, and from where. Null: never set, so off. */
    remoteAccess: jsonb("remote_access").$type<RemoteAccessSettings>(),
    updatedAt: timestamptz("updated_at").notNull().$defaultFn(now),
  },
  (t) => [check("server_settings_single_row", sql`${t.id} = 1`)]
);

/** What is known about updates, besides what the workers say themselves. */
export type UpdateState = {
  /** Somebody asked for the workers to follow now, which counts for this build of the server. ISO 8601. */
  workers?: { build: string; at: string };
  /** What the admins were told about, as `worker build state`. */
  told?: string[];
};

/** Updates (docs/architecture.md §5.10), one row. No row: nothing was set. */
export const serverUpdates = sqliteTable(
  "server_updates",
  {
    id: integer("id").primaryKey().default(1),
    settings: jsonb("settings").$type<UpdateSettings>(),
    state: jsonb("state").$type<UpdateState>(),
  },
  (t) => [check("server_updates_single_row", sql`${t.id} = 1`)]
);

export type UserRow = typeof users.$inferSelect;
export type OAuthAccountRow = typeof oauthAccounts.$inferSelect;
export type AuthSessionRow = typeof authSessions.$inferSelect;
export type ApiKeyRow = typeof apiKeys.$inferSelect;
export type McpOauthClientRow = typeof mcpOauthClients.$inferSelect;
export type McpOauthGrantRow = typeof mcpOauthGrants.$inferSelect;
export type WorkspaceMemberRow = typeof workspaceMembers.$inferSelect;
export type InboxItemRow = typeof inboxItems.$inferSelect;
export type SessionRow = typeof sessions.$inferSelect;
export type AgentRow = typeof agents.$inferSelect;
export type MessageRow = typeof messages.$inferSelect;
export type RunRow = typeof runs.$inferSelect;
export type RunIssueRow = typeof runIssues.$inferSelect;
export type FileRow = typeof files.$inferSelect;
export type WorkerRow = typeof workers.$inferSelect;
export type WorkspaceImageRow = typeof workspaceImages.$inferSelect;
export type WorkerImageRow = typeof workerImages.$inferSelect;
export type RunToolCallRow = typeof runToolCalls.$inferSelect;
export type SubagentRow = typeof subagents.$inferSelect;
export type RuntimeModelsRow = typeof runtimeModels.$inferSelect;
export type TaskRow = typeof tasks.$inferSelect;
export type TaskActivityRow = typeof taskActivity.$inferSelect;
export type TaskLabelRow = typeof taskLabels.$inferSelect;
export type GitCredentialRow = typeof gitCredentials.$inferSelect;
export type GitHubAppRow = typeof githubApp.$inferSelect;
export type GitHubInstallationRow = typeof githubInstallations.$inferSelect;
export type RepositoryRow = typeof repositories.$inferSelect;
export type RepositoryAccessRow = typeof repositoryAccess.$inferSelect;
export type SessionRepositoryRow = typeof sessionRepositories.$inferSelect;

/** Lifecycle of a workflow run (`workflow_runs.status`). */
export const workflowRunStatus = enumColumn([
  "running",
  "completed",
  "cancelled",
  "failed",
]);

/** Lifecycle of one node inside a workflow run (`workflow_run_nodes.status`). */
export const workflowNodeRunStatus = enumColumn([
  "pending",
  "running",
  "completed",
  "failed",
  "cancelled",
]);

/**
 * Workspace workflows: node graphs the backend executes (see
 * `@apex/protocol/workflows`). The graph is validated on every write. A run
 * snapshots the graph into `workflow_runs.graph`, so edits while it runs
 * don't move the ground under it.
 *
 * `triggerKind`, `nextRunAt` and the webhook secret columns are a denormalized
 * copy of the trigger node: the scheduler finds due schedules with one index
 * scan, and a webhook call can check its secret without parsing the graph.
 * They are rewritten whenever the graph is saved.
 */
export const workflows = sqliteTable(
  "workflows",
  {
    id: uuid("id").primaryKey().$defaultFn(randomUUID),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    description: text("description").notNull().default(""),
    /** A validated `WorkflowGraph`. */
    graph: jsonb("graph").$type<WorkflowGraph>().notNull(),
    /**
     * The member the workflow runs as: its agent
     * nodes run that member's agents with their model secrets, and the node
     * conversations are theirs. The creator at first; null once that account
     * is deleted, and then the workflow can't run until someone takes it over.
     */
    executorId: uuid("executor_id").references(() => users.id, { onDelete: "set null" }),
    /**
     * The member asked to take the workflow over,
     * or null. An admin sets it with `handoverTo`; it is cleared when that
     * member accepts (becoming the executor), declines, or an admin cancels
     * it. The executor stays the current one until then.
     */
    handoverToId: uuid("handover_to_id").references(() => users.id, { onDelete: "set null" }),
    /** When the handover was requested; null when there is none. */
    handoverRequestedAt: timestamptz("handover_requested_at"),
    /**
     * Whether the workflow is turned on. An inactive workflow's automatic
     * triggers (schedule, webhook, task and session events) start no runs;
     * manual runs still work. Pausing clears `nextRunAt`; resuming counts the
     * schedule from then.
     */
    active: boolean("active").notNull().default(true),
    /** The trigger node's kind, kept in step with `graph`. */
    triggerKind: text("trigger_kind").$type<WorkflowTriggerKind>().notNull().default("manual"),
    /** Schedule trigger: the next instant the sweeper should start a run. */
    nextRunAt: timestamptz("next_run_at"),
    /** Webhook trigger: SHA-256 of the secret. The secret itself is never stored. */
    webhookSecretHash: text("webhook_secret_hash"),
    /** Webhook trigger: the secret's first characters, to tell links apart. */
    webhookSecretHint: text("webhook_secret_hint"),
    webhookSecretCreatedAt: timestamptz("webhook_secret_created_at"),
    createdAt: timestamptz("created_at").notNull().$defaultFn(now),
    updatedAt: timestamptz("updated_at").notNull().$defaultFn(now),
  },
  (t) => [
    index("workflows_workspace_idx").on(t.workspaceId),
    // The scheduler's due query; null for workflows that aren't scheduled.
    index("workflows_next_run_idx").on(t.nextRunAt).where(sql`${t.nextRunAt} is not null`),
  ]
);

/**
 * One execution of a workflow. Created by a manual start today; the row is
 * advanced node by node inside the transactions that end each node (a
 * worker finishing an agent run advances the graph in the same commit), so
 * the engine is crash-safe without a process of its own. The sweeper
 * (`sweepWorkflowRuns`) reconciles anything a lost commit could leave behind.
 */
export const workflowRuns = sqliteTable(
  "workflow_runs",
  {
    /** `wfr-<uuid>`, so a run id can't collide with a session uuid. */
    id: text("id").primaryKey(),
    workflowId: uuid("workflow_id")
      .notNull()
      .references(() => workflows.id, { onDelete: "cascade" }),
    status: workflowRunStatus("status").notNull(),
    /** What started it: `manual` when a member pressed Run, else the trigger kind. */
    trigger: text("trigger").$type<WorkflowTriggerKind>().notNull().default("manual"),
    /** The graph as it was when the run started; the source of truth for it. */
    graph: jsonb("graph").$type<WorkflowGraph>().notNull(),
    /** The member who started it; their copy of each agent conversation. */
    startedBy: uuid("started_by").references(() => users.id, { onDelete: "set null" }),
    error: text("error"),
    createdAt: timestamptz("created_at").notNull().$defaultFn(now),
    finishedAt: timestamptz("finished_at"),
  },
  (t) => {
    const active = sql`${t.status} = 'running'`;
    return [
      index("workflow_runs_workflow_idx").on(t.workflowId, t.createdAt),
      // For the sweeper that reconciles and advances active runs.
      index("workflow_runs_active_idx").on(t.id).where(active),
    ];
  }
);

/**
 * One node's execution inside a workflow run. A row is created for every
 * graph node when the run starts; the trigger node completes immediately.
 * An agent node works in a session of its own, like a chat: it goes on through
 * the wakes of its subagents, and the node ends when nothing is left to come.
 * Finding it by `sessionId` is how that advances the workflow.
 */
export const workflowRunNodes = sqliteTable(
  "workflow_run_nodes",
  {
    workflowRunId: text("workflow_run_id")
      .notNull()
      .references(() => workflowRuns.id, { onDelete: "cascade" }),
    /** The node's id in the run's snapshot graph. */
    nodeId: text("node_id").notNull(),
    name: text("name").notNull(),
    kind: text("kind").$type<WorkflowNodeKind>().notNull(),
    status: workflowNodeRunStatus("status").notNull().default("pending"),
    /** Snapshots, so the run reads well even after the agent is deleted. */
    agentId: uuid("agent_id"),
    agentName: text("agent_name"),
    /** The run that started an agent node's session (`runs.id`). Not a foreign key:
     * a run row can be removed with its session while this history should stay. */
    runId: text("run_id"),
    /** The session an agent node works in; links to `/sessions/:id`. */
    sessionId: uuid("session_id"),
    /** The prompt the agent run got, `{{node.output}}` variables filled in. */
    input: text("input"),
    /** The agent's last reply, once the node completed. */
    output: text("output"),
    error: text("error"),
    startedAt: timestamptz("started_at"),
    finishedAt: timestamptz("finished_at"),
  },
  (t) => [
    primaryKey({ columns: [t.workflowRunId, t.nodeId] }),
    uniqueIndex("workflow_run_nodes_run_idx").on(t.runId),
    // Finds the node a session works for.
    index("workflow_run_nodes_session_idx").on(t.sessionId),
    index("workflow_run_nodes_run_row_idx").on(t.workflowRunId),
  ]
);

/** Append-only log lines of a workflow run, newest last. `id` doubles as the
 * sequence the run screen resumes from (`?afterLog=`). */
export const workflowRunLogs = sqliteTable(
  "workflow_run_logs",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    workflowRunId: text("workflow_run_id")
      .notNull()
      .references(() => workflowRuns.id, { onDelete: "cascade" }),
    nodeId: text("node_id"),
    level: text("level").$type<"info" | "error">().notNull().default("info"),
    message: text("message").notNull(),
    createdAt: timestamptz("created_at").notNull().$defaultFn(now),
  },
  (t) => [index("workflow_run_logs_run_idx").on(t.workflowRunId, t.id)]
);

export type WorkflowRow = typeof workflows.$inferSelect;
export type WorkflowRunRow = typeof workflowRuns.$inferSelect;
export type WorkflowRunNodeRow = typeof workflowRunNodes.$inferSelect;
export type WorkflowRunLogRow = typeof workflowRunLogs.$inferSelect;

/**
 * A workspace's knowledge base articles. Members
 * write them on the Knowledge page; managers can write them through platform
 * tools only after the user confirms the exact call (§2.4). Agents read them
 * through `search_knowledge` and `read_knowledge`. `search` is generated, so
 * it always matches the text.
 */
export const knowledgeArticles = sqliteTable(
  "knowledge_articles",
  {
    id: uuid("id").primaryKey().$defaultFn(randomUUID),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    /** URL and tool id; unique per workspace; never starts with "apex-". */
    slug: text("slug").notNull(),
    title: text("title").notNull(),
    /** One line: what the article answers. Search shows it. */
    summary: text("summary").notNull().default(""),
    /** Markdown. */
    body: text("body").notNull().default(""),
    /** Who may read it: the workspace's agents, or directors only. */
    level: text("level").$type<KnowledgeLevel>().notNull().default("workspace"),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    updatedBy: uuid("updated_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamptz("created_at").notNull().$defaultFn(now),
    updatedAt: timestamptz("updated_at").notNull().$defaultFn(now),
  },
  (t) => [
    uniqueIndex("knowledge_articles_slug_idx").on(t.workspaceId, t.slug),
    index("knowledge_articles_updated_idx").on(t.workspaceId, t.updatedAt),
  ]
);

export type KnowledgeArticleRow = typeof knowledgeArticles.$inferSelect;
export type DirectorAgentRow = typeof directorAgents.$inferSelect;
export type AccountModelSecretRow = typeof accountModelSecrets.$inferSelect;
export type WorkspaceEnvironmentVariableRow = typeof workspaceEnvironmentVariables.$inferSelect;
export type EscalationRow = typeof escalations.$inferSelect;
