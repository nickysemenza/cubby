import type {
  GoogleCalendarKind,
  GoogleCalendarReceiptStatus,
  GoogleCalendarSyncMode,
  GoogleCalendarSyncTrigger,
} from "@cubby/schemas/calendar";
import type { LedgerPartyId } from "@cubby/schemas/identifiers";
import { getTableName, sql } from "drizzle-orm";
import {
  type PgTableExtraConfigValue,
  bigint,
  boolean,
  foreignKey,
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

import { account } from "~/server/db/auth.schema";
import { pkUuid } from "~/server/db/schema-primitives";
import { ledgerParty } from "~/server/generated/entity-table-definitions.gen";

const fk = (table: string, column: string, target: string) =>
  [table, column, target, "id", "fk"].join("_").slice(0, 63);

const utc = (name: string) => timestamp(name, { withTimezone: true });

/**
 * One Google calendar a connected account can read, or the household-wide
 * virtual `company_holidays` source (the only row with no `accountId`).
 * Discovery inserts sources disabled; a member opts each one in.
 */
export const googleCalendarSource = pgTable(
  "GoogleCalendarSource",
  {
    id: pkUuid(),
    accountId: text("accountId"),
    remoteCalendarId: text("remoteCalendarId").notNull(),
    kind: text("kind").notNull().$type<GoogleCalendarKind>(),
    name: text("name").notNull(),
    backgroundColor: text("backgroundColor").notNull(),
    timeZone: text("timeZone"),
    accessRole: text("accessRole"),
    primary: boolean("primary").notNull().default(false),
    isCubbySubscription: boolean("isCubbySubscription")
      .notNull()
      .default(false),
    enabled: boolean("enabled").notNull().default(false),
    memberId: uuid("memberId").$type<LedgerPartyId>(),
    unavailableAt: utc("unavailableAt"),
    createdAt: utc("createdAt").notNull().defaultNow(),
    updatedAt: utc("updatedAt").notNull().defaultNow(),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      name: fk("GoogleCalendarSource", "accountId", getTableName(account)),
      columns: [table.accountId],
      foreignColumns: [account.id],
    }).onDelete("cascade"),
    foreignKey({
      name: fk("GoogleCalendarSource", "memberId", getTableName(ledgerParty)),
      columns: [table.memberId],
      foreignColumns: [ledgerParty.id],
    }).onDelete("set null"),
    uniqueIndex("GoogleCalendarSource_account_remote_key").on(
      table.accountId,
      table.remoteCalendarId,
    ),
    uniqueIndex("GoogleCalendarSource_virtual_remote_key")
      .on(table.remoteCalendarId)
      .where(sql`${table.accountId} IS NULL`),
    index("GoogleCalendarSource_account_enabled_idx").on(
      table.accountId,
      table.enabled,
    ),
    index("GoogleCalendarSource_memberId_idx").on(table.memberId),
  ],
);

/**
 * Sync state for one source. `activeGeneration` is the generation readers
 * see; a full resync writes `pendingGeneration` and swaps it in on success.
 * `leaseId`/`leaseUntil` fence one worker at a time; `revision` bumps on
 * every committed change so callers can detect stale writes.
 */
export const googleCalendarSync = pgTable(
  "GoogleCalendarSync",
  {
    sourceId: uuid("sourceId").primaryKey(),
    syncToken: text("syncToken"),
    activeGeneration: bigint("activeGeneration", { mode: "number" })
      .notNull()
      .default(1),
    pendingGeneration: bigint("pendingGeneration", { mode: "number" }),
    pageToken: text("pageToken"),
    mode: text("mode")
      .notNull()
      .default("idle")
      .$type<GoogleCalendarSyncMode>(),
    queryVersion: integer("queryVersion").notNull().default(1),
    leaseId: uuid("leaseId"),
    leaseUntil: utc("leaseUntil"),
    lastAttemptAt: utc("lastAttemptAt"),
    lastSuccessAt: utc("lastSuccessAt"),
    nextAttemptAt: utc("nextAttemptAt"),
    failureCount: integer("failureCount").notNull().default(0),
    lastErrorCode: text("lastErrorCode"),
    lastErrorMessage: text("lastErrorMessage"),
    lastErrorAt: utc("lastErrorAt"),
    revision: bigint("revision", { mode: "number" }).notNull().default(0),
    /**
     * The household-date window `[start, endExclusive)` the active generation's
     * occurrence cache covers completely; null until a full materialization
     * commits. Reads expand on demand outside it.
     */
    materializedStartDate: text("materializedStartDate"),
    materializedEndDateExclusive: text("materializedEndDateExclusive"),
    updatedAt: utc("updatedAt").notNull().defaultNow(),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      name: fk(
        "GoogleCalendarSync",
        "sourceId",
        getTableName(googleCalendarSource),
      ),
      columns: [table.sourceId],
      foreignColumns: [googleCalendarSource.id],
    }).onDelete("cascade"),
    index("GoogleCalendarSync_due_idx").on(
      table.nextAttemptAt,
      table.leaseUntil,
    ),
  ],
);

/**
 * One Google event resource as last synced, per source generation. Masters
 * carry `recurrence`; exceptions carry `recurringEventId` plus their original
 * start. All-day events use household-agnostic plain dates; timed events use
 * UTC instants plus the event's own time zone.
 */
export const googleCalendarEvent = pgTable(
  "GoogleCalendarEvent",
  {
    sourceId: uuid("sourceId").notNull(),
    generation: bigint("generation", { mode: "number" }).notNull(),
    remoteEventId: text("remoteEventId").notNull(),
    iCalUid: text("iCalUid"),
    etag: text("etag"),
    remoteUpdatedAt: utc("remoteUpdatedAt"),
    status: text("status").notNull(),
    eventType: text("eventType").notNull().default("default"),
    selfResponseStatus: text("selfResponseStatus"),
    summary: text("summary"),
    location: text("location"),
    htmlLink: text("htmlLink"),
    allDay: boolean("allDay"),
    /** `YYYY-MM-DD`, all-day events only. */
    startDate: text("startDate"),
    /** `YYYY-MM-DD`, exclusive, all-day events only. */
    endDateExclusive: text("endDateExclusive"),
    startAt: utc("startAt"),
    endAt: utc("endAt"),
    startTimeZone: text("startTimeZone"),
    endTimeZone: text("endTimeZone"),
    /** RRULE/RDATE/EXDATE lines, masters only. */
    recurrence: jsonb("recurrence").$type<string[]>(),
    recurringEventId: text("recurringEventId"),
    /** `YYYY-MM-DD` original start of an all-day exception. */
    originalStartDate: text("originalStartDate"),
    originalStartAt: utc("originalStartAt"),
    updatedAt: utc("updatedAt").notNull().defaultNow(),
  },
  (table): PgTableExtraConfigValue[] => [
    primaryKey({
      name: "GoogleCalendarEvent_pkey",
      columns: [table.sourceId, table.generation, table.remoteEventId],
    }),
    foreignKey({
      name: fk(
        "GoogleCalendarEvent",
        "sourceId",
        getTableName(googleCalendarSource),
      ),
      columns: [table.sourceId],
      foreignColumns: [googleCalendarSource.id],
    }).onDelete("cascade"),
    index("GoogleCalendarEvent_iCalUid_idx").on(
      table.sourceId,
      table.generation,
      table.iCalUid,
    ),
    index("GoogleCalendarEvent_exception_at_idx").on(
      table.sourceId,
      table.generation,
      table.recurringEventId,
      table.originalStartAt,
    ),
    index("GoogleCalendarEvent_exception_date_idx").on(
      table.sourceId,
      table.generation,
      table.recurringEventId,
      table.originalStartDate,
    ),
    index("GoogleCalendarEvent_master_idx")
      .on(table.sourceId, table.generation)
      .where(sql`${table.recurrence} IS NOT NULL`),
  ],
);

/**
 * Derived occurrence cache, materialized at sync time for
 * `[currentYear - 2, currentYear + 2]` (the window recorded on
 * `GoogleCalendarSync`) so calendar reads are plain overlap queries. `startDate`/`endDateExclusive` are household-local plain dates even
 * for timed events; `occurrenceId` is deterministic per occurrence.
 */
export const googleCalendarOccurrence = pgTable(
  "GoogleCalendarOccurrence",
  {
    sourceId: uuid("sourceId").notNull(),
    generation: bigint("generation", { mode: "number" }).notNull(),
    occurrenceId: text("occurrenceId").notNull(),
    masterRemoteEventId: text("masterRemoteEventId").notNull(),
    remoteEventId: text("remoteEventId").notNull(),
    iCalUid: text("iCalUid"),
    originalStartKey: text("originalStartKey").notNull(),
    summary: text("summary").notNull(),
    location: text("location"),
    htmlLink: text("htmlLink"),
    eventType: text("eventType").notNull().default("default"),
    allDay: boolean("allDay").notNull(),
    recurring: boolean("recurring").notNull(),
    startDate: text("startDate").notNull(),
    endDateExclusive: text("endDateExclusive").notNull(),
    startAt: utc("startAt"),
    endAt: utc("endAt"),
    timeZone: text("timeZone"),
    updatedAt: utc("updatedAt").notNull().defaultNow(),
  },
  (table): PgTableExtraConfigValue[] => [
    primaryKey({
      name: "GoogleCalendarOccurrence_pkey",
      columns: [table.sourceId, table.generation, table.occurrenceId],
    }),
    foreignKey({
      name: fk(
        "GoogleCalendarOccurrence",
        "sourceId",
        getTableName(googleCalendarSource),
      ),
      columns: [table.sourceId],
      foreignColumns: [googleCalendarSource.id],
    }).onDelete("cascade"),
    index("GoogleCalendarOccurrence_overlap_idx").on(
      table.sourceId,
      table.generation,
      table.startDate,
      table.endDateExclusive,
    ),
    index("GoogleCalendarOccurrence_master_idx").on(
      table.sourceId,
      table.generation,
      table.masterRemoteEventId,
    ),
  ],
);

/** One sync attempt's outcome, read by pipeline health. */
export const googleCalendarSyncReceipt = pgTable(
  "GoogleCalendarSyncReceipt",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: text("accountId"),
    sourceId: uuid("sourceId"),
    trigger: text("trigger").notNull().$type<GoogleCalendarSyncTrigger>(),
    status: text("status").notNull().$type<GoogleCalendarReceiptStatus>(),
    eventsUpserted: integer("eventsUpserted").notNull().default(0),
    eventsDeleted: integer("eventsDeleted").notNull().default(0),
    durationMs: integer("durationMs").notNull().default(0),
    errorCode: text("errorCode"),
    errorMessage: text("errorMessage"),
    createdAt: utc("createdAt").notNull().defaultNow(),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      name: fk("GoogleCalendarSyncReceipt", "accountId", getTableName(account)),
      columns: [table.accountId],
      foreignColumns: [account.id],
    }).onDelete("set null"),
    foreignKey({
      name: fk(
        "GoogleCalendarSyncReceipt",
        "sourceId",
        getTableName(googleCalendarSource),
      ),
      columns: [table.sourceId],
      foreignColumns: [googleCalendarSource.id],
    }).onDelete("set null"),
    index("GoogleCalendarSyncReceipt_createdAt_idx").on(table.createdAt),
    index("GoogleCalendarSyncReceipt_sourceId_idx").on(
      table.sourceId,
      table.createdAt,
    ),
    index("GoogleCalendarSyncReceipt_accountId_idx").on(
      table.accountId,
      table.createdAt,
    ),
  ],
);
