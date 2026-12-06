ALTER TABLE `users` ADD COLUMN `telegram_id` text;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `users_telegram_id_unique` ON `users` (`telegram_id`);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `processed_updates` (
	`update_id` integer PRIMARY KEY NOT NULL,
	`created_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL
);
