-- A workspace can choose which workers take its work.
ALTER TABLE `workspaces` ADD `workers` text;
