import type { HealthProgress, HealthRun } from "@cubby/schemas/health";
import type {
  LedgerPartyId,
  DeviceInstallId,
  UserId,
} from "@cubby/schemas/identifiers";
import { sql } from "drizzle-orm";
import {
  boolean,
  customType,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

const pgBytea = customType<{
  data: Uint8Array;
  driverData: Buffer | Uint8Array | string;
}>({
  dataType() {
    return "bytea";
  },
  toDriver(value: Uint8Array): Buffer {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  },
  fromDriver(value: Buffer | Uint8Array | string): Uint8Array {
    if (value instanceof Uint8Array) return value;
    if (typeof value === "string" && value.startsWith("\\x")) {
      return Buffer.from(value.slice(2), "hex");
    }
    return Buffer.from(value);
  },
});

import {
  ledgerParty,
  deviceInstall,
} from "~/server/generated/entity-table-definitions.gen";

const owner = () =>
  uuid("memberId")
    .notNull()
    .$type<LedgerPartyId>()
    .references(() => ledgerParty.id);
export const healthConnection = pgTable(
  "HealthConnection",
  {
    memberId: owner(),
    installId: uuid("installId")
      .notNull()
      .$type<DeviceInstallId>()
      .references(() => deviceInstall.id),
    userId: text("userId").notNull().$type<UserId>(),
    generation: uuid("generation").notNull(),
    types: text("types").array().notNull(),
    checks: jsonb("checks").$type<HealthProgress["checks"]>(),
    run: jsonb("run").$type<HealthRun>(),
    reportedAt: timestamp("reportedAt"),
    connectedAt: timestamp("connectedAt").notNull().defaultNow(),
    revokedAt: timestamp("revokedAt"),
  },
  (t) => [
    primaryKey({ columns: [t.memberId, t.generation] }),
    index("HealthConnection_install").on(t.installId),
  ],
);
export const CURRENT_HEALTH_ROLLUP_VERSION = 2;

export const healthCoverage = pgTable(
  "HealthCoverage",
  {
    memberId: owner(),
    type: text("type").notNull(),
    count: integer("count").notNull().default(0),
    checkedAt: timestamp("checkedAt").notNull(),
    complete: boolean("complete").notNull(),
    earliest: timestamp("earliest"),
    latest: timestamp("latest"),
  },
  (t) => [primaryKey({ columns: [t.memberId, t.type] })],
);
// One member's history of one type. Readings carry this id in place of both keys.
export const healthStream = pgTable(
  "HealthStream",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    memberId: owner(),
    type: text("type").notNull(),
    /** True once historical readings for this stream have been rolled into `HealthDay`. */
    daysRolledUp: boolean("daysRolledUp").notNull().default(false),
    /** Rollup schema version (1 = initial quantity rollups, 2 = InBody sources + sleep/HR rollups). */
    rollupVersion: integer("rollupVersion").notNull().default(1),
  },
  (t) => [uniqueIndex("HealthStream_member_type").on(t.memberId, t.type)],
);
const streamId = () =>
  integer("streamId")
    .notNull()
    .references(() => healthStream.id);
// The app, device and unit text that most readings in a stream share.
export const healthOrigin = pgTable(
  "HealthOrigin",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    streamId: streamId(),
    hash: text("hash").notNull(),
    source: text("source").notNull(),
    unit: text("unit"),
    envelope: text("envelope").notNull(),
  },
  (t) => [uniqueIndex("HealthOrigin_stream_hash").on(t.streamId, t.hash)],
);
// A deleted UUID retains only its key, preventing a stale device from restoring the value.
// Columns run widest first so millions of rows carry no padding.
export const healthReading = pgTable(
  "HealthReading",
  {
    uuid: uuid("uuid").notNull(),
    start: timestamp("start"),
    end: timestamp("end"),
    value: doublePrecision("value"),
    streamId: streamId(),
    // No foreign key: it would scan every reading for each origin an erase deletes.
    originId: integer("originId"),
    parts: smallint("parts").notNull().default(0),
    // How `detail` was split; see `detail-codec.ts`.
    flags: smallint("flags").notNull().default(0),
    label: text("label"),
    extra: text("extra"),
  },
  (t) => [
    primaryKey({ columns: [t.streamId, t.uuid] }),
    // Leaves out `uuid`: few readings share a start, so sorting ties costs less than storing it.
    index("HealthReading_time").on(t.streamId, t.start),
    // Labeled interval range overlap queries (sleep stages, workouts, category events)
    // probe `(streamId, tsrange)` directly while excluding millions of unlabeled quantity samples.
    index("HealthReading_stream_range_gist_idx")
      .using("gist", t.streamId, sql`tsrange(${t.start}, ${t.end}, '[]')`)
      .where(
        sql`${t.label} IS NOT NULL AND ${t.start} IS NOT NULL AND ${t.end} IS NOT NULL AND ${t.start} <= ${t.end}`,
      ),
  ],
);

export interface HealthDaySourceUnit {
  source: string;
  unit: string | null;
  sum: number;
  count: number;
}

export interface HealthDaySleepInterval {
  start: string;
  end: string;
}

export interface HealthDaySleep {
  asleepDeep: number;
  asleepCore: number;
  asleepREM: number;
  asleepUnspecified: number;
  awake: number;
  totalAsleepHours: number;
  asleepIntervals: HealthDaySleepInterval[];
  sleepingHrBpm: number | null;
}

export interface HealthDayStages {
  bySourceUnit?: HealthDaySourceUnit[];
  /** Preferred daily weigh-in (InBody first, then earliest reading of household day) in kg. */
  preferredWeightKg?: number | null;
  /** Wake-date sleep summary (`HKCategoryTypeIdentifierSleepAnalysis`), including sleeping HR when available. */
  sleep?: HealthDaySleep;
}

/**
 * Per-stream household-day rollup maintained on upload so daily quantity plots,
 * sleep plots, and coaching weight lookups read one row per day instead of
 * scanning millions of raw `HealthReading` rows.
 */
export const healthDay = pgTable(
  "HealthDay",
  {
    streamId: integer("streamId")
      .notNull()
      .references(() => healthStream.id, { onDelete: "cascade" }),
    date: text("date").notNull(),
    sum: doublePrecision("sum").notNull().default(0),
    min: doublePrecision("min"),
    max: doublePrecision("max"),
    count: integer("count").notNull().default(0),
    stages: jsonb("stages").$type<HealthDayStages>(),
    updatedAt: timestamp("updatedAt", { mode: "date" }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.streamId, t.date] })],
);

export type HealthDayRow = typeof healthDay.$inferSelect;
export const healthReadingPart = pgTable(
  "HealthReadingPart",
  {
    streamId: streamId(),
    uuid: uuid("uuid").notNull(),
    index: smallint("index").notNull(),
    data: text("data").notNull(),
  },
  (t) => [primaryKey({ columns: [t.streamId, t.uuid, t.index] })],
);

/**
 * Manifest of immutable, versioned gzipped NDJSON segments stored in the private
 * `cubby-archive` R2 bucket (`ARCHIVE_BUCKET`) for one stream-month.
 */
export const healthArchiveSegment = pgTable(
  "HealthArchiveSegment",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    streamId: integer("streamId")
      .notNull()
      .references(() => healthStream.id, { onDelete: "cascade" }),
    monthKey: text("monthKey").notNull(),
    generation: integer("generation").notNull().default(1),
    objectKey: text("objectKey").notNull().unique(),
    byteSize: integer("byteSize").notNull(),
    sampleCount: integer("sampleCount").notNull(),
    minStart: timestamp("minStart").notNull(),
    maxStart: timestamp("maxStart").notNull(),
    minEnd: timestamp("minEnd").notNull(),
    maxEnd: timestamp("maxEnd").notNull(),
    sha256: text("sha256").notNull(),
    uuidBloom: pgBytea("uuidBloom"),
    archivedAt: timestamp("archivedAt").notNull().defaultNow(),
    supersededAt: timestamp("supersededAt", { mode: "date" }),
    erasedAt: timestamp("erasedAt"),
  },
  (t) => [
    index("HealthArchiveSegment_stream_month_idx").on(t.streamId, t.monthKey),
    index("HealthArchiveSegment_stream_start_idx").on(
      t.streamId,
      t.minStart,
      t.maxStart,
    ),
    uniqueIndex("HealthArchiveSegment_stream_month_live_uidx")
      .on(t.streamId, t.monthKey)
      .where(sql`${t.supersededAt} IS NULL AND ${t.erasedAt} IS NULL`),
  ],
);

export type HealthArchiveSegmentRow = typeof healthArchiveSegment.$inferSelect;

/**
 * Compact tombstones-only registry for deleted or cross-month-moved health
 * sample UUIDs. Normal live samples have zero rows here:
 * - `activeMonthKey IS NULL`: permanently deleted/tombstoned across all R2
 *   segments and stale device replays.
 * - `activeMonthKey = 'YYYY-MM'`: cold sample was re-uploaded/moved into that
 *   UTC month so older/other month segments mask any stale copy.
 */
export const healthReadingTombstone = pgTable(
  "HealthReadingTombstone",
  {
    streamId: integer("streamId")
      .notNull()
      .references(() => healthStream.id, { onDelete: "cascade" }),
    uuid: uuid("uuid").notNull(),
    activeMonthKey: text("activeMonthKey"),
    updatedAt: timestamp("updatedAt", { mode: "date" }).notNull().defaultNow(),
    reconciledAt: timestamp("reconciledAt", { mode: "date" }).defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.streamId, t.uuid] }),
    index("HealthReadingTombstone_unreconciled_idx")
      .on(t.streamId, t.updatedAt)
      .where(sql`${t.reconciledAt} IS NULL`),
  ],
);

export type HealthReadingTombstoneRow =
  typeof healthReadingTombstone.$inferSelect;

/**
 * Deprecated legacy per-UUID locator table retained temporarily for zero-downtime
 * rollout (0 rows in production; unused by new code).
 */
export const healthReadingLocator = pgTable(
  "HealthReadingLocator",
  {
    streamId: integer("streamId")
      .notNull()
      .references(() => healthStream.id, { onDelete: "cascade" }),
    uuid: uuid("uuid").notNull(),
    segmentId: uuid("segmentId").references(() => healthArchiveSegment.id, {
      onDelete: "set null",
    }),
    start: timestamp("start"),
    end: timestamp("end"),
    deleted: boolean("deleted").notNull().default(false),
  },
  (t) => [
    primaryKey({ columns: [t.streamId, t.uuid] }),
    index("HealthReadingLocator_stream_live_start_idx")
      .on(t.streamId, t.start)
      .where(sql`${t.deleted} = false AND ${t.start} IS NOT NULL`),
  ],
);

export type HealthReadingLocatorRow = typeof healthReadingLocator.$inferSelect;

/**
 * Durable outbox of R2 health archive object keys queued for deletion during
 * consent erasure. Rows are inserted in the same transaction that removes the
 * health DB state and deleted only after `bucket.delete` succeeds.
 */
export const healthArchiveDeletion = pgTable("HealthArchiveDeletion", {
  objectKey: text("objectKey").primaryKey(),
  memberId: uuid("memberId").notNull().$type<LedgerPartyId>(),
  enqueuedAt: timestamp("enqueuedAt").notNull().defaultNow(),
  reservationExpiresAt: timestamp("reservationExpiresAt", { mode: "date" }),
  attempts: integer("attempts").notNull().default(0),
  lastError: text("lastError"),
});

export type HealthArchiveDeletionRow =
  typeof healthArchiveDeletion.$inferSelect;

/**
 * Per-(streamId, monthKey) archival backoff tracker so a single failing month
 * never blocks other healthy months or PHI deletion drains.
 */
export const healthArchiveFailure = pgTable(
  "HealthArchiveFailure",
  {
    streamId: integer("streamId")
      .notNull()
      .references(() => healthStream.id, { onDelete: "cascade" }),
    monthKey: text("monthKey").notNull(),
    attempts: integer("attempts").notNull().default(1),
    lastError: text("lastError").notNull(),
    nextRetryAt: timestamp("nextRetryAt", { mode: "date" }).notNull(),
    updatedAt: timestamp("updatedAt", { mode: "date" }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.streamId, t.monthKey] })],
);

export type HealthArchiveFailureRow = typeof healthArchiveFailure.$inferSelect;
