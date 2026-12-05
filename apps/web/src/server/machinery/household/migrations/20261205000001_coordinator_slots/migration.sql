CREATE TABLE IF NOT EXISTS `coordinator_slots` (
  `run_id` text PRIMARY KEY NOT NULL,
  `expires_at_ms` integer NOT NULL,
  `acquired_at_ms` integer NOT NULL
);
