import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

// Timestamps are epoch milliseconds. URLs and previews are redacted before
// they reach this storage; replay targets never hold a raw token.
export const webFetchAttempts = sqliteTable(
  "web_fetch_attempts",
  {
    id: text("id").primaryKey(),
    createdAt: integer("created_at").notNull(),
    caller: text("caller").notNull(),
    entityType: text("entity_type"),
    entityId: text("entity_id"),
    runId: text("run_id"),
    host: text("host").notNull(),
    requestedUrl: text("requested_url").notNull(),
    finalUrl: text("final_url"),
    redirectChainJson: text("redirect_chain_json").notNull(),
    tiersTriedJson: text("tiers_tried_json").notNull(),
    outcome: text("outcome").notNull(),
    httpStatus: integer("http_status"),
    contentType: text("content_type"),
    durationMs: integer("duration_ms").notNull(),
    browserMsUsed: integer("browser_ms_used"),
    title: text("title"),
    contentPreview: text("content_preview"),
    errorDetail: text("error_detail"),
    replayTargetJson: text("replay_target_json"),
  },
  (table) => [
    index("web_fetch_attempts_created").on(table.createdAt),
    index("web_fetch_attempts_entity").on(table.entityType, table.entityId),
    index("web_fetch_attempts_host").on(table.host, table.createdAt),
  ],
);

// One row per UTC day: Browser Run calls reserved and browser-ms consumed.
export const webFetchDailyBudget = sqliteTable("web_fetch_daily_budget", {
  day: text("day").primaryKey(),
  calls: integer("calls").notNull(),
  browserMs: integer("browser_ms").notNull(),
});

// Automated fetches to a host wait until `until_ms` after it answers 429/503.
export const webFetchHostCooldowns = sqliteTable("web_fetch_host_cooldowns", {
  host: text("host").primaryKey(),
  untilMs: integer("until_ms").notNull(),
  reason: text("reason").notNull(),
});
