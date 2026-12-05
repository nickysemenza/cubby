CREATE TABLE `workers_ai_daily_neuron_claims` (
	`event_id` text PRIMARY KEY,
	`day` text NOT NULL,
	`prior_micro_neurons` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `workers_ai_daily_neurons` (
	`day` text PRIMARY KEY,
	`micro_neurons` integer NOT NULL
);
--> statement-breakpoint
DROP INDEX IF EXISTS `workers_ai_daily_claims_day`;--> statement-breakpoint
CREATE INDEX `workers_ai_daily_neuron_claims_day` ON `workers_ai_daily_neuron_claims` (`day`);--> statement-breakpoint
INSERT INTO `workers_ai_daily_neurons` (`day`, `micro_neurons`)
SELECT `day`, `tokens` * 21818 FROM `workers_ai_daily_usage`;--> statement-breakpoint
INSERT INTO `workers_ai_daily_neuron_claims` (`event_id`, `day`, `prior_micro_neurons`)
SELECT `event_id`, `day`, `prior_tokens` * 21818 FROM `workers_ai_daily_claims`;--> statement-breakpoint
DROP TABLE `workers_ai_daily_claims`;--> statement-breakpoint
DROP TABLE `workers_ai_daily_usage`;