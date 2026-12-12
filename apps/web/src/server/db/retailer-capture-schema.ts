import type {
  LedgerPartyId,
  UserId,
  VendorAccountId,
  VendorId,
} from "@cubby/schemas/identifiers";
import {
  pageEvidenceKind,
  retailerIntakeKey,
  type RetailerIntakeKey,
  type HistorySummary,
  type PageEvidence,
} from "@cubby/schemas/retailer-intake";
import { getTableName, sql } from "drizzle-orm";
import {
  type PgTableExtraConfigValue,
  check,
  boolean,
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
import { sqlEnumList } from "~/server/db/sql-enum";
import {
  ledgerParty,
  vendorAccount,
} from "~/server/generated/entity-table-definitions.gen";
import { vendor } from "~/server/generated/identity-storage-tables.gen";

const fk = (column: string, target: string) =>
  ["RetailerCaptureGrant", column, target, "id", "fk"].join("_").slice(0, 63);

/**
 * A revocable capture credential anchored to the member’s source account.
 * Hosted receipts can resolve to a separate merchant account of that member.
 * Only the token’s SHA-256 is stored. The
 * binding is re-read on every capture, so a deleted or reassigned account
 * stops the grant without a separate revocation.
 */
export const retailerCaptureGrant = pgTable(
  "RetailerCaptureGrant",
  {
    id: pkUuid(),
    userId: text("userId").notNull().$type<UserId>(),
    ledgerPartyId: uuid("ledgerPartyId").notNull().$type<LedgerPartyId>(),
    vendorId: uuid("vendorId").notNull().$type<VendorId>(),
    vendorAccountId: uuid("vendorAccountId").notNull().$type<VendorAccountId>(),
    retailer: text("retailer").notNull().$type<RetailerIntakeKey>(),
    tokenHash: text("tokenHash").notNull(),
    createdAt: timestamp("createdAt", { mode: "date" }).notNull().defaultNow(),
    revokedAt: timestamp("revokedAt", { mode: "date" }),
    lastCaptureAt: timestamp("lastCaptureAt", { mode: "date" }),
    captureCount: integer("captureCount").notNull().default(0),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      name: fk("userId", getTableName(user)),
      columns: [table.userId],
      foreignColumns: [user.id],
    }).onDelete("cascade"),
    foreignKey({
      name: fk("ledgerPartyId", getTableName(ledgerParty)),
      columns: [table.ledgerPartyId],
      foreignColumns: [ledgerParty.id],
    }),
    foreignKey({
      name: fk("vendorId", getTableName(vendor)),
      columns: [table.vendorId],
      foreignColumns: [vendor.id],
    }),
    foreignKey({
      name: fk("vendorAccountId", getTableName(vendorAccount)),
      columns: [table.vendorAccountId],
      foreignColumns: [vendorAccount.id],
    }),
    uniqueIndex("RetailerCaptureGrant_tokenHash_key").on(table.tokenHash),
    // One live grant per member and account: issuing a new one revokes the old.
    uniqueIndex("RetailerCaptureGrant_live_account_key")
      .on(table.userId, table.vendorAccountId)
      .where(sql`${table.revokedAt} IS NULL`),
    index("RetailerCaptureGrant_userId_idx").on(table.userId),
    check(
      "RetailerCaptureGrant_retailer_check",
      sql`${table.retailer} IN (${sqlEnumList(retailerIntakeKey)})`,
    ),
    check(
      "RetailerCaptureGrant_tokenHash_check",
      sql`${table.tokenHash} ~ '^[a-f0-9]{64}$'`,
    ),
  ],
);

// List cards are discovery evidence only. A receipt may arrive before or
// after this row. Re-pairing preserves the original account via its grant.
export const retailerOrderSummary = pgTable(
  "RetailerOrderSummary",
  {
    externalKey: text("externalKey").primaryKey(),
    grantId: uuid("grantId")
      .notNull()
      .references(() => retailerCaptureGrant.id, { onDelete: "cascade" }),
    summary: jsonb("summary").$type<HistorySummary>().notNull(),
    needsReceipt: boolean("needsReceipt").notNull().default(true),
    observedAt: timestamp("observedAt", { mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (table) => [index("RetailerOrderSummary_grantId_idx").on(table.grantId)],
);

// Keep receipt evidence even when the ledger refuses a movement. The order
// lock serializes updates and a later receipt may omit an earlier return.
export const retailerTenderEvidence = pgTable(
  "RetailerTenderEvidence",
  {
    externalKey: text("externalKey").notNull(),
    grantId: uuid("grantId")
      .notNull()
      .references(() => retailerCaptureGrant.id),
    giftHold: text("giftHold"),
    refunds: jsonb("refunds").notNull().$type<
      {
        reference: string;
        amount: number;
        creditedAt: string;
        hold: string | null;
      }[]
    >(),
  },
  (t) => [uniqueIndex("RetailerTenderEvidence_order").on(t.externalKey)],
);

// What a retailer page printed about a known order: evidence only, never
// money or a record edit. One accepted row per order, kind and identity (ASIN,
// tracking number or event reference); a contradicting or unverifiable read
// is kept beside it with its hold code and never replaces it.
export const retailerPageEvidence = pgTable(
  "RetailerPageEvidence",
  {
    id: pkUuid(),
    externalKey: text("externalKey").notNull(),
    grantId: uuid("grantId")
      .notNull()
      .references(() => retailerCaptureGrant.id, { onDelete: "cascade" }),
    kind: text("kind").notNull().$type<PageEvidence["kind"]>(),
    identity: text("identity").notNull(),
    evidence: jsonb("evidence").$type<PageEvidence>().notNull(),
    hold: text("hold"),
    observedAt: timestamp("observedAt", { mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    uniqueIndex("RetailerPageEvidence_accepted_key")
      .on(t.externalKey, t.kind, t.identity)
      .where(sql`${t.hold} IS NULL`),
    index("RetailerPageEvidence_externalKey_idx").on(t.externalKey),
    index("RetailerPageEvidence_grantId_idx").on(t.grantId),
    check(
      "RetailerPageEvidence_kind_check",
      sql`${t.kind} IN (${sqlEnumList(pageEvidenceKind)})`,
    ),
  ],
);
