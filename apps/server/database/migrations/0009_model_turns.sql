-- Models of an agent with the same priority take turns: which ones had theirs, the latest last.
ALTER TABLE `agents` ADD `model_turns` text DEFAULT '[]' NOT NULL;
ALTER TABLE `director_agents` ADD `model_turns` text DEFAULT '[]' NOT NULL;
