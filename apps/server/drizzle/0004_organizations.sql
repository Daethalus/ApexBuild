-- Written by drizzle-kit up to `external_workers`; the rest is by hand, so that
-- a database with accounts and workspaces keeps them (docs/architecture.md §5.5).
CREATE TABLE `organization_members` (
	`organization_id` text NOT NULL,
	`user_id` text NOT NULL,
	`role` text DEFAULT 'member' NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`organization_id`, `user_id`),
	FOREIGN KEY (`organization_id`) REFERENCES `organizations`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `organization_members_user_idx` ON `organization_members` (`user_id`);--> statement-breakpoint
CREATE TABLE `organizations` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`personal_user_id` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`personal_user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `organizations_personal_user_idx` ON `organizations` (`personal_user_id`);--> statement-breakpoint
ALTER TABLE `external_workers` ADD `organization_id` text REFERENCES organizations(id);--> statement-breakpoint
-- Workspaces move from people to organizations. Nobody gains or loses a
-- workspace here: each organization gets exactly the workspaces whose members,
-- and their roles, are the same (docs/architecture.md §5.7).
--
-- Every account gets the organization a new account gets, named after them,
-- with them as its admin.
INSERT INTO `organizations` (`id`, `name`, `personal_user_id`, `created_at`, `updated_at`)
SELECT lower(printf('%s-%s-4%s-%s%s-%s', hex(randomblob(4)), hex(randomblob(2)), substr(hex(randomblob(2)), 2), substr('89ab', 1 + (random() & 3), 1), substr(hex(randomblob(2)), 2), hex(randomblob(6)))),
	substr(coalesce(nullif(trim(`name`, ' ' || char(9, 10, 13)), ''), substr(`email`, 1, instr(`email` || '@', '@') - 1)), 1, 80),
	`id`, `created_at`, `created_at`
FROM `users`;
--> statement-breakpoint
INSERT INTO `organization_members` (`organization_id`, `user_id`, `role`, `created_at`)
SELECT `id`, `personal_user_id`, 'admin', `created_at` FROM `organizations`;
--> statement-breakpoint
-- An organization needs an admin. The app keeps one in every workspace; should
-- one have none, its longest-standing member becomes it.
UPDATE `workspace_members` SET `role` = 'admin'
WHERE NOT EXISTS (
	SELECT 1 FROM `workspace_members` a
	WHERE a.`workspace_id` = `workspace_members`.`workspace_id` AND a.`role` = 'admin'
) AND `user_id` = (
	SELECT f.`user_id` FROM `workspace_members` f
	WHERE f.`workspace_id` = `workspace_members`.`workspace_id`
	ORDER BY f.`created_at`, f.`user_id` LIMIT 1
);
--> statement-breakpoint
-- Which workspaces go together: those with the same people in the same roles.
-- `first` is the oldest of them. One nobody can open stays alone.
CREATE TABLE `__workspace_groups` (
	`workspace_id` text PRIMARY KEY NOT NULL,
	`first` text NOT NULL,
	`organization_id` text
);
--> statement-breakpoint
INSERT INTO `__workspace_groups` (`workspace_id`, `first`)
SELECT p.`id`, first_value(p.`id`) OVER (PARTITION BY p.`people` ORDER BY p.`created_at`, p.`id`)
FROM (
	SELECT w.`id`, w.`created_at`, coalesce(
		(SELECT group_concat(m.`user_id` || ':' || m.`role`, ',' ORDER BY m.`user_id`)
		 FROM `workspace_members` m WHERE m.`workspace_id` = w.`id`),
		w.`id`
	) AS `people`
	FROM `workspaces` w
) p;
--> statement-breakpoint
-- A workspace only one person can open goes to that person's organization.
UPDATE `__workspace_groups` SET `organization_id` = (
	SELECT o.`id` FROM `organizations` o
	JOIN `workspace_members` m ON m.`user_id` = o.`personal_user_id`
	WHERE m.`workspace_id` = `__workspace_groups`.`workspace_id`
)
WHERE (SELECT count(*) FROM `workspace_members` m WHERE m.`workspace_id` = `__workspace_groups`.`workspace_id`) = 1;
--> statement-breakpoint
-- The others get a new one, named after the oldest of its workspaces.
UPDATE `__workspace_groups` SET `organization_id` = lower(printf('%s-%s-4%s-%s%s-%s', hex(randomblob(4)), hex(randomblob(2)), substr(hex(randomblob(2)), 2), substr('89ab', 1 + (random() & 3), 1), substr(hex(randomblob(2)), 2), hex(randomblob(6))))
WHERE `organization_id` IS NULL AND `workspace_id` = `first`;
--> statement-breakpoint
INSERT INTO `organizations` (`id`, `name`, `created_at`, `updated_at`)
SELECT g.`organization_id`, substr(w.`name`, 1, 80), w.`created_at`, w.`created_at`
FROM `__workspace_groups` g JOIN `workspaces` w ON w.`id` = g.`workspace_id`
WHERE g.`organization_id` NOT IN (SELECT `id` FROM `organizations`);
--> statement-breakpoint
UPDATE `__workspace_groups` SET `organization_id` = (
	SELECT f.`organization_id` FROM `__workspace_groups` f WHERE f.`workspace_id` = `__workspace_groups`.`first`
)
WHERE `organization_id` IS NULL;
--> statement-breakpoint
-- They have been members since they joined the first of its workspaces.
INSERT INTO `organization_members` (`organization_id`, `user_id`, `role`, `created_at`)
SELECT g.`organization_id`, m.`user_id`, m.`role`, min(m.`created_at`)
FROM `__workspace_groups` g
JOIN `workspace_members` m ON m.`workspace_id` = g.`workspace_id`
JOIN `organizations` o ON o.`id` = g.`organization_id` AND o.`personal_user_id` IS NULL
GROUP BY g.`organization_id`, m.`user_id`, m.`role`;
--> statement-breakpoint
-- SQLite can't add a required column to a table with rows: rebuild it.
CREATE TABLE `__new_workspaces` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`slug` text NOT NULL,
	`description` text DEFAULT '' NOT NULL,
	`next_task_number` integer DEFAULT 1 NOT NULL,
	`auto_merge` integer DEFAULT false NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`organization_id` text NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organizations`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
INSERT INTO `__new_workspaces` (`id`, `name`, `slug`, `description`, `next_task_number`, `auto_merge`, `created_at`, `updated_at`, `organization_id`)
SELECT w.`id`, w.`name`, w.`slug`, w.`description`, w.`next_task_number`, w.`auto_merge`, w.`created_at`, w.`updated_at`, g.`organization_id`
FROM `workspaces` w LEFT JOIN `__workspace_groups` g ON g.`workspace_id` = w.`id`;
--> statement-breakpoint
DROP TABLE `workspaces`;--> statement-breakpoint
ALTER TABLE `__new_workspaces` RENAME TO `workspaces`;--> statement-breakpoint
DROP TABLE `__workspace_groups`;--> statement-breakpoint
CREATE UNIQUE INDEX `workspaces_slug_unique` ON `workspaces` (`slug`);--> statement-breakpoint
CREATE INDEX `workspaces_organization_idx` ON `workspaces` (`organization_id`);
