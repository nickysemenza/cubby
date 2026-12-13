import {
  BROWSER_BACKGROUND_DAILY_CAP,
  DEFAULT_BROWSER_COMPANION_SETTINGS,
  browserCoordinationStatus,
  browserTaskFailureReason,
  browserTaskKind,
  type BrowserCoordinationStatus,
  type BrowserTaskFailureReason,
  type BrowserTaskKind,
} from "@cubby/schemas/browser-companion";
import type {
  LedgerPartyId,
  UserId,
  VendorAccountId,
} from "@cubby/schemas/identifiers";
import { getTableName, sql } from "drizzle-orm";
import {
  type PgTableExtraConfigValue,
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

import { user } from "~/server/db/auth.schema";
import { pkUuid } from "~/server/db/schema-primitives";
import { sqlEnumConstant, sqlEnumList } from "~/server/db/sql-enum";
import {
  ledgerParty,
  vendorAccount,
} from "~/server/generated/entity-table-definitions.gen";

const fk = (table: string, column: string, target: string) =>
  [table, column, target, "id", "fk"].join("_").slice(0, 63);

const defaults = DEFAULT_BROWSER_COMPANION_SETTINGS;

/**
 * One revocable Browser Companion key per member Chrome installation. Only
 * the token's SHA-256 is stored. The member party is re-read on every call, so
 * a login that no longer holds the party stops the grant without a separate
 * revocation; the VendorAccount is resolved per capture from the page.
 */
export const browserCompanionGrant = pgTable(
  "BrowserCompanionGrant",
  {
    id: pkUuid(),
    userId: text("userId").notNull().$type<UserId>(),
    ledgerPartyId: uuid("ledgerPartyId").notNull().$type<LedgerPartyId>(),
    deviceLabel: text("deviceLabel").notNull(),
    extensionVersion: text("extensionVersion"),
    tokenHash: text("tokenHash").notNull(),
    /** Host permission patterns Chrome reported on its last heartbeat. */
    grantedOrigins: jsonb("grantedOrigins")
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    createdAt: timestamp("createdAt", { mode: "date" }).notNull().defaultNow(),
    revokedAt: timestamp("revokedAt", { mode: "date" }),
    lastSeenAt: timestamp("lastSeenAt", { mode: "date" }),
    lastCaptureAt: timestamp("lastCaptureAt", { mode: "date" }),
    captureCount: integer("captureCount").notNull().default(0),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      name: fk("BrowserCompanionGrant", "userId", getTableName(user)),
      columns: [table.userId],
      foreignColumns: [user.id],
    }).onDelete("cascade"),
    foreignKey({
      name: fk(
        "BrowserCompanionGrant",
        "ledgerPartyId",
        getTableName(ledgerParty),
      ),
      columns: [table.ledgerPartyId],
      foreignColumns: [ledgerParty.id],
    }),
    uniqueIndex("BrowserCompanionGrant_tokenHash_key").on(table.tokenHash),
    index("BrowserCompanionGrant_userId_idx").on(table.userId),
    index("BrowserCompanionGrant_ledgerPartyId_idx").on(table.ledgerPartyId),
    check(
      "BrowserCompanionGrant_tokenHash_check",
      sql`${table.tokenHash} ~ '^[a-f0-9]{64}$'`,
    ),
    check(
      "BrowserCompanionGrant_grantedOrigins_check",
      sql`jsonb_typeof(${table.grantedOrigins}) = 'array'`,
    ),
  ],
);

/**
 * A member's Browser Companion defaults. A missing row reads as the defaults;
 * a VendorAccount's override columns layer on top of these.
 */
export const memberBrowserCompanionSettings = pgTable(
  "MemberBrowserCompanionSettings",
  {
    id: pkUuid(),
    userId: text("userId").notNull().$type<UserId>(),
    ledgerPartyId: uuid("ledgerPartyId").notNull().$type<LedgerPartyId>(),
    passiveOrderCapture: boolean("passiveOrderCapture")
      .notNull()
      .default(defaults.passiveOrderCapture),
    quietOrderListBackfill: boolean("quietOrderListBackfill")
      .notNull()
      .default(defaults.quietOrderListBackfill),
    checkoutBadgeDetection: boolean("checkoutBadgeDetection")
      .notNull()
      .default(defaults.checkoutBadgeDetection),
    livePopupMemory: boolean("livePopupMemory")
      .notNull()
      .default(defaults.livePopupMemory),
    downloadPdfPrompt: boolean("downloadPdfPrompt")
      .notNull()
      .default(defaults.downloadPdfPrompt),
    aiReceiptAutoSettle: boolean("aiReceiptAutoSettle")
      .notNull()
      .default(defaults.aiReceiptAutoSettle),
    backgroundProductEnrichment: boolean("backgroundProductEnrichment")
      .notNull()
      .default(defaults.backgroundProductEnrichment),
    backgroundOrderFetch: boolean("backgroundOrderFetch")
      .notNull()
      .default(defaults.backgroundOrderFetch),
    backgroundDailyCap: integer("backgroundDailyCap")
      .notNull()
      .default(defaults.backgroundDailyCap),
    macSignInNotifications: boolean("macSignInNotifications")
      .notNull()
      .default(defaults.macSignInNotifications),
    approvedDomains: jsonb("approvedDomains")
      .$type<string[]>()
      .notNull()
      .default(sql`'["amazon.com", "wholefoodsmarket.com"]'::jsonb`),
    deniedDomains: jsonb("deniedDomains")
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    updatedAt: timestamp("updatedAt", { mode: "date" }).notNull().defaultNow(),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      name: fk("MemberBrowserCompanionSettings", "userId", getTableName(user)),
      columns: [table.userId],
      foreignColumns: [user.id],
    }).onDelete("cascade"),
    foreignKey({
      name: fk(
        "MemberBrowserCompanionSettings",
        "ledgerPartyId",
        getTableName(ledgerParty),
      ),
      columns: [table.ledgerPartyId],
      foreignColumns: [ledgerParty.id],
    }),
    uniqueIndex("MemberBrowserCompanionSettings_member_key").on(
      table.userId,
      table.ledgerPartyId,
    ),
    index("MemberBrowserCompanionSettings_ledgerPartyId_idx").on(
      table.ledgerPartyId,
    ),
    check(
      "MemberBrowserCompanionSettings_backgroundDailyCap_check",
      sql`${table.backgroundDailyCap} BETWEEN ${sql.raw(String(BROWSER_BACKGROUND_DAILY_CAP.min))} AND ${sql.raw(String(BROWSER_BACKGROUND_DAILY_CAP.max))}`,
    ),
    check(
      "MemberBrowserCompanionSettings_domains_check",
      sql`jsonb_typeof(${table.approvedDomains}) = 'array' AND jsonb_typeof(${table.deniedDomains}) = 'array'`,
    ),
  ],
);

/**
 * Ephemeral execution state of the background runner: claims, cooldowns and
 * sign-in holds. It copies no order or product data; whether a gap is closed
 * is always read from the canonical Purchase or Product.
 */
export const browserCaptureCoordination = pgTable(
  "BrowserCaptureCoordination",
  {
    id: pkUuid(),
    ledgerPartyId: uuid("ledgerPartyId").notNull().$type<LedgerPartyId>(),
    vendorAccountId: uuid("vendorAccountId").$type<VendorAccountId>(),
    targetKind: text("targetKind").notNull().$type<BrowserTaskKind>(),
    targetEntityId: uuid("targetEntityId").notNull(),
    targetKey: text("targetKey").notNull(),
    claimedByGrantId: uuid("claimedByGrantId"),
    claimExpiresAt: timestamp("claimExpiresAt", { mode: "date" }),
    /** When a browser last took this target; kept after release for the daily cap. */
    lastClaimedAt: timestamp("lastClaimedAt", { mode: "date" }),
    status: text("status")
      .notNull()
      .default("active")
      .$type<BrowserCoordinationStatus>(),
    reason: text("reason").$type<BrowserTaskFailureReason>(),
    notifiedAt: timestamp("notifiedAt", { mode: "date" }),
    cooldownUntil: timestamp("cooldownUntil", { mode: "date" }),
    attemptCount: integer("attemptCount").notNull().default(0),
    createdAt: timestamp("createdAt", { mode: "date" }).notNull().defaultNow(),
    updatedAt: timestamp("updatedAt", { mode: "date" }).notNull().defaultNow(),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      name: fk(
        "BrowserCaptureCoordination",
        "ledgerPartyId",
        getTableName(ledgerParty),
      ),
      columns: [table.ledgerPartyId],
      foreignColumns: [ledgerParty.id],
    }),
    foreignKey({
      name: fk(
        "BrowserCaptureCoordination",
        "vendorAccountId",
        getTableName(vendorAccount),
      ),
      columns: [table.vendorAccountId],
      foreignColumns: [vendorAccount.id],
    }),
    foreignKey({
      name: fk(
        "BrowserCaptureCoordination",
        "claimedByGrantId",
        "BrowserCompanionGrant",
      ),
      columns: [table.claimedByGrantId],
      foreignColumns: [browserCompanionGrant.id],
    }).onDelete("set null"),
    uniqueIndex("BrowserCaptureCoordination_target_key").on(
      table.ledgerPartyId,
      table.targetKind,
      table.targetKey,
    ),
    index("BrowserCaptureCoordination_vendorAccountId_idx").on(
      table.vendorAccountId,
    ),
    index("BrowserCaptureCoordination_claimedByGrantId_idx").on(
      table.claimedByGrantId,
    ),
    index("BrowserCaptureCoordination_needs_human_idx")
      .on(table.ledgerPartyId, table.vendorAccountId)
      .where(
        sql`${table.status} = ${sqlEnumConstant(browserCoordinationStatus, "needs_human")}`,
      ),
    check(
      "BrowserCaptureCoordination_targetKind_check",
      sql`${table.targetKind} IN (${sqlEnumList(browserTaskKind)})`,
    ),
    check(
      "BrowserCaptureCoordination_status_check",
      sql`${table.status} IN (${sqlEnumList(browserCoordinationStatus)})`,
    ),
    check(
      "BrowserCaptureCoordination_reason_check",
      sql`${table.reason} IS NULL OR ${table.reason} IN (${sqlEnumList(browserTaskFailureReason)})`,
    ),
  ],
);
