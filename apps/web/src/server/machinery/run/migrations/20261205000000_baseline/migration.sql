CREATE TABLE IF NOT EXISTS `run_meta` (
  `id` integer PRIMARY KEY NOT NULL CHECK(`id` = 1),
  `run_id` text NOT NULL,
  `purpose` text NOT NULL,
  `generation` integer NOT NULL DEFAULT 1,
  `trigger` text NOT NULL DEFAULT 'manual',
  `member_requested` integer NOT NULL DEFAULT 0,
  `status` text NOT NULL DEFAULT 'starting',
  `wait_cause` text,
  `gate_key` text,
  `retry_at_ms` integer,
  `attempts` integer NOT NULL DEFAULT 0,
  `last_error` text,
  `commit_seq_landed` integer NOT NULL DEFAULT 0,
  `commit_seq_next` integer NOT NULL DEFAULT 1,
  `control_version` integer NOT NULL DEFAULT 0,
  `terminal_status` text,
  `cancel_requested_at_ms` integer,
  `confirm_deadline_ms` integer,
  `input_json` text NOT NULL DEFAULT '{}',
  `created_at_ms` integer NOT NULL,
  `updated_at_ms` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `cursor_state` (
  `step_key` text PRIMARY KEY NOT NULL,
  `cursor_json` text NOT NULL,
  `updated_at_ms` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `pending_commit` (
  `seq` integer PRIMARY KEY NOT NULL,
  `kind` text NOT NULL,
  `payload_json` text NOT NULL,
  `state` text NOT NULL DEFAULT 'pending',
  `attempts` integer NOT NULL DEFAULT 0,
  `appended_at_ms` integer NOT NULL,
  `committed_at_ms` integer,
  `result_json` text
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `step_log` (
  `id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  `at_ms` integer NOT NULL,
  `step` text NOT NULL,
  `kind` text NOT NULL,
  `detail_json` text
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `fetch_buffer` (
  `seq` integer PRIMARY KEY NOT NULL,
  `request_key` text NOT NULL,
  `page_json` text NOT NULL,
  `fetched_at_ms` integer NOT NULL
);
