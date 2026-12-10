CREATE TABLE `account_state` (
	`id` integer PRIMARY KEY,
	`provider` text NOT NULL,
	`connected` integer NOT NULL,
	`credentials_json` text,
	`account_label` text,
	`meta_json` text,
	`updated_at_ms` integer NOT NULL,
	CONSTRAINT "account_state_singleton" CHECK("id" = 1)
);
--> statement-breakpoint
CREATE TABLE `kv_buffer` (
	`key` text PRIMARY KEY,
	`value_json` text NOT NULL,
	`updated_at_ms` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `quota_bucket` (
	`bucket_key` text PRIMARY KEY,
	`window_ms` integer NOT NULL,
	`limit_count` integer NOT NULL,
	`alignment` text NOT NULL,
	`timestamps_json` text NOT NULL,
	`updated_at_ms` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `rate_gate` (
	`id` integer PRIMARY KEY,
	`status` text NOT NULL,
	`streak` integer NOT NULL,
	`blocked_until_ms` integer,
	`upstream_429_count` integer NOT NULL,
	`local_deferral_count` integer NOT NULL,
	`last_error_detail` text,
	`updated_at_ms` integer NOT NULL,
	CONSTRAINT "rate_gate_singleton" CHECK("id" = 1)
);
