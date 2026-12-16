-- Populate owner_user_id on existing reminders rows so disjoint list visibility holds before refresh.
UPDATE `calendar_resources` SET `owner_user_id` = json_extract(`projection`, '$.assigneeUserId') WHERE `collection` = 'reminders' AND `owner_user_id` IS NULL AND json_extract(`projection`, '$.assigneeUserId') IS NOT NULL;--> statement-breakpoint
-- Republish on the next alarm to add event/reminder notes and apply the 30-day completed window.
UPDATE `calendar_meta` SET `dirty_reason` = 'caldav-metadata', `dirty_sequence` = `dirty_sequence` + 1 WHERE `generation` > 0 AND `origin` IS NOT NULL;
