CREATE TABLE `workers_ai_daily_claims` (
	`event_id` text PRIMARY KEY,
	`day` text NOT NULL,
	`prior_tokens` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `workers_ai_daily_usage` (
	`day` text PRIMARY KEY,
	`tokens` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `workers_ai_daily_claims_day` ON `workers_ai_daily_claims` (`day`);