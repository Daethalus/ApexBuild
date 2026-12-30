-- The server is updated by what runs it, not by itself: it keeps no token for that.
ALTER TABLE `server_updates` DROP COLUMN `restart_token_ciphertext`;
ALTER TABLE `server_updates` DROP COLUMN `restart_token_hint`;
