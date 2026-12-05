CREATE TABLE IF NOT EXISTS `active_runs` (
	`run_id` text PRIMARY KEY NOT NULL,
	`shortcode` text,
	`purpose` text NOT NULL,
	`status` text NOT NULL,
	`waiting_cause` text,
	`waiting_gate_key` text,
	`waiting_detail` text,
	`retry_at_ms` integer,
	`yielded_to_daylight` integer DEFAULT 0 NOT NULL,
	`updated_at_ms` integer NOT NULL,
	`finished_at_ms` integer
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `active_runs_shortcode_idx` ON `active_runs` (`shortcode`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `active_runs_finished_idx` ON `active_runs` (`finished_at_ms` DESC, `updated_at_ms` DESC);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `scheduled_passes` (
	`name` text NOT NULL,
	`key` text NOT NULL,
	`next_due_at_ms` integer,
	`wait_cause` text,
	`yielded_to_daylight` integer DEFAULT 0 NOT NULL,
	`cursor_json` text,
	`updated_at_ms` integer NOT NULL,
	PRIMARY KEY(`name`, `key`)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `scheduled_passes_due_idx` ON `scheduled_passes` (`next_due_at_ms` ASC);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `dirty_signal` (
	`id` integer PRIMARY KEY NOT NULL,
	`neon_has_dirty` integer DEFAULT 0 NOT NULL,
	`last_notified_at_ms` integer,
	`last_drained_at_ms` integer
);
