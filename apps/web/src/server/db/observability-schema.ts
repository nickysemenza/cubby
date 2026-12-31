import type {
  MessageIntakeChannel,
  MessageIntakeDomain,
  MessageIntakeEntityRef,
  MessageIntakeParserStage,
  MessageIntakeStatus,
} from "@cubby/schemas/message-intake";
import type { ParcelSyncMode } from "@cubby/schemas/parcel";
import type { WorkGoalId } from "@cubby/schemas/values/work-goals";
import { sql } from "drizzle-orm";
import {
  boolean,
  date,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

import { run } from "~/server/generated/entity-table-definitions.gen";

export const shopSyncWindowReceipt = pgTable(
  "ShopSyncWindowReceipt",
  {
    id: uuid().primaryKey().defaultRandom(),
    runId: uuid().references(() => run.id, { onDelete: "set null" }),
    ledgerPartyId: uuid().notNull(),
    mode: text().notNull(),
    windowFrom: timestamp({ withTimezone: true }).notNull(),
    windowTo: timestamp({ withTimezone: true }).notNull(),
    nativeOrders: integer().notNull(),
    emailOrders: integer().notNull(),
    standaloneShipments: integer().notNull(),
    linkedPurchases: integer().notNull(),
    pagesFetched: integer().notNull(),
    upstream429Count: integer().notNull(),
    localDeferralCount: integer().notNull(),
    completedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("ShopSyncWindowReceipt_run_window_key").on(
      t.runId,
      t.windowFrom,
      t.windowTo,
    ),
  ],
);

/** One completed Parcel sync of a member's account (hourly, burst or manual). */
export const parcelSyncReceipt = pgTable(
  "ParcelSyncReceipt",
  {
    id: uuid().primaryKey().defaultRandom(),
    runId: uuid().references(() => run.id, { onDelete: "set null" }),
    ledgerPartyId: uuid().notNull(),
    mode: text().notNull().$type<ParcelSyncMode>(),
    deliveriesSeen: integer().notNull(),
    registeredCount: integer().notNull(),
    updatedShipments: integer().notNull(),
    standaloneShipments: integer().notNull(),
    upstream429Count: integer().notNull(),
    localDeferralCount: integer().notNull(),
    capWarning: boolean().notNull().default(false),
    error: text(),
    warning: text(),
    completedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("ParcelSyncReceipt_completedAt_idx").on(t.completedAt),
    index("ParcelSyncReceipt_runId_idx").on(t.runId),
    index("ParcelSyncReceipt_ledgerPartyId_idx").on(
      t.ledgerPartyId,
      t.completedAt,
    ),
  ],
);

/**
 * One forwarded text through message intake. Only `{ receiptId }` rides the
 * queue: the body waits in `pendingContent` and is cleared when the receipt
 * settles. `retainedSnippet` keeps an unmatched or failed domain text for
 * review; ignored texts keep none. Pruned after 30 days by `retention`.
 */
export const messageIntakeReceipt = pgTable(
  "MessageIntakeReceipt",
  {
    id: uuid().primaryKey().defaultRandom(),
    externalKey: text().notNull(),
    userId: text().notNull(),
    ledgerPartyId: uuid().notNull(),
    channel: text().notNull().$type<MessageIntakeChannel>(),
    sender: text().notNull(),
    receivedAt: timestamp({ withTimezone: true }).notNull(),
    status: text().notNull().$type<MessageIntakeStatus>(),
    domain: text().$type<MessageIntakeDomain>(),
    parserStage: text().$type<MessageIntakeParserStage>(),
    entityRefsJson: jsonb()
      .notNull()
      .$type<MessageIntakeEntityRef[]>()
      .default(sql`'[]'::jsonb`),
    summary: text(),
    pendingContent: text(),
    retainedSnippet: text(),
    error: text(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    completedAt: timestamp({ withTimezone: true }),
  },
  (t) => [
    uniqueIndex("MessageIntakeReceipt_externalKey_key").on(t.externalKey),
    index("MessageIntakeReceipt_createdAt_idx").on(t.createdAt),
    index("MessageIntakeReceipt_status_createdAt_idx").on(
      t.status,
      t.createdAt,
    ),
    index("MessageIntakeReceipt_entityRefsJson_gin_idx").using(
      "gin",
      sql`${t.entityRefsJson} jsonb_path_ops`,
    ),
  ],
);

/**
 * Durable Postgres snapshot store for heavy observability overviews (`sources`,
 * `quality`, `dashboard-counts`). Served in O(1) (<200ms) for both UI and
 * MCP with `computedAt` + explicit refresh; background refresh respects quiet
 * hours.
 */
export const observabilitySnapshot = pgTable("ObservabilitySnapshot", {
  key: text("key").primaryKey(),
  version: integer("version").notNull().default(1),
  payload: jsonb("payload").notNull(),
  computedAt: timestamp("computedAt", { withTimezone: true })
    .notNull()
    .defaultNow(),
  dirty: boolean("dirty").notNull().default(false),
});

/**
 * Daily household-wide progress snapshot for each fraction goal, keyed by
 * `(goalId, day)` in the household time zone (`YYYY-MM-DD`). Upserted from the
 * daytime `daily-maintenance` pass; never pruned (~8–13 rows/day).
 */
export const goalProgressDay = pgTable(
  "GoalProgressDay",
  {
    goalId: text("goalId").$type<WorkGoalId>().notNull(),
    day: date("day", { mode: "string" }).notNull(),
    done: integer("done").notNull(),
    total: integer("total").notNull(),
    recordedAt: timestamp("recordedAt", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    primaryKey({ name: "GoalProgressDay_pkey", columns: [t.goalId, t.day] }),
    index("GoalProgressDay_day_idx").on(t.day),
  ],
);
