-- Store UTF-8 byte length on calendar_resources and add a covering index for PROPFIND Depth: 1 so metadata queries avoid reading body or projection JSON.
ALTER TABLE `calendar_resources` ADD `byte_length` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
UPDATE `calendar_resources` SET `byte_length` = length(CAST(`body` AS BLOB));--> statement-breakpoint
-- Discard any orphaned staging rows left by the retired full-generation staging path.
DELETE FROM `calendar_resources` WHERE `generation` != COALESCE((SELECT `generation` FROM `calendar_meta` WHERE `id` = 1), 0);--> statement-breakpoint
CREATE INDEX `calendar_resource_propfind` ON `calendar_resources` (`generation`,`collection`,`filename`,`owner_user_id`,`etag`,`byte_length`);
