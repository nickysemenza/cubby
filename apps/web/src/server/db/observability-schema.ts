import type { ParcelSyncMode } from "@cubby/schemas/parcel";
import {
  boolean,
  index,
  integer,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

import { run } from "~/server/generated/entity-table-definitions.gen";

export const qualitySnapshotCohort = pgTable(
  "QualitySnapshotCohort",
  {
    cohortDate: text().notNull(),
    entityType: text().notNull(),
    checkKey: text().notNull(),
    satisfiedCount: integer().notNull(),
    openCount: integer().notNull(),
    exceptedCount: integer().notNull(),
    unassessedCount: integer().notNull(),
    ruleVersion: text().notNull(),
    updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.cohortDate, t.entityType, t.checkKey] })],
);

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
