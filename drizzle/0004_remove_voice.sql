DROP TABLE IF EXISTS `voice_segments`;
--> statement-breakpoint
ALTER TABLE `turns` DROP COLUMN `voice_state`;
--> statement-breakpoint
DELETE FROM `settings` WHERE `key` = 'voice';
