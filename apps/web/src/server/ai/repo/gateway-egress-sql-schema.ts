import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

// Timestamps are epoch milliseconds.
export const starts = sqliteTable(
  "starts",
  {
    bucket: text("bucket").notNull(),
    started: integer("started").notNull(),
  },
  (table) => [index("starts_time").on(table.started)],
);

export const permits = sqliteTable("permits", {
  token: text("token").primaryKey(),
  bucket: text("bucket").notNull(),
  deadline: integer("deadline").notNull(),
});

export const cooldowns = sqliteTable("cooldowns", {
  bucket: text("bucket").primaryKey(),
  untilMs: integer("until_ms").notNull(),
});

// A provider credit refusal (ADR 0027) refuses credit admission until
// `until_ms`, except one probe per six-hour window; `probe_window` is the
// start of the window whose probe is spent.
export const creditRefusals = sqliteTable("credit_refusals", {
  bucket: text("bucket").primaryKey(),
  untilMs: integer("until_ms").notNull(),
  reason: text("reason").notNull(),
  probeWindow: integer("probe_window").notNull(),
});

// Bumped by every reset and every recorded refusal. A credit response is
// observed only under the epoch its request was admitted in, so a request in
// flight across a reset cannot re-record the refusal it cleared, and an older
// success cannot clear a newer refusal.
export const creditEpochs = sqliteTable("credit_epochs", {
  bucket: text("bucket").primaryKey(),
  epoch: integer("epoch").notNull(),
});

// Workers AI micro-neurons (1 neuron = 1_000_000 micro-neurons) claimed per
// UTC day (`YYYY-MM-DD`) across all Cloudflare Workers AI models, splitting
// each call between the shared 10,000-neuron daily allowance and overage.
export const workersAiDailyNeurons = sqliteTable("workers_ai_daily_neurons", {
  day: text("day").primaryKey(),
  microNeurons: integer("micro_neurons").notNull(),
});

// One row per claimed usage event, so a retried claim returns its first
// answer instead of counting its neurons twice.
export const workersAiDailyNeuronClaims = sqliteTable(
  "workers_ai_daily_neuron_claims",
  {
    eventId: text("event_id").primaryKey(),
    day: text("day").notNull(),
    priorMicroNeurons: integer("prior_micro_neurons").notNull(),
  },
  (table) => [index("workers_ai_daily_neuron_claims_day").on(table.day)],
);
