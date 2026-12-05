import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const runMeta = sqliteTable("run_meta", {
  id: integer("id").primaryKey(),
  runId: text("run_id").notNull(),
  purpose: text("purpose").notNull(),
  generation: integer("generation").notNull().default(1),
  trigger: text("trigger").notNull().default("manual"),
  memberRequested: integer("member_requested").notNull().default(0),
  status: text("status").notNull().default("starting"),
  waitCause: text("wait_cause"),
  gateKey: text("gate_key"),
  retryAtMs: integer("retry_at_ms"),
  attempts: integer("attempts").notNull().default(0),
  lastError: text("last_error"),
  commitSeqLanded: integer("commit_seq_landed").notNull().default(0),
  commitSeqNext: integer("commit_seq_next").notNull().default(1),
  controlVersion: integer("control_version").notNull().default(0),
  terminalStatus: text("terminal_status"),
  cancelRequestedAtMs: integer("cancel_requested_at_ms"),
  confirmDeadlineMs: integer("confirm_deadline_ms"),
  inputJson: text("input_json").notNull().default("{}"),
  createdAtMs: integer("created_at_ms").notNull(),
  updatedAtMs: integer("updated_at_ms").notNull(),
});

export const cursorState = sqliteTable("cursor_state", {
  stepKey: text("step_key").primaryKey(),
  cursorJson: text("cursor_json").notNull(),
  updatedAtMs: integer("updated_at_ms").notNull(),
});

export const pendingCommit = sqliteTable("pending_commit", {
  seq: integer("seq").primaryKey(),
  kind: text("kind").notNull(),
  payloadJson: text("payload_json").notNull(),
  state: text("state").notNull().default("pending"),
  attempts: integer("attempts").notNull().default(0),
  appendedAtMs: integer("appended_at_ms").notNull(),
  committedAtMs: integer("committed_at_ms"),
  resultJson: text("result_json"),
});

export const stepLog = sqliteTable("step_log", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  atMs: integer("at_ms").notNull(),
  step: text("step").notNull(),
  kind: text("kind").notNull(),
  detailJson: text("detail_json"),
});

export const fetchBuffer = sqliteTable("fetch_buffer", {
  seq: integer("seq").primaryKey(),
  requestKey: text("request_key").notNull(),
  pageJson: text("page_json").notNull(),
  fetchedAtMs: integer("fetched_at_ms").notNull(),
});
