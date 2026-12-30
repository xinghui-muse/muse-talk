CREATE TABLE `chat_episodes` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`from_turn_id` integer NOT NULL,
	`to_turn_id` integer NOT NULL,
	`started_at` integer NOT NULL,
	`ended_at` integer NOT NULL,
	`title` text NOT NULL,
	`summary` text NOT NULL,
	`keywords` text NOT NULL DEFAULT '[]',
	`open_threads` text NOT NULL DEFAULT '[]',
	`status` text NOT NULL DEFAULT 'ready',
	`source_hash` text NOT NULL,
	`level` integer NOT NULL DEFAULT 0,
	`parent_id` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `chat_episodes_range_idx` ON `chat_episodes` (`from_turn_id`, `to_turn_id`);
--> statement-breakpoint
CREATE INDEX `chat_episodes_status_level_idx` ON `chat_episodes` (`status`, `level`);
