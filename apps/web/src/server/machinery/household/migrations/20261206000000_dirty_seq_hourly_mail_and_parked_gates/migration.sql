ALTER TABLE `dirty_signal` ADD `dirty_seq` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `schedule_state` ADD `last_gmail_hour_slot` text;--> statement-breakpoint
ALTER TABLE `schedule_state` ADD `neon_parked_probes_at_ms` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `schedule_state` ADD `neon_funding_waits_at_ms` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
UPDATE `schedule_state` SET `neon_parked_probes_at_ms` = 1, `neon_funding_waits_at_ms` = 1 WHERE `last_mail_check_slot` IS NOT NULL;
