CREATE TABLE `external_workers` (
	`id` text PRIMARY KEY NOT NULL,
	`token_hash` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `external_workers_token_hash_unique` ON `external_workers` (`token_hash`);