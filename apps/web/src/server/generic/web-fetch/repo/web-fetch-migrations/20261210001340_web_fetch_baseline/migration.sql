CREATE TABLE `web_fetch_attempts` (
	`id` text PRIMARY KEY,
	`created_at` integer NOT NULL,
	`caller` text NOT NULL,
	`entity_type` text,
	`entity_id` text,
	`run_id` text,
	`host` text NOT NULL,
	`requested_url` text NOT NULL,
	`final_url` text,
	`redirect_chain_json` text NOT NULL,
	`tiers_tried_json` text NOT NULL,
	`outcome` text NOT NULL,
	`http_status` integer,
	`content_type` text,
	`duration_ms` integer NOT NULL,
	`browser_ms_used` integer,
	`title` text,
	`content_preview` text,
	`error_detail` text,
	`replay_target_json` text
);
--> statement-breakpoint
CREATE TABLE `web_fetch_daily_budget` (
	`day` text PRIMARY KEY,
	`calls` integer NOT NULL,
	`browser_ms` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `web_fetch_host_cooldowns` (
	`host` text PRIMARY KEY,
	`until_ms` integer NOT NULL,
	`reason` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `web_fetch_attempts_created` ON `web_fetch_attempts` (`created_at`);--> statement-breakpoint
CREATE INDEX `web_fetch_attempts_entity` ON `web_fetch_attempts` (`entity_type`,`entity_id`);--> statement-breakpoint
CREATE INDEX `web_fetch_attempts_host` ON `web_fetch_attempts` (`host`,`created_at`);