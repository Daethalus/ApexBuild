-- Generated from src/server/db/schema.ts, database/search.sql and database/installation.sql by
-- `npm run db:generate -w apps/server`. Don't edit it.

CREATE TABLE `account_model_secrets` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`name` text NOT NULL,
	`label` text NOT NULL,
	`value_ciphertext` text NOT NULL,
	`value_hint` text NOT NULL,
	`base_url` text,
	`api` text,
	`endpoint_catalog` text,
	`last_used_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE INDEX `account_model_secrets_user_idx` ON `account_model_secrets` (`user_id`,`created_at`);

CREATE TABLE `agents` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`user_id` text,
	`name` text NOT NULL,
	`description` text DEFAULT '' NOT NULL,
	`role` text NOT NULL,
	`instructions` text NOT NULL,
	`runtimes` text NOT NULL,
	`is_default` integer DEFAULT false NOT NULL,
	`full_access` integer DEFAULT false NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`model_turns` text DEFAULT '[]' NOT NULL,
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE UNIQUE INDEX `agents_owner_name_idx` ON `agents` (`workspace_id`,`user_id`,lower("name"));

CREATE UNIQUE INDEX `agents_owner_default_idx` ON `agents` (`workspace_id`,`user_id`) WHERE "agents"."is_default";

CREATE TABLE `api_keys` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`name` text NOT NULL,
	`prefix` text NOT NULL,
	`token_hash` text NOT NULL,
	`expires_at` integer,
	`last_used_at` integer,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE UNIQUE INDEX `api_keys_token_idx` ON `api_keys` (`token_hash`);

CREATE INDEX `api_keys_user_idx` ON `api_keys` (`user_id`,`created_at`);

CREATE TABLE `auth_sessions` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`token_hash` text NOT NULL,
	`device` text,
	`expires_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	`last_used_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE UNIQUE INDEX `auth_sessions_token_idx` ON `auth_sessions` (`token_hash`);

CREATE INDEX `auth_sessions_user_idx` ON `auth_sessions` (`user_id`);

CREATE INDEX `auth_sessions_expires_idx` ON `auth_sessions` (`expires_at`);

CREATE TABLE `ci_watches` (
	`session_id` text NOT NULL,
	`repository_id` text NOT NULL,
	`sha` text NOT NULL,
	`state` text DEFAULT 'waiting' NOT NULL,
	`runs` text NOT NULL,
	`error` text,
	`failures` text,
	`prepared` integer DEFAULT false NOT NULL,
	`started_at` integer NOT NULL,
	`check_at` integer,
	PRIMARY KEY(`session_id`, `repository_id`),
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`repository_id`) REFERENCES `repositories`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE INDEX `ci_watches_check_idx` ON `ci_watches` (`check_at`);

CREATE TABLE `connector_sessions` (
	`connector_id` text NOT NULL,
	`session_id` text NOT NULL,
	`mcp_session_id` text NOT NULL,
	`protocol_version` text,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`connector_id`, `session_id`),
	FOREIGN KEY (`connector_id`) REFERENCES `connectors`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE TABLE `connectors` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`name` text NOT NULL,
	`slug` text NOT NULL,
	`url` text NOT NULL,
	`transport` text DEFAULT 'auto' NOT NULL,
	`resolved_transport` text,
	`description` text DEFAULT '' NOT NULL,
	`enabled` integer DEFAULT true NOT NULL,
	`auth` text NOT NULL,
	`secrets_ciphertext` text,
	`header_names` text DEFAULT '[]' NOT NULL,
	`grant_ciphertext` text,
	`expired_at` integer,
	`pending_ciphertext` text,
	`pending_state_hash` text,
	`pending_by` text,
	`pending_expires_at` integer,
	`connected_by` text,
	`connected_at` integer,
	`tools` text,
	`instructions` text,
	`server_info` text,
	`disabled_tools` text DEFAULT '[]' NOT NULL,
	`checked_at` integer,
	`last_error` text,
	`created_by` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`pending_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`connected_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`created_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null
);

CREATE UNIQUE INDEX `connectors_workspace_slug_idx` ON `connectors` (`workspace_id`,`slug`);

CREATE UNIQUE INDEX `connectors_pending_state_idx` ON `connectors` (`pending_state_hash`);

CREATE TABLE `control_plane` (
	`id` integer PRIMARY KEY DEFAULT 1 NOT NULL,
	`swept_at` integer NOT NULL,
	CONSTRAINT "control_plane_single_row" CHECK("control_plane"."id" = 1)
);

CREATE TABLE `director_agents` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`name` text DEFAULT 'Director' NOT NULL,
	`instructions` text NOT NULL,
	`runtimes` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`model_turns` text DEFAULT '[]' NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE UNIQUE INDEX `director_agents_user_idx` ON `director_agents` (`user_id`);

CREATE TABLE `escalation_runs` (
	`run_id` text PRIMARY KEY NOT NULL,
	`escalation_id` text NOT NULL,
	`session_id` text,
	`kind` text,
	`message` text NOT NULL,
	`at` integer NOT NULL,
	FOREIGN KEY (`escalation_id`) REFERENCES `escalations`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE INDEX `escalation_runs_escalation_idx` ON `escalation_runs` (`escalation_id`,`at`);

CREATE TABLE `escalations` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`source` text NOT NULL,
	`source_key` text NOT NULL,
	`group_key` text,
	`severity` text DEFAULT 'warning' NOT NULL,
	`title` text NOT NULL,
	`body` text DEFAULT '' NOT NULL,
	`status` text DEFAULT 'open' NOT NULL,
	`session_id` text,
	`director_session_id` text,
	`resolution` text DEFAULT '' NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE set null
);

CREATE UNIQUE INDEX `escalations_source_idx` ON `escalations` (`source`,`source_key`);

CREATE INDEX `escalations_open_idx` ON `escalations` (`workspace_id`,`status`,`created_at`);

CREATE INDEX `escalations_group_idx` ON `escalations` (`workspace_id`,`group_key`,`updated_at`) WHERE "escalations"."group_key" is not null;

CREATE TABLE `external_workers` (
	`id` text PRIMARY KEY NOT NULL,
	`token_hash` text NOT NULL,
	`organization_id` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organizations`(`id`) ON UPDATE no action ON DELETE no action
);

CREATE UNIQUE INDEX `external_workers_token_hash_unique` ON `external_workers` (`token_hash`);

CREATE TABLE `files` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`session_id` text NOT NULL,
	`message_id` text,
	`run_id` text,
	`name` text NOT NULL,
	`content_type` text NOT NULL,
	`size` integer NOT NULL,
	`storage_key` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE INDEX `files_session_idx` ON `files` (`session_id`);

CREATE INDEX `files_run_idx` ON `files` (`run_id`);

CREATE INDEX `files_unattached_idx` ON `files` (`created_at`) WHERE "files"."message_id" is null;

CREATE TABLE `git_credentials` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text,
	`kind` text DEFAULT 'token' NOT NULL,
	`name` text NOT NULL,
	`host` text NOT NULL,
	`username` text NOT NULL,
	`token_ciphertext` text,
	`token_hint` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`last_used_at` integer,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "git_credentials_kind_check" CHECK(("git_credentials"."kind" = 'token' and "git_credentials"."token_ciphertext" is not null and "git_credentials"."token_hint" is not null)
        or ("git_credentials"."kind" = 'github-app' and "git_credentials"."token_ciphertext" is null and "git_credentials"."token_hint" is null))
);

CREATE UNIQUE INDEX `git_credentials_owner_name_idx` ON `git_credentials` (`user_id`,lower("name"));

CREATE INDEX `git_credentials_owner_host_idx` ON `git_credentials` (`user_id`,`host`);

CREATE TABLE `github_app` (
	`id` integer PRIMARY KEY DEFAULT 1 NOT NULL,
	`app_id` integer NOT NULL,
	`slug` text NOT NULL,
	`name` text NOT NULL,
	`client_id` text NOT NULL,
	`owner_login` text NOT NULL,
	`owner_type` text NOT NULL,
	`public` integer NOT NULL,
	`private_key_ciphertext` text NOT NULL,
	`client_secret_ciphertext` text NOT NULL,
	`webhook_secret_ciphertext` text,
	`created_by` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`created_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "github_app_singleton_check" CHECK("github_app"."id" = 1)
);

CREATE TABLE `github_installations` (
	`credential_id` text PRIMARY KEY NOT NULL,
	`user_id` text,
	`installation_id` integer NOT NULL,
	`account_login` text NOT NULL,
	`account_type` text NOT NULL,
	`repository_selection` text NOT NULL,
	`suspended` integer DEFAULT false NOT NULL,
	`allow_workflow_changes` integer DEFAULT false NOT NULL,
	`connected_by` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`credential_id`) REFERENCES `git_credentials`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`connected_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null
);

CREATE UNIQUE INDEX `github_installations_owner_idx` ON `github_installations` (`user_id`,`installation_id`);

CREATE INDEX `github_installations_installation_idx` ON `github_installations` (`installation_id`);

CREATE TABLE `inbox_items` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`user_id` text NOT NULL,
	`kind` text NOT NULL,
	`title` text NOT NULL,
	`sender` text NOT NULL,
	`preview` text DEFAULT '' NOT NULL,
	`body` text DEFAULT '' NOT NULL,
	`unread` integer DEFAULT true NOT NULL,
	`archived` integer DEFAULT false NOT NULL,
	`archived_at` integer,
	`session_id` text,
	`actions` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE set null
);

CREATE INDEX `inbox_items_user_idx` ON `inbox_items` (`workspace_id`,`user_id`,`updated_at`);

CREATE INDEX `inbox_items_archived_idx` ON `inbox_items` (`workspace_id`,`user_id`,`archived_at`) WHERE "inbox_items"."archived_at" is not null;

CREATE INDEX `inbox_items_user_archived_idx` ON `inbox_items` (`user_id`,`archived_at`) WHERE "inbox_items"."archived_at" is not null;

CREATE TABLE `installation` (
	`id` integer PRIMARY KEY DEFAULT 1 NOT NULL,
	`install_id` text NOT NULL,
	CONSTRAINT "installation_single_row" CHECK("installation"."id" = 1)
);

CREATE TABLE `knowledge_articles` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`slug` text NOT NULL,
	`title` text NOT NULL,
	`summary` text DEFAULT '' NOT NULL,
	`body` text DEFAULT '' NOT NULL,
	`level` text DEFAULT 'workspace' NOT NULL,
	`created_by` text,
	`updated_by` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`created_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`updated_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null
);

CREATE UNIQUE INDEX `knowledge_articles_slug_idx` ON `knowledge_articles` (`workspace_id`,`slug`);

CREATE INDEX `knowledge_articles_updated_idx` ON `knowledge_articles` (`workspace_id`,`updated_at`);

CREATE TABLE `mcp_oauth_clients` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`redirect_uris` text NOT NULL,
	`last_authorized_at` integer,
	`created_at` integer NOT NULL
);

CREATE TABLE `mcp_oauth_grants` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`client_id` text NOT NULL,
	`resource` text NOT NULL,
	`redirect_uri` text NOT NULL,
	`code_challenge` text NOT NULL,
	`last_used_at` integer,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`client_id`) REFERENCES `mcp_oauth_clients`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE INDEX `mcp_oauth_grants_user_idx` ON `mcp_oauth_grants` (`user_id`,`client_id`);

CREATE INDEX `mcp_oauth_grants_client_idx` ON `mcp_oauth_grants` (`client_id`);

CREATE TABLE `mcp_oauth_tokens` (
	`id` text PRIMARY KEY NOT NULL,
	`grant_id` text NOT NULL,
	`kind` text NOT NULL,
	`token_hash` text NOT NULL,
	`expires_at` integer NOT NULL,
	`used_at` integer,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`grant_id`) REFERENCES `mcp_oauth_grants`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE UNIQUE INDEX `mcp_oauth_tokens_hash_idx` ON `mcp_oauth_tokens` (`token_hash`);

CREATE INDEX `mcp_oauth_tokens_grant_idx` ON `mcp_oauth_tokens` (`grant_id`,`kind`);

CREATE TABLE `messages` (
	`session_id` text NOT NULL,
	`id` text NOT NULL,
	`position` integer NOT NULL,
	`role` text NOT NULL,
	`sent_at` integer NOT NULL,
	`run_id` text,
	`versions` text NOT NULL,
	`blocks` text,
	`reasoning` text,
	`tools` text,
	`sources` text,
	`streaming` integer DEFAULT false NOT NULL,
	`kind` text,
	`report` text,
	`ci` text,
	`attachments` text,
	PRIMARY KEY(`session_id`, `id`),
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE INDEX `messages_session_position_idx` ON `messages` (`session_id`,`position`);

CREATE TABLE `model_discoveries` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text,
	`user_id` text,
	`status` text NOT NULL,
	`trigger` text NOT NULL,
	`error` text,
	`token_hash` text,
	`attached` integer DEFAULT false NOT NULL,
	`worker_id` text,
	`dispatch_attempts` integer DEFAULT 0 NOT NULL,
	`claimed_at` integer,
	`lease_expires_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	`finished_at` integer,
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE INDEX `model_discoveries_workspace_idx` ON `model_discoveries` (`workspace_id`,`created_at`);

CREATE INDEX `model_discoveries_user_idx` ON `model_discoveries` (`user_id`,`created_at`);

CREATE INDEX `model_discoveries_active_lease_idx` ON `model_discoveries` (`lease_expires_at`) WHERE "model_discoveries"."status" in ('queued', 'running');

CREATE INDEX `model_discoveries_queue_idx` ON `model_discoveries` (`created_at`) WHERE "model_discoveries"."status" = 'queued' and "model_discoveries"."worker_id" is null;

CREATE TABLE `oauth_accounts` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`provider` text NOT NULL,
	`provider_account_id` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE UNIQUE INDEX `oauth_accounts_provider_idx` ON `oauth_accounts` (`provider`,`provider_account_id`);

CREATE INDEX `oauth_accounts_user_idx` ON `oauth_accounts` (`user_id`);

CREATE TABLE `organization_members` (
	`organization_id` text NOT NULL,
	`user_id` text NOT NULL,
	`role` text DEFAULT 'member' NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`organization_id`, `user_id`),
	FOREIGN KEY (`organization_id`) REFERENCES `organizations`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE INDEX `organization_members_user_idx` ON `organization_members` (`user_id`);

CREATE TABLE `organizations` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`personal_user_id` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`personal_user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null
);

CREATE UNIQUE INDEX `organizations_personal_user_idx` ON `organizations` (`personal_user_id`);

CREATE TABLE `queued_messages` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`session_id` text NOT NULL,
	`message_id` text NOT NULL,
	`agent_id` text,
	`text` text NOT NULL,
	`created_at` integer NOT NULL,
	`steer_run_id` text,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE UNIQUE INDEX `queued_messages_session_message_idx` ON `queued_messages` (`session_id`,`message_id`);

CREATE INDEX `queued_messages_session_idx` ON `queued_messages` (`session_id`,`id`);

CREATE TABLE `registration_invites` (
	`id` text PRIMARY KEY NOT NULL,
	`token_hash` text NOT NULL,
	`created_by` text,
	`expires_at` integer NOT NULL,
	`revoked_at` integer,
	`used_at` integer,
	`used_by` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`created_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`used_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null
);

CREATE UNIQUE INDEX `registration_invites_token_idx` ON `registration_invites` (`token_hash`);

CREATE INDEX `registration_invites_created_idx` ON `registration_invites` (`created_at`);

CREATE TABLE `repositories` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`name` text NOT NULL,
	`url` text NOT NULL,
	`description` text DEFAULT '' NOT NULL,
	`default_branch` text NOT NULL,
	`public` integer DEFAULT false NOT NULL,
	`read_only` integer DEFAULT false NOT NULL,
	`delete_branch_after_merge` integer DEFAULT false NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE UNIQUE INDEX `repositories_name_idx` ON `repositories` (`workspace_id`,`name`);

CREATE UNIQUE INDEX `repositories_url_idx` ON `repositories` (`workspace_id`,`url`);

CREATE TABLE `repository_access` (
	`repository_id` text NOT NULL,
	`user_id` text NOT NULL,
	`credential_id` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`repository_id`, `user_id`),
	FOREIGN KEY (`repository_id`) REFERENCES `repositories`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`credential_id`) REFERENCES `git_credentials`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE INDEX `repository_access_user_idx` ON `repository_access` (`user_id`);

CREATE INDEX `repository_access_credential_idx` ON `repository_access` (`credential_id`);

CREATE TABLE `run_issues` (
	`id` text PRIMARY KEY NOT NULL,
	`run_id` text NOT NULL,
	`session_id` text,
	`workspace_id` text,
	`attempt` integer,
	`worker_id` text,
	`source` text NOT NULL,
	`kind` text NOT NULL,
	`message` text NOT NULL,
	`details` text DEFAULT '{}' NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE INDEX `run_issues_run_idx` ON `run_issues` (`run_id`,`created_at`);

CREATE INDEX `run_issues_session_idx` ON `run_issues` (`session_id`,`created_at`);

CREATE INDEX `run_issues_created_idx` ON `run_issues` (`created_at`);

CREATE TABLE `run_tool_calls` (
	`run_id` text NOT NULL,
	`call_id` text NOT NULL,
	`tool` text NOT NULL,
	`input` text NOT NULL,
	`result` text NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`run_id`, `call_id`),
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE TABLE `run_transcripts` (
	`run_id` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`workspace_id` text,
	`runtime` text NOT NULL,
	`model_secret_id` text,
	`storage_key` text NOT NULL,
	`size` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE INDEX `run_transcripts_session_idx` ON `run_transcripts` (`session_id`);

CREATE TABLE `runs` (
	`id` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`status` text NOT NULL,
	`error` text,
	`token_hash` text,
	`model_secret_id` text,
	`attached` integer DEFAULT false NOT NULL,
	`worker_id` text,
	`dispatch_attempts` integer DEFAULT 0 NOT NULL,
	`claimed_at` integer,
	`sandbox_id` text,
	`isolation` text,
	`engine` text,
	`worker_seq` integer DEFAULT 0 NOT NULL,
	`cancel_requested` integer DEFAULT false NOT NULL,
	`lease_expires_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	`started_at` integer,
	`finished_at` integer,
	`trigger` text DEFAULT 'user' NOT NULL,
	`agent_name` text,
	`model` text,
	`runtime` text,
	`stats` text,
	`parent_run_id` text,
	`last_contact_at` integer,
	`sandbox_seen_at` integer,
	`runner_health` text,
	`workspace_state` text,
	`assignment` text NOT NULL,
	`environment_variables_ciphertext` text,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE INDEX `runs_session_idx` ON `runs` (`session_id`,`created_at`,`finished_at`,`worker_id`,`isolation`,`engine`,("workspace_state" ->> 'clean'));

CREATE UNIQUE INDEX `runs_one_active_per_session_idx` ON `runs` (`session_id`) WHERE "runs"."status" in ('queued', 'running');

CREATE INDEX `runs_active_lease_idx` ON `runs` (`lease_expires_at`) WHERE "runs"."status" in ('queued', 'running');

CREATE INDEX `runs_dispatch_queue_idx` ON `runs` (`created_at`) WHERE "runs"."status" = 'queued' and "runs"."worker_id" is null;

CREATE TABLE `runtime_models` (
	`run_id` text NOT NULL,
	`runtime_id` text NOT NULL,
	`models` text NOT NULL,
	`reported_at` integer NOT NULL,
	PRIMARY KEY(`run_id`, `runtime_id`)
);

CREATE INDEX `runtime_models_reported_at_idx` ON `runtime_models` (`reported_at`);

CREATE TABLE `server_settings` (
	`id` integer PRIMARY KEY DEFAULT 1 NOT NULL,
	`registration_open` integer DEFAULT false NOT NULL,
	`remote_access` text,
	`updated_at` integer NOT NULL,
	CONSTRAINT "server_settings_single_row" CHECK("server_settings"."id" = 1)
);

CREATE TABLE `server_updates` (
	`id` integer PRIMARY KEY DEFAULT 1 NOT NULL,
	`settings` text,
	`state` text,
	CONSTRAINT "server_updates_single_row" CHECK("server_updates"."id" = 1)
);

CREATE TABLE `session_events` (
	`session_id` text NOT NULL,
	`seq` integer NOT NULL,
	`at` integer NOT NULL,
	`run_id` text,
	`event` text NOT NULL,
	PRIMARY KEY(`session_id`, `seq`),
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE TABLE `session_repositories` (
	`session_id` text NOT NULL,
	`repository_id` text NOT NULL,
	`branch` text NOT NULL,
	`base_branch` text NOT NULL,
	`pushed_sha` text,
	`pull_request_number` integer,
	`pull_request_url` text,
	`pull_request_title` text,
	`pull_request_state` text,
	`pull_request_mergeable` integer,
	`conflict_subagent_id` text,
	`auto_merge_state` text,
	`auto_merge_into` text,
	`auto_merge_sha` text,
	`auto_merge_error` text,
	`auto_merge_attempts` integer DEFAULT 0 NOT NULL,
	`auto_merge_at` integer,
	`merge_claim_session_id` text,
	`merge_claim_agent` text,
	`merge_claim_at` integer,
	`merge_note` text,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`session_id`, `repository_id`),
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`repository_id`) REFERENCES `repositories`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE TABLE `sessions` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text,
	`user_id` text,
	`title` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`last_activity_at` integer NOT NULL,
	`agent` text,
	`active_run` text,
	`last_run` text,
	`agent_id` text,
	`last_seq` integer DEFAULT 0 NOT NULL,
	`kind` text DEFAULT 'chat' NOT NULL,
	`parent_session_id` text,
	`auto_wakes` integer DEFAULT 0 NOT NULL,
	`archived_at` integer,
	`pinned_at` integer,
	`autonomy` text DEFAULT 'ask_first' NOT NULL,
	`task_id` text,
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`parent_session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`task_id`) REFERENCES `tasks`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE INDEX `sessions_parent_idx` ON `sessions` (`parent_session_id`);

CREATE UNIQUE INDEX `sessions_task_idx` ON `sessions` (`task_id`);

CREATE INDEX `sessions_updated_at_idx` ON `sessions` (`workspace_id`,`updated_at`) WHERE "sessions"."kind" = 'chat';

CREATE INDEX `sessions_user_idx` ON `sessions` (`user_id`,`updated_at`) WHERE "sessions"."kind" in ('chat', 'director');

CREATE TABLE `subagents` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`parent_session_id` text NOT NULL,
	`session_id` text NOT NULL,
	`batch_id` text NOT NULL,
	`spawned_by_run_id` text,
	`agent_id` text NOT NULL,
	`agent_name` text NOT NULL,
	`title` text NOT NULL,
	`prompt` text NOT NULL,
	`task_id` text,
	`worker` text,
	`run_id` text NOT NULL,
	`attempts` integer DEFAULT 1 NOT NULL,
	`status` text DEFAULT 'queued' NOT NULL,
	`step` text DEFAULT 'Queued' NOT NULL,
	`model` text,
	`runtime` text,
	`result` text,
	`error` text,
	`delivery` text DEFAULT 'pending' NOT NULL,
	`delivered_in_run_id` text,
	`created_at` integer NOT NULL,
	`started_at` integer,
	`finished_at` integer,
	`mirrored_at` integer,
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`parent_session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`task_id`) REFERENCES `tasks`(`id`) ON UPDATE no action ON DELETE set null
);

CREATE UNIQUE INDEX `subagents_session_id_unique` ON `subagents` (`session_id`);

CREATE INDEX `subagents_parent_idx` ON `subagents` (`parent_session_id`,`created_at`);

CREATE INDEX `subagents_batch_idx` ON `subagents` (`batch_id`);

CREATE INDEX `subagents_run_idx` ON `subagents` (`run_id`);

CREATE INDEX `subagents_pending_idx` ON `subagents` (`parent_session_id`) WHERE "subagents"."delivery" = 'pending';

CREATE INDEX `subagents_task_idx` ON `subagents` (`task_id`);

CREATE TABLE `task_activity` (
	`id` text PRIMARY KEY NOT NULL,
	`task_id` text NOT NULL,
	`kind` text NOT NULL,
	`data` text DEFAULT '{}' NOT NULL,
	`actor` text DEFAULT '{"kind":"user"}' NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`task_id`) REFERENCES `tasks`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE INDEX `task_activity_task_idx` ON `task_activity` (`task_id`,`created_at`);

CREATE TABLE `task_labels` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`name` text NOT NULL,
	`color` text DEFAULT 'gray' NOT NULL,
	`description` text DEFAULT '' NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE UNIQUE INDEX `task_labels_name_idx` ON `task_labels` (`workspace_id`,lower("name"));

CREATE TABLE `tasks` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`number` integer NOT NULL,
	`title` text NOT NULL,
	`description` text DEFAULT '' NOT NULL,
	`status` text DEFAULT 'backlog' NOT NULL,
	`priority` text DEFAULT 'none' NOT NULL,
	`assignee_user_id` text,
	`label_ids` text DEFAULT '[]' NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`completed_at` integer,
	`archived_at` integer,
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`assignee_user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null
);

CREATE INDEX `tasks_status_created_at_idx` ON `tasks` (`workspace_id`,`status`,`created_at`);

CREATE UNIQUE INDEX `tasks_number_idx` ON `tasks` (`workspace_id`,`number`);

CREATE INDEX `tasks_assignee_user_idx` ON `tasks` (`assignee_user_id`);

CREATE INDEX `tasks_archived_idx` ON `tasks` (`workspace_id`,`archived_at`) WHERE "tasks"."archived_at" is not null;

CREATE TABLE `tool_confirmations` (
	`id` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`user_id` text NOT NULL,
	`run_id` text NOT NULL,
	`tool` text NOT NULL,
	`code` text NOT NULL,
	`fingerprint` text NOT NULL,
	`action` text NOT NULL,
	`reason` text NOT NULL,
	`after_position` integer NOT NULL,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`used_at` integer,
	`used_by_run_id` text,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE UNIQUE INDEX `tool_confirmations_session_code_idx` ON `tool_confirmations` (`session_id`,`code`);

CREATE TABLE `users` (
	`id` text PRIMARY KEY NOT NULL,
	`email` text NOT NULL,
	`name` text DEFAULT '' NOT NULL,
	`password_hash` text,
	`avatar_url` text,
	`server_admin` integer DEFAULT false NOT NULL,
	`git_author_name` text DEFAULT '' NOT NULL,
	`git_author_email` text DEFAULT '' NOT NULL,
	`model_secret_strategy` text DEFAULT 'round-robin' NOT NULL,
	`setup_done_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);

CREATE UNIQUE INDEX `users_email_idx` ON `users` (`email`);

CREATE TABLE `worker_image_logs` (
	`image_id` text NOT NULL,
	`worker_id` text NOT NULL,
	`seq` integer NOT NULL,
	`text` text NOT NULL,
	PRIMARY KEY(`image_id`, `worker_id`),
	FOREIGN KEY (`image_id`,`worker_id`) REFERENCES `worker_images`(`image_id`,`worker_id`) ON UPDATE no action ON DELETE cascade
);

CREATE TABLE `worker_images` (
	`image_id` text NOT NULL,
	`worker_id` text NOT NULL,
	`workspace_id` text NOT NULL,
	`source` text NOT NULL,
	`chosen_at` integer NOT NULL,
	`state` text NOT NULL,
	`error` text,
	`commit` text,
	`size_bytes` integer,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`image_id`, `worker_id`),
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE INDEX `worker_images_worker_idx` ON `worker_images` (`worker_id`,`workspace_id`);

CREATE INDEX `worker_images_workspace_idx` ON `worker_images` (`workspace_id`);

CREATE TABLE `worker_instances` (
	`worker_id` text NOT NULL,
	`instance_id` text NOT NULL,
	`first_seen_at` integer NOT NULL,
	PRIMARY KEY(`worker_id`, `instance_id`)
);

CREATE TABLE `worker_settings` (
	`worker_id` text PRIMARY KEY NOT NULL,
	`revision` integer NOT NULL,
	`runtime_revision` integer NOT NULL,
	`value` text NOT NULL,
	`updated_at` integer NOT NULL
);

CREATE TABLE `workers` (
	`id` text PRIMARY KEY NOT NULL,
	`instance_id` text NOT NULL,
	`provider` text NOT NULL,
	`isolation` text DEFAULT 'none' NOT NULL,
	`slots` integer NOT NULL,
	`active` integer DEFAULT 0 NOT NULL,
	`started_at` integer NOT NULL,
	`last_seen_at` integer NOT NULL,
	`capabilities` text,
	`status` text,
	`load` text,
	`session_data` text,
	`version` text,
	`update` text
);

CREATE TABLE `workflow_run_logs` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`workflow_run_id` text NOT NULL,
	`node_id` text,
	`level` text DEFAULT 'info' NOT NULL,
	`message` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`workflow_run_id`) REFERENCES `workflow_runs`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE INDEX `workflow_run_logs_run_idx` ON `workflow_run_logs` (`workflow_run_id`,`id`);

CREATE TABLE `workflow_run_nodes` (
	`workflow_run_id` text NOT NULL,
	`node_id` text NOT NULL,
	`name` text NOT NULL,
	`kind` text NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`agent_id` text,
	`agent_name` text,
	`run_id` text,
	`session_id` text,
	`input` text,
	`output` text,
	`error` text,
	`started_at` integer,
	`finished_at` integer,
	PRIMARY KEY(`workflow_run_id`, `node_id`),
	FOREIGN KEY (`workflow_run_id`) REFERENCES `workflow_runs`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE UNIQUE INDEX `workflow_run_nodes_run_idx` ON `workflow_run_nodes` (`run_id`);

CREATE INDEX `workflow_run_nodes_session_idx` ON `workflow_run_nodes` (`session_id`);

CREATE INDEX `workflow_run_nodes_run_row_idx` ON `workflow_run_nodes` (`workflow_run_id`);

CREATE TABLE `workflow_runs` (
	`id` text PRIMARY KEY NOT NULL,
	`workflow_id` text NOT NULL,
	`status` text NOT NULL,
	`trigger` text DEFAULT 'manual' NOT NULL,
	`graph` text NOT NULL,
	`started_by` text,
	`error` text,
	`created_at` integer NOT NULL,
	`finished_at` integer,
	FOREIGN KEY (`workflow_id`) REFERENCES `workflows`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`started_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null
);

CREATE INDEX `workflow_runs_workflow_idx` ON `workflow_runs` (`workflow_id`,`created_at`);

CREATE INDEX `workflow_runs_active_idx` ON `workflow_runs` (`id`) WHERE "workflow_runs"."status" = 'running';

CREATE TABLE `workflows` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`name` text NOT NULL,
	`description` text DEFAULT '' NOT NULL,
	`graph` text NOT NULL,
	`executor_id` text,
	`handover_to_id` text,
	`handover_requested_at` integer,
	`active` integer DEFAULT true NOT NULL,
	`trigger_kind` text DEFAULT 'manual' NOT NULL,
	`next_run_at` integer,
	`webhook_secret_hash` text,
	`webhook_secret_hint` text,
	`webhook_secret_created_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`executor_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`handover_to_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null
);

CREATE INDEX `workflows_workspace_idx` ON `workflows` (`workspace_id`);

CREATE INDEX `workflows_next_run_idx` ON `workflows` (`next_run_at`) WHERE "workflows"."next_run_at" is not null;

CREATE TABLE `workspace_environment_variables` (
	`workspace_id` text NOT NULL,
	`name` text NOT NULL,
	`value_ciphertext` text NOT NULL,
	`created_by` text,
	`updated_by` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`workspace_id`, `name`),
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`created_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`updated_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null
);

CREATE TABLE `workspace_images` (
	`workspace_id` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`image` text,
	`repository_id` text,
	`dockerfile` text,
	`context` text,
	`branch` text,
	`image_id` text,
	`saved_by` text,
	`updated_at` integer NOT NULL,
	`fresh` integer DEFAULT false NOT NULL,
	`schedule` text,
	`next_rebuild_at` integer,
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`repository_id`) REFERENCES `repositories`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`saved_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null
);

CREATE UNIQUE INDEX `workspace_images_image_id_unique` ON `workspace_images` (`image_id`);

CREATE INDEX `workspace_images_next_rebuild_idx` ON `workspace_images` (`next_rebuild_at`);

CREATE INDEX `workspace_images_repository_idx` ON `workspace_images` (`repository_id`);

CREATE INDEX `workspace_images_saved_by_idx` ON `workspace_images` (`saved_by`);

CREATE TABLE `workspace_members` (
	`workspace_id` text NOT NULL,
	`user_id` text NOT NULL,
	`role` text DEFAULT 'member' NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`workspace_id`, `user_id`),
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE INDEX `workspace_members_user_idx` ON `workspace_members` (`user_id`);

CREATE TABLE `workspaces` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`name` text NOT NULL,
	`slug` text NOT NULL,
	`description` text DEFAULT '' NOT NULL,
	`next_task_number` integer DEFAULT 1 NOT NULL,
	`auto_merge` integer DEFAULT false NOT NULL,
	`wait_for_ci` integer DEFAULT false NOT NULL,
	`workers` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organizations`(`id`) ON UPDATE no action ON DELETE no action
);

CREATE UNIQUE INDEX `workspaces_slug_unique` ON `workspaces` (`slug`);

CREATE INDEX `workspaces_organization_idx` ON `workspaces` (`organization_id`);

-- Full-text index of knowledge_articles, kept in step by triggers. Written by
-- hand: Drizzle knows neither virtual tables nor triggers.
CREATE VIRTUAL TABLE `knowledge_search` USING fts5(
	`article_id` UNINDEXED,
	`title`,
	`summary`,
	`body`,
	tokenize = 'unicode61 remove_diacritics 0'
);
CREATE TRIGGER `knowledge_search_insert` AFTER INSERT ON `knowledge_articles` BEGIN
	INSERT INTO `knowledge_search` (`article_id`, `title`, `summary`, `body`)
	VALUES (new.`id`, new.`title`, new.`summary`, new.`body`);
END;
CREATE TRIGGER `knowledge_search_update` AFTER UPDATE OF `title`, `summary`, `body` ON `knowledge_articles` BEGIN
	UPDATE `knowledge_search` SET `title` = new.`title`, `summary` = new.`summary`, `body` = new.`body`
	WHERE `article_id` = new.`id`;
END;
CREATE TRIGGER `knowledge_search_delete` AFTER DELETE ON `knowledge_articles` BEGIN
	DELETE FROM `knowledge_search` WHERE `article_id` = old.`id`;
END;

-- This installation's id (docs/runtimes.md §3), made with the database: what
-- workers create carries it.
INSERT INTO `installation` (`id`, `install_id`) VALUES (1, lower(hex(randomblob(16))));
