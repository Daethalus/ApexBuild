-- Full-text index of knowledge_articles, kept in step by triggers. Written by
-- hand: Drizzle knows neither virtual tables nor triggers.
CREATE VIRTUAL TABLE `knowledge_search` USING fts5(
	`article_id` UNINDEXED,
	`title`,
	`summary`,
	`body`,
	tokenize = 'unicode61 remove_diacritics 0'
);
--> statement-breakpoint
CREATE TRIGGER `knowledge_search_insert` AFTER INSERT ON `knowledge_articles` BEGIN
	INSERT INTO `knowledge_search` (`article_id`, `title`, `summary`, `body`)
	VALUES (new.`id`, new.`title`, new.`summary`, new.`body`);
END;
--> statement-breakpoint
CREATE TRIGGER `knowledge_search_update` AFTER UPDATE OF `title`, `summary`, `body` ON `knowledge_articles` BEGIN
	UPDATE `knowledge_search` SET `title` = new.`title`, `summary` = new.`summary`, `body` = new.`body`
	WHERE `article_id` = new.`id`;
END;
--> statement-breakpoint
CREATE TRIGGER `knowledge_search_delete` AFTER DELETE ON `knowledge_articles` BEGIN
	DELETE FROM `knowledge_search` WHERE `article_id` = old.`id`;
END;
