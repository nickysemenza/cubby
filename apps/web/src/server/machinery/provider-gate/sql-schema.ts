import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const gateState = sqliteTable("gate_state", {
  id: integer("id").primaryKey(),
  gateKey: text("gate_key").notNull(),
  provider: text("provider").notNull(),
  label: text("label").notNull(),
  connected: integer("connected").notNull().default(1),
  status: text("status").notNull().default("open"),
  blockedUntilMs: integer("blocked_until_ms"),
  streak: integer("streak").notNull().default(0),
  upstream429Count: integer("upstream_429_count").notNull().default(0),
  localDeferralCount: integer("local_deferral_count").notNull().default(0),
  lastErrorDetail: text("last_error_detail"),
  updatedAtMs: integer("updated_at_ms").notNull(),
});

export const gateWaiters = sqliteTable("gate_waiters", {
  runId: text("run_id").primaryKey(),
  priority: integer("priority").notNull().default(0),
  readyAtMs: integer("ready_at_ms").notNull(),
  respectQuietHours: integer("respect_quiet_hours").notNull().default(1),
  host: text("host").notNull().default("pass"),
  registeredAtMs: integer("registered_at_ms").notNull(),
});
