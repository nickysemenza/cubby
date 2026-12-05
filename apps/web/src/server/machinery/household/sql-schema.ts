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
    nextDueAtMs: integer("next_due_at_ms"),
    waitCause: text("wait_cause"),
    yieldedToDaylight: integer("yielded_to_daylight").notNull().default(0),
    cursorJson: text("cursor_json"),
    updatedAtMs: integer("updated_at_ms").notNull(),
  },
  (table) => [primaryKey({ columns: [table.name, table.key] })],
);

export const dirtySignal = sqliteTable("dirty_signal", {
  id: integer("id").primaryKey(),
  neonHasDirty: integer("neon_has_dirty").notNull().default(0),
  lastNotifiedAtMs: integer("last_notified_at_ms"),
  lastDrainedAtMs: integer("last_drained_at_ms"),
});

export const coordinatorSlots = sqliteTable("coordinator_slots", {
  runId: text("run_id").primaryKey(),
  expiresAtMs: integer("expires_at_ms").notNull(),
  acquiredAtMs: integer("acquired_at_ms").notNull(),
});
