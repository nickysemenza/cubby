ALTER TABLE `calendar_meta` ADD `change_seq` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE TABLE `__new_calendar_uncertain_writes` (
	`scope` text DEFAULT 'vevent' NOT NULL,
	`entity` text NOT NULL,
	`collection` text NOT NULL,
	`filename` text NOT NULL,
	`uid` text NOT NULL UNIQUE,
	`shortcode` text,
	`started_at` text NOT NULL,
	`audit_id` text,
	CONSTRAINT `calendar_uncertain_writes_pk` PRIMARY KEY(`scope`, `entity`, `filename`)
);
--> statement-breakpoint
INSERT INTO `__new_calendar_uncertain_writes`(`entity`, `collection`, `filename`, `uid`, `shortcode`, `started_at`, `audit_id`) SELECT `entity`, `collection`, `filename`, `uid`, `shortcode`, `started_at`, `audit_id` FROM `calendar_uncertain_writes`;--> statement-breakpoint
DROP TABLE `calendar_uncertain_writes`;--> statement-breakpoint
ALTER TABLE `__new_calendar_uncertain_writes` RENAME TO `calendar_uncertain_writes`;--> statement-breakpoint
CREATE TABLE `__new_calendar_identities` (
	`scope` text DEFAULT 'vevent' NOT NULL,
	`shortcode` text NOT NULL,
	`entity` text NOT NULL,
	`filename` text NOT NULL,
	`uid` text NOT NULL UNIQUE,
	CONSTRAINT `calendar_identities_pk` PRIMARY KEY(`scope`, `shortcode`)
);
--> statement-breakpoint
INSERT INTO `__new_calendar_identities`(`shortcode`, `entity`, `filename`, `uid`) SELECT `shortcode`, `entity`, `filename`, `uid` FROM `calendar_identities`;--> statement-breakpoint
DROP TABLE `calendar_identities`;--> statement-breakpoint
ALTER TABLE `__new_calendar_identities` RENAME TO `calendar_identities`;--> statement-breakpoint
CREATE TABLE `__new_calendar_resources` (
	`generation` integer NOT NULL,
	`collection` text NOT NULL,
	`filename` text NOT NULL,
	`uid` text NOT NULL,
	`shortcode` text NOT NULL,
	`scope` text DEFAULT 'vevent' NOT NULL,
	`owner_user_id` text,
	`body` text NOT NULL,
	`etag` text NOT NULL,
	`start` text,
	`end` text,
	`projection` text NOT NULL,
	CONSTRAINT `calendar_resources_generation_collection_filename_pk` PRIMARY KEY(`generation`, `collection`, `filename`)
);
--> statement-breakpoint
INSERT INTO `__new_calendar_resources`(`generation`, `collection`, `filename`, `uid`, `shortcode`, `body`, `etag`, `start`, `end`, `projection`) SELECT `generation`, `collection`, `filename`, `uid`, `shortcode`, `body`, `etag`, `start`, `end`, `projection` FROM `calendar_resources`;--> statement-breakpoint
DROP TABLE `calendar_resources`;--> statement-breakpoint
ALTER TABLE `__new_calendar_resources` RENAME TO `calendar_resources`;--> statement-breakpoint
CREATE UNIQUE INDEX `calendar_identity_path` ON `calendar_identities` (`scope`,`entity`,`filename`);--> statement-breakpoint
CREATE UNIQUE INDEX `calendar_resource_uid` ON `calendar_resources` (`generation`,`uid`);--> statement-breakpoint
CREATE UNIQUE INDEX `calendar_resource_entity` ON `calendar_resources` (`generation`,`scope`,`shortcode`);--> statement-breakpoint
CREATE INDEX `calendar_resource_dates` ON `calendar_resources` (`generation`,`collection`,`start`,`end`);--> statement-breakpoint
-- Published event rows stay readable until that refresh replaces them.
UPDATE `calendar_resources` SET `projection` = json_set(`projection`, '$.completedOn', NULL, '$.topLevel', json('true'), '$.assigneeUserId', NULL) WHERE json_extract(`projection`, '$.entity') = 'task';--> statement-breakpoint
-- A published calendar republishes on its next alarm, adding the Reminders collections.
UPDATE `calendar_meta` SET `dirty_reason` = 'caldav-reminders', `dirty_sequence` = `dirty_sequence` + 1 WHERE `generation` > 0 AND `origin` IS NOT NULL;
