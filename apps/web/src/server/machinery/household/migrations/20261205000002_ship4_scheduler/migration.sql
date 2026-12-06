ALTER TABLE `scheduled_passes` ADD COLUMN `state` text DEFAULT 'idle' NOT NULL;
--> statement-breakpoint
ALTER TABLE `scheduled_passes` ADD COLUMN `routine` integer DEFAULT 1 NOT NULL;
--> statement-breakpoint
ALTER TABLE `scheduled_passes` ADD COLUMN `priority` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE `scheduled_passes` ADD COLUMN `admitted_at_ms` integer;
--> statement-breakpoint
ALTER TABLE `scheduled_passes` ADD COLUMN `claim_token` text;
--> statement-breakpoint
ALTER TABLE `scheduled_passes` ADD COLUMN `claim_deadline_ms` integer;
--> statement-breakpoint
ALTER TABLE `scheduled_passes` ADD COLUMN `attempts` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE `scheduled_passes` ADD COLUMN `max_attempts` integer DEFAULT 5 NOT NULL;
--> statement-breakpoint
ALTER TABLE `scheduled_passes` ADD COLUMN `transient_failures` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE `scheduled_passes` ADD COLUMN `last_started_at_ms` integer;
--> statement-breakpoint
ALTER TABLE `scheduled_passes` ADD COLUMN `last_done_at_ms` integer;
--> statement-breakpoint
ALTER TABLE `scheduled_passes` ADD COLUMN `last_error` text;
--> statement-breakpoint
ALTER TABLE `scheduled_passes` ADD COLUMN `duration_history_json` text DEFAULT '[]' NOT NULL;
--> statement-breakpoint
ALTER TABLE `scheduled_passes` ADD COLUMN `restart_pending` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE `scheduled_passes` ADD COLUMN `restart_cursor_json` text;
--> statement-breakpoint
ALTER TABLE `scheduled_passes` ADD COLUMN `restart_floor_ms` integer;
--> statement-breakpoint
ALTER TABLE `scheduled_passes` ADD COLUMN `census_started_at_ms` integer;
--> statement-breakpoint
ALTER TABLE `scheduled_passes` ADD COLUMN `ephemeral` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `scheduled_passes_state_due_idx` ON `scheduled_passes` (`state`, `next_due_at_ms` ASC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `scheduled_passes_claim_idx` ON `scheduled_passes` (`claim_deadline_ms` ASC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `scheduled_passes_wait_cause_idx` ON `scheduled_passes` (`wait_cause`);
--> statement-breakpoint
ALTER TABLE `dirty_signal` ADD COLUMN `immediate_dirty` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE `dirty_signal` ADD COLUMN `routine_dirty` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE `dirty_signal` ADD COLUMN `next_immediate_wake_at_ms` integer;
--> statement-breakpoint
ALTER TABLE `dirty_signal` ADD COLUMN `next_routine_wake_at_ms` integer;
--> statement-breakpoint
ALTER TABLE `dirty_signal` ADD COLUMN `pending_wake_at_ms` integer;
--> statement-breakpoint
ALTER TABLE `dirty_signal` ADD COLUMN `pending_wake_token` text;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `wake_recovery` (
	`token` text PRIMARY KEY NOT NULL,
	`admitted` integer DEFAULT 0 NOT NULL,
	`at_ms` integer,
	`ring` integer DEFAULT 0 NOT NULL,
	`next_attempt_at_ms` integer NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`replay_batch_id` text,
	`replay_claimed` integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `wake_recovery_due_idx` ON `wake_recovery` (`next_attempt_at_ms` ASC);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `schedule_state` (
	`id` integer PRIMARY KEY NOT NULL,
	`last_mail_check_slot` text,
	`last_upkeep_day` text,
	`last_oauth_prune_slot` text,
	`last_stale_run_check_ms` integer
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `pass_history` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`name` text NOT NULL,
	`started_at_ms` integer NOT NULL,
	`done_at_ms` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `pass_history_done_idx` ON `pass_history` (`done_at_ms` DESC);
