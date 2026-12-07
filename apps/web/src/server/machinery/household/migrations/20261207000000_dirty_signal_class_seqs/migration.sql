ALTER TABLE `dirty_signal` ADD `immediate_dirty_seq` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `dirty_signal` ADD `routine_dirty_seq` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
UPDATE `dirty_signal` SET `immediate_dirty_seq` = `dirty_seq`, `routine_dirty_seq` = `dirty_seq` WHERE `dirty_seq` > 0;
