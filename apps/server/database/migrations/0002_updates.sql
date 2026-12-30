-- Updates of the server and its workers from the app (docs/architecture.md §5.10).
CREATE TABLE `server_updates` (
	`id` integer PRIMARY KEY DEFAULT 1 NOT NULL,
	`settings` text,
	`restart_token_ciphertext` text,
	`restart_token_hint` text,
	`state` text,
	CONSTRAINT "server_updates_single_row" CHECK("server_updates"."id" = 1)
);

ALTER TABLE `workers` ADD COLUMN `version` text;
ALTER TABLE `workers` ADD COLUMN `update` text;
