import { sql } from "drizzle-orm";
import { check, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

// One object per `${provider}:${ledgerPartyId}`. Timestamps are epoch
// milliseconds. Credentials never leave this storage except to the Worker
// that calls the provider.
export const accountState = sqliteTable(
  "account_state",
  {
    id: integer("id").primaryKey(),
    provider: text("provider").notNull(),
    connected: integer("connected", { mode: "boolean" }).notNull(),
    credentialsJson: text("credentials_json"),
    accountLabel: text("account_label"),
    metaJson: text("meta_json"),
    updatedAtMs: integer("updated_at_ms").notNull(),
  },
  (table) => [check("account_state_singleton", sql`${table.id} = 1`)],
);

// The provider's backoff gate (ADR 0034): a 429 blocks every caller until
// `blocked_until_ms`, doubling per consecutive limit.
export const rateGate = sqliteTable(
  "rate_gate",
  {
    id: integer("id").primaryKey(),
    status: text("status").notNull(),
    streak: integer("streak").notNull(),
    blockedUntilMs: integer("blocked_until_ms"),
    upstream429Count: integer("upstream_429_count").notNull(),
    localDeferralCount: integer("local_deferral_count").notNull(),
    /** When the provider last refused for rate limits; null before this was recorded. */
    lastUpstream429AtMs: integer("last_upstream_429_at_ms"),
    lastErrorDetail: text("last_error_detail"),
    updatedAtMs: integer("updated_at_ms").notNull(),
  },
  (table) => [check("rate_gate_singleton", sql`${table.id} = 1`)],
);

// Exact admission timestamps for small provider caps (18/hour, 15/day), pruned
// on every check. `alignment` is `rolling` or `utc_day`.
export const quotaBucket = sqliteTable("quota_bucket", {
  bucketKey: text("bucket_key").primaryKey(),
  windowMs: integer("window_ms").notNull(),
  limitCount: integer("limit_count").notNull(),
  alignment: text("alignment").notNull(),
  timestampsJson: text("timestamps_json").notNull(),
  updatedAtMs: integer("updated_at_ms").notNull(),
});

// Provider buffers: Shop's pending and prefetched pages, its pacing deadline,
// and the burst-alarm schedule.
export const kvBuffer = sqliteTable("kv_buffer", {
  key: text("key").primaryKey(),
  valueJson: text("value_json").notNull(),
  updatedAtMs: integer("updated_at_ms").notNull(),
});
