import {
  integer,
  primaryKey,
  sqliteTable,
  text,
} from "drizzle-orm/sqlite-core";

export const activeRuns = sqliteTable("active_runs", {
  runId: text("run_id").primaryKey(),
  shortcode: text("shortcode"),
  purpose: text("purpose").notNull(),
  status: text("status").notNull(),
  waitingCause: text("waiting_cause"),
  waitingGateKey: text("waiting_gate_key"),
  waitingDetail: text("waiting_detail"),
  retryAtMs: integer("retry_at_ms"),
  yieldedToDaylight: integer("yielded_to_daylight").notNull().default(0),
  updatedAtMs: integer("updated_at_ms").notNull(),
  finishedAtMs: integer("finished_at_ms"),
});

export const scheduledPasses = sqliteTable(
  "scheduled_passes",
  {
    name: text("name").notNull(),
    key: text("key").notNull(),
    state: text("state").notNull().default("idle"),
    routine: integer("routine").notNull().default(1),
    priority: integer("priority").notNull().default(0),
    admittedAtMs: integer("admitted_at_ms"),
    nextDueAtMs: integer("next_due_at_ms"),
    waitCause: text("wait_cause"),
    yieldedToDaylight: integer("yielded_to_daylight").notNull().default(0),
    claimToken: text("claim_token"),
    claimDeadlineMs: integer("claim_deadline_ms"),
    fundingWoken: integer("funding_woken").notNull().default(0),
    attempts: integer("attempts").notNull().default(0),
    maxAttempts: integer("max_attempts").notNull().default(5),
    transientFailures: integer("transient_failures").notNull().default(0),
    lastStartedAtMs: integer("last_started_at_ms"),
    lastDoneAtMs: integer("last_done_at_ms"),
    lastError: text("last_error"),
    durationHistoryJson: text("duration_history_json").notNull().default("[]"),
    cursorJson: text("cursor_json"),
    restartPending: integer("restart_pending").notNull().default(0),
    restartCursorJson: text("restart_cursor_json"),
    restartFloorMs: integer("restart_floor_ms"),
    censusStartedAtMs: integer("census_started_at_ms"),
    ephemeral: integer("ephemeral").notNull().default(0),
    updatedAtMs: integer("updated_at_ms").notNull(),
  },
  (table) => [primaryKey({ columns: [table.name, table.key] })],
);

export const dirtySignal = sqliteTable("dirty_signal", {
  id: integer("id").primaryKey(),
  neonHasDirty: integer("neon_has_dirty").notNull().default(0),
  dirtySeq: integer("dirty_seq").notNull().default(0),
  immediateDirtySeq: integer("immediate_dirty_seq").notNull().default(0),
  routineDirtySeq: integer("routine_dirty_seq").notNull().default(0),
  lastNotifiedAtMs: integer("last_notified_at_ms"),
  lastDrainedAtMs: integer("last_drained_at_ms"),
  immediateDirty: integer("immediate_dirty").notNull().default(0),
  routineDirty: integer("routine_dirty").notNull().default(0),
  nextImmediateWakeAtMs: integer("next_immediate_wake_at_ms"),
  nextRoutineWakeAtMs: integer("next_routine_wake_at_ms"),
  pendingWakeAtMs: integer("pending_wake_at_ms"),
  pendingWakeToken: text("pending_wake_token"),
});

export const coordinatorSlots = sqliteTable("coordinator_slots", {
  runId: text("run_id").primaryKey(),
  expiresAtMs: integer("expires_at_ms").notNull(),
  acquiredAtMs: integer("acquired_at_ms").notNull(),
});

export const wakeRecovery = sqliteTable("wake_recovery", {
  token: text("token").primaryKey(),
  admitted: integer("admitted").notNull().default(0),
  atMs: integer("at_ms"),
  ring: integer("ring").notNull().default(0),
  nextAttemptAtMs: integer("next_attempt_at_ms").notNull(),
  attempts: integer("attempts").notNull().default(0),
  replayBatchId: text("replay_batch_id"),
  replayClaimed: integer("replay_claimed").notNull().default(0),
});

export const scheduleState = sqliteTable("schedule_state", {
  id: integer("id").primaryKey(),
  lastMailCheckSlot: text("last_mail_check_slot"),
  lastGmailHourSlot: text("last_gmail_hour_slot"),
  lastUpkeepDay: text("last_upkeep_day"),
  lastOauthPruneSlot: text("last_oauth_prune_slot"),
  lastStaleRunCheckMs: integer("last_stale_run_check_ms"),
  neonParkedProbesAtMs: integer("neon_parked_probes_at_ms")
    .notNull()
    .default(0),
  neonFundingWaitsAtMs: integer("neon_funding_waits_at_ms")
    .notNull()
    .default(0),
});

export const passHistory = sqliteTable("pass_history", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  startedAtMs: integer("started_at_ms").notNull(),
  doneAtMs: integer("done_at_ms").notNull(),
});
