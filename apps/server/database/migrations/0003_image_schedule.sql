-- Workspaces' images can be made again on a schedule.
ALTER TABLE `workspace_images` ADD `fresh` integer DEFAULT false NOT NULL;
ALTER TABLE `workspace_images` ADD `schedule` text;
ALTER TABLE `workspace_images` ADD `next_rebuild_at` integer;
CREATE INDEX `workspace_images_next_rebuild_idx` ON `workspace_images` (`next_rebuild_at`);
