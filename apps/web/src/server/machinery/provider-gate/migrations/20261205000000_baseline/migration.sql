CREATE TABLE IF NOT EXISTS `gate_state` (
	`id` integer PRIMARY KEY NOT NULL,
	`gate_key` text NOT NULL,
	`provider` text NOT NULL,
	`label` text NOT NULL,
	`connected` integer DEFAULT 1 NOT NULL,
	`status` text DEFAULT 'open' NOT NULL,
	`blocked_until_ms` integer,
	`streak` integer DEFAULT 0 NOT NULL,
	`upstream_429_count` integer DEFAULT 0 NOT NULL,
	`local_deferral_count` integer DEFAULT 0 NOT NULL,
	`last_error_detail` text,
	`updated_at_ms` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `gate_waiters` (
	`run_id` text PRIMARY KEY NOT NULL,
	`priority` integer DEFAULT 0 NOT NULL,
	`ready_at_ms` integer NOT NULL,
	`respect_quiet_hours` integer DEFAULT 1 NOT NULL,
	`registered_at_ms` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `gate_waiters_schedule_idx` ON `gate_waiters` (`priority` DESC, `ready_at_ms` ASC);
