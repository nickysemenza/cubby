import { evidenceRoute, type EvidenceRoute } from "@cubby/schemas/data-sources";
import type { EntityId } from "@cubby/schemas/identifiers";
import type {
  ExpenseId,
  LedgerPartyId,
  ProductId,
  PurchaseId,
  VendorId,
} from "@cubby/schemas/identifiers";
import {
  importSourceKind,
  paymentTender,
  type AcceptedSourceOrder,
  type ImportExtractionOutcome,
  type SourceOrderObservationBindings,
} from "@cubby/schemas/purchase-import";
import { sql } from "drizzle-orm";
import {
  type PgTableExtraConfigValue,
  bigint,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

import { baseTimestamps, namedFk, pkUuid } from "~/server/db/schema-primitives";
import {
  email,
  expense,
  image,
  ledgerParty,
  product,
  purchase,
  run,
  vendor,
  vendorAccount,
} from "~/server/generated/entity-table-definitions.gen";

import { sqlEnumList } from "../sql-enum";

export const importSourceClaim = pgTable(
  "ImportSourceClaim",
  {
    id: pkUuid(),
    ledgerPartyId: uuid("ledgerPartyId").notNull().$type<LedgerPartyId>(),
    vendorAccountId: uuid("vendorAccountId").$type<EntityId<"vendorAccount">>(),
    kind: text("kind").notNull(),
    externalKey: text("externalKey").notNull(),
    checksum: text("checksum").notNull(),
    canonicalClaimId: uuid("canonicalClaimId"),
    firstRunId: uuid("firstRunId").notNull().$type<EntityId<"run">>(),
    lastRunId: uuid("lastRunId").notNull().$type<EntityId<"run">>(),
    ...baseTimestamps(),
  },
  (table): PgTableExtraConfigValue[] => [
    namedFk(table.ledgerPartyId, ledgerParty.id),
    namedFk(table.vendorAccountId, vendorAccount.id),
    namedFk(table.canonicalClaimId, importSourceClaim.id),
    namedFk(table.firstRunId, run.id),
    namedFk(table.lastRunId, run.id),
    uniqueIndex("ImportSourceClaim_source_key").on(
      table.ledgerPartyId,
      table.kind,
      table.externalKey,
    ),
    index("ImportSourceClaim_canonical_idx").on(table.canonicalClaimId),
    check(
      "ImportSourceClaim_kind_check",
      sql`${table.kind} IN (${sqlEnumList(importSourceKind)})`,
    ),
    check(
      "ImportSourceClaim_canonical_self_check",
      sql`${table.canonicalClaimId} IS NULL OR ${table.canonicalClaimId} <> ${table.id}`,
    ),
  ],
);

export const sourceOrderObservation = pgTable(
  "SourceOrderObservation",
  {
    id: pkUuid(),
    sourceClaimId: uuid("sourceClaimId"),
    orderScopeKey: text("orderScopeKey"),
    orderKey: text("orderKey").notNull(),
    ledgerPartyId: uuid("ledgerPartyId").$type<LedgerPartyId>(),
    emailId: uuid("emailId").$type<EntityId<"email">>(),
    sourceKind: text("sourceKind").notNull(),
    sourceExternalKey: text("sourceExternalKey").notNull().default(""),
    answerHash: text("answerHash"),
    purchaseId: uuid("purchaseId").$type<PurchaseId>(),
    vendorId: uuid("vendorId").notNull().$type<VendorId>(),
    runId: uuid("runId").$type<EntityId<"run">>(),
    checksum: text("checksum").notNull(),
    extraction: jsonb("extraction").notNull().$type<ImportExtractionOutcome>(),
    productBindings: jsonb("productBindings")
      .notNull()
      .$type<SourceOrderObservationBindings>(),
    primaryDocumentImageId: uuid("primaryDocumentImageId").$type<
      EntityId<"image">
    >(),
    screenshotImageId: uuid("screenshotImageId").$type<EntityId<"image">>(),
    contentFingerprint: text("contentFingerprint").notNull(),
    /**
     * How this evidence first reached Cubby, set by the entry point that took
     * it. Null means not recorded. Never part of the identity, checksum or
     * fingerprint.
     */
    route: text("route").$type<EvidenceRoute>(),
    /**
     * The kernel keys this observation is read by. A Vendor merge re-keys its
     * order scopes, so they are state rather than a function of the row.
     */
    factKeys: text("factKeys")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    createdAt: timestamp("createdAt", { mode: "date" }).notNull().defaultNow(),
  },
  (table): PgTableExtraConfigValue[] => [
    index("SourceOrderObservation_factKeys_idx")
      .using("gin", table.factKeys)
      .with({ fastupdate: false }),
    namedFk(table.sourceClaimId, importSourceClaim.id),
    namedFk(table.ledgerPartyId, ledgerParty.id),
    namedFk(table.emailId, email.id),
    namedFk(table.purchaseId, purchase.id),
    namedFk(table.vendorId, vendor.id),
    namedFk(table.runId, run.id),
    namedFk(table.primaryDocumentImageId, image.id),
    namedFk(table.screenshotImageId, image.id),
    uniqueIndex("SourceOrderObservation_content_key").on(
      table.sourceClaimId,
      table.orderKey,
      table.checksum,
      table.contentFingerprint,
      table.purchaseId,
    ),
    index("SourceOrderObservation_purchase_idx").on(table.purchaseId),
    uniqueIndex("SourceOrderObservation_source_content_key")
      .on(
        table.ledgerPartyId,
        table.sourceKind,
        table.sourceExternalKey,
        table.orderKey,
        table.checksum,
        table.contentFingerprint,
      )
      .where(sql`${table.purchaseId} IS NULL`),
    index("SourceOrderObservation_order_key_idx").on(table.orderKey),
    index("SourceOrderObservation_run_idx").on(table.runId),
    index("SourceOrderObservation_vendorId_idx")
      .on(table.vendorId)
      .where(sql`${table.vendorId} IS NOT NULL`),
    index("SourceOrderObservation_email_idx").on(table.emailId),
    index("SourceOrderObservation_primaryDocumentImageId_idx").on(
      table.primaryDocumentImageId,
    ),
    index("SourceOrderObservation_screenshotImageId_idx").on(
      table.screenshotImageId,
    ),
    check(
      "SourceOrderObservation_checksum_check",
      sql`${table.checksum} ~ '^[a-f0-9]{64}$'`,
    ),
    check(
      "SourceOrderObservation_route_check",
      sql`${table.route} IN (${sqlEnumList(evidenceRoute)})`,
    ),
  ],
);

export const importSourceOrder = pgTable(
  "ImportSourceOrder",
  {
    id: pkUuid(),
    sourceClaimId: uuid("sourceClaimId").notNull(),
    orderKey: text("orderKey").notNull(),
    purchaseId: uuid("purchaseId").$type<PurchaseId>(),
    checksum: text("checksum").notNull(),
    outputFingerprint: text("outputFingerprint").notNull(),
    originalOrder: jsonb("originalOrder").$type<AcceptedSourceOrder>(),
    acceptedObservationId: uuid("acceptedObservationId"),
    ...baseTimestamps(),
  },
  (table): PgTableExtraConfigValue[] => [
    namedFk(table.sourceClaimId, importSourceClaim.id),
    namedFk(table.purchaseId, purchase.id),
    namedFk(table.acceptedObservationId, sourceOrderObservation.id),
    uniqueIndex("ImportSourceOrder_source_order_key")
      .on(table.sourceClaimId, table.orderKey)
      .where(sql`${table.purchaseId} IS NOT NULL`),
    index("ImportSourceOrder_purchase_idx").on(table.purchaseId),
    index("ImportSourceOrder_acceptedObservation_idx").on(
      table.acceptedObservationId,
    ),
  ],
);

export const importSourceProduct = pgTable(
  "ImportSourceProduct",
  {
    id: pkUuid(),
    sourceOrderId: uuid("sourceOrderId").notNull(),
    lineIndex: integer("lineIndex").notNull(),
    expenseId: uuid("expenseId").$type<ExpenseId>(),
    productId: uuid("productId").$type<ProductId>(),
  },
  (table): PgTableExtraConfigValue[] => [
    namedFk(table.sourceOrderId, importSourceOrder.id),
    namedFk(table.expenseId, expense.id),
    namedFk(table.productId, product.id),
    uniqueIndex("ImportSourceProduct_sourceOrder_line_key").on(
      table.sourceOrderId,
      table.lineIndex,
    ),
    index("ImportSourceProduct_product_idx").on(table.productId),
    check("ImportSourceProduct_lineIndex_check", sql`${table.lineIndex} >= 0`),
  ],
);

export const purchasePaymentEvidence = pgTable(
  "PurchasePaymentEvidence",
  {
    id: pkUuid(),
    purchaseId: uuid("purchaseId").$type<PurchaseId>(),
    sourceClaimId: uuid("sourceClaimId"),
    orderObservationId: uuid("orderObservationId"),
    amountMinor: bigint("amountMinor", { mode: "bigint" }).notNull(),
    chargedAt: timestamp("chargedAt", { mode: "date" }),
    cardLastFour: text("cardLastFour"),
    tender: text("tender", { enum: ["card", "stored_value", "unknown"] })
      .notNull()
      .default("unknown"),
    description: text("description"),
    evidenceIndex: integer("evidenceIndex").notNull(),
    ...baseTimestamps(),
  },
  (table): PgTableExtraConfigValue[] => [
    namedFk(table.purchaseId, purchase.id),
    namedFk(table.sourceClaimId, importSourceClaim.id),
    namedFk(table.orderObservationId, sourceOrderObservation.id),
    uniqueIndex("PurchasePaymentEvidence_source_purchase_index_key").on(
      table.sourceClaimId,
      table.purchaseId,
      table.evidenceIndex,
    ),
    index("PurchasePaymentEvidence_purchase_idx").on(table.purchaseId),
    uniqueIndex("PurchasePaymentEvidence_observation_index_key").on(
      table.orderObservationId,
      table.evidenceIndex,
    ),
    index("PurchasePaymentEvidence_charged_day_amount_idx").on(
      sql`(${table.chargedAt}::date)`,
      table.amountMinor,
    ),
    check(
      "PurchasePaymentEvidence_amount_minor_range_check",
      sql`abs(${table.amountMinor}) <= 100000000000000`,
    ),
    check(
      "PurchasePaymentEvidence_tender_check",
      sql`${table.tender} IN (${sqlEnumList(paymentTender)})`,
    ),
    check(
      "PurchasePaymentEvidence_owner_check",
      sql`num_nonnulls(${table.purchaseId}, ${table.sourceClaimId}, ${table.orderObservationId}) >= 1`,
    ),
  ],
);

export const importPreparedOrder = pgTable(
  "ImportPreparedOrder",
  {
    id: pkUuid(),
    runId: uuid("runId").notNull().$type<EntityId<"run">>(),
    vendorId: uuid("vendorId").$type<VendorId>(),
    targetPurchaseId: uuid("targetPurchaseId").$type<PurchaseId>(),
    prepareOperationId: text("prepareOperationId").notNull(),
    itemOperationId: text("itemOperationId").notNull(),
    stableOrderId: text("stableOrderId").notNull(),
    sourceKind: text("sourceKind").notNull(),
    sourceExternalKey: text("sourceExternalKey").notNull(),
    sourceChecksum: text("sourceChecksum").notNull(),
    evidenceChecksum: text("evidenceChecksum").notNull(),
    extractionRevision: text("extractionRevision").notNull(),
    extraction: jsonb("extraction").notNull(),
    primaryDocumentImageId: uuid("primaryDocumentImageId").$type<
      EntityId<"image">
    >(),
    screenshotImageId: uuid("screenshotImageId").$type<EntityId<"image">>(),
    targetFingerprint: text("targetFingerprint").notNull(),
    evidenceFingerprint: text("evidenceFingerprint").notNull(),
    createdAt: timestamp("createdAt", { mode: "date" }).notNull().defaultNow(),
  },
  (table): PgTableExtraConfigValue[] => [
    namedFk(table.runId, run.id),
    namedFk(table.vendorId, vendor.id),
    namedFk(table.targetPurchaseId, purchase.id),
    namedFk(table.primaryDocumentImageId, image.id),
    namedFk(table.screenshotImageId, image.id),
    uniqueIndex("ImportPreparedOrder_run_item_operation_key").on(
      table.runId,
      table.itemOperationId,
    ),
    uniqueIndex("ImportPreparedOrder_run_stable_order_key").on(
      table.runId,
      table.stableOrderId,
    ),
    index("ImportPreparedOrder_prepare_operation_idx").on(
      table.runId,
      table.prepareOperationId,
    ),
    index("ImportPreparedOrder_primaryDocumentImageId_idx").on(
      table.primaryDocumentImageId,
    ),
    index("ImportPreparedOrder_screenshotImageId_idx").on(
      table.screenshotImageId,
    ),
    check(
      "ImportPreparedOrder_source_kind_check",
      sql`${table.sourceKind} IN (${sqlEnumList(importSourceKind)})`,
    ),
  ],
);

export const importPreparedLine = pgTable(
  "ImportPreparedLine",
  {
    id: pkUuid(),
    preparedOrderId: uuid("preparedOrderId").notNull(),
    stableLineId: text("stableLineId").notNull(),
    position: integer("position").notNull(),
    line: jsonb("line").notNull(),
    identifiers: jsonb("identifiers").notNull().$type<Record<string, string>>(),
    candidates: jsonb("candidates").notNull(),
    createdAt: timestamp("createdAt", { mode: "date" }).notNull().defaultNow(),
  },
  (table): PgTableExtraConfigValue[] => [
    namedFk(table.preparedOrderId, importPreparedOrder.id),
    uniqueIndex("ImportPreparedLine_order_stable_line_key").on(
      table.preparedOrderId,
      table.stableLineId,
    ),
    uniqueIndex("ImportPreparedLine_order_position_key").on(
      table.preparedOrderId,
      table.position,
    ),
  ],
);
