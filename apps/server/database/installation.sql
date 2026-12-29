-- This installation's id (docs/runtimes.md §3), made with the database: what
-- workers create carries it.
INSERT INTO `installation` (`id`, `install_id`) VALUES (1, lower(hex(randomblob(16))));
