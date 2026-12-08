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
import { sql, getTableName } from "drizzle-orm";
import {
  type PgTableExtraConfigValue,
  bigint,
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
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    ledgerPartyId: uuid("ledgerPartyId").notNull().$type<LedgerPartyId>(),
    vendorAccountId: uuid("vendorAccountId").$type<EntityId<"vendorAccount">>(),
    kind: text("kind").notNull(),
    externalKey: text("externalKey").notNull(),
    checksum: text("checksum").notNull(),
    canonicalClaimId: uuid("canonicalClaimId"),
    firstRunId: uuid("firstRunId").notNull().$type<EntityId<"run">>(),
    lastRunId: uuid("lastRunId").notNull().$type<EntityId<"run">>(),
    createdAt: timestamp("createdAt", { mode: "date" }).notNull().defaultNow(),
    updatedAt: timestamp("updatedAt", { mode: "date" })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      name: [
        "ImportSourceClaim",
        "ledgerPartyId",
        getTableName(ledgerParty),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.ledgerPartyId],
      foreignColumns: [ledgerParty.id],
    }),
    foreignKey({
      name: [
        "ImportSourceClaim",
        "vendorAccountId",
        getTableName(vendorAccount),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.vendorAccountId],
      foreignColumns: [vendorAccount.id],
    }),
    foreignKey({
      name: [
        "ImportSourceClaim",
        "canonicalClaimId",
        getTableName(importSourceClaim),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.canonicalClaimId],
      foreignColumns: [importSourceClaim.id],
    }),
    foreignKey({
      name: ["ImportSourceClaim", "firstRunId", getTableName(run), "id", "fk"]
        .join("_")
        .slice(0, 63),
      columns: [table.firstRunId],
      foreignColumns: [run.id],
    }),
    foreignKey({
      name: ["ImportSourceClaim", "lastRunId", getTableName(run), "id", "fk"]
        .join("_")
        .slice(0, 63),
      columns: [table.lastRunId],
      foreignColumns: [run.id],
    }),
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
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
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
    foreignKey({
      name: [
        "SourceOrderObservation",
        "sourceClaimId",
        getTableName(importSourceClaim),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.sourceClaimId],
      foreignColumns: [importSourceClaim.id],
    }),
    foreignKey({
      name: [
        "SourceOrderObservation",
        "ledgerPartyId",
        getTableName(ledgerParty),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.ledgerPartyId],
      foreignColumns: [ledgerParty.id],
    }),
    foreignKey({
      name: [
        "SourceOrderObservation",
        "emailId",
        getTableName(email),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.emailId],
      foreignColumns: [email.id],
    }),
    foreignKey({
      name: [
        "SourceOrderObservation",
        "purchaseId",
        getTableName(purchase),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.purchaseId],
      foreignColumns: [purchase.id],
    }),
    foreignKey({
      name: [
        "SourceOrderObservation",
        "vendorId",
        getTableName(vendor),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.vendorId],
      foreignColumns: [vendor.id],
    }),
    foreignKey({
      name: ["SourceOrderObservation", "runId", getTableName(run), "id", "fk"]
        .join("_")
        .slice(0, 63),
      columns: [table.runId],
      foreignColumns: [run.id],
    }),
    foreignKey({
      name: [
        "SourceOrderObservation",
        "primaryDocumentImageId",
        getTableName(image),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.primaryDocumentImageId],
      foreignColumns: [image.id],
    }),
    foreignKey({
      name: [
        "SourceOrderObservation",
        "screenshotImageId",
        getTableName(image),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.screenshotImageId],
      foreignColumns: [image.id],
    }),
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
    index("SourceOrderObservation_email_idx").on(table.emailId),
    check(
      "SourceOrderObservation_checksum_check",
      sql`${table.checksum} ~ '^[a-f0-9]{64}$'`,
    ),
  ],
);

export const importSourceOrder = pgTable(
  "ImportSourceOrder",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    sourceClaimId: uuid("sourceClaimId").notNull(),
    orderKey: text("orderKey").notNull(),
    purchaseId: uuid("purchaseId").$type<PurchaseId>(),
    checksum: text("checksum").notNull(),
    outputFingerprint: text("outputFingerprint").notNull(),
    originalOrder: jsonb("originalOrder").$type<AcceptedSourceOrder>(),
    acceptedObservationId: uuid("acceptedObservationId"),
    createdAt: timestamp("createdAt", { mode: "date" }).notNull().defaultNow(),
    updatedAt: timestamp("updatedAt", { mode: "date" })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      name: [
        "ImportSourceOrder",
        "sourceClaimId",
        getTableName(importSourceClaim),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.sourceClaimId],
      foreignColumns: [importSourceClaim.id],
    }),
    foreignKey({
      name: [
        "ImportSourceOrder",
        "purchaseId",
        getTableName(purchase),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.purchaseId],
      foreignColumns: [purchase.id],
    }),
    foreignKey({
      name: [
        "ImportSourceOrder",
        "acceptedObservationId",
        getTableName(sourceOrderObservation),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.acceptedObservationId],
      foreignColumns: [sourceOrderObservation.id],
    }),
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
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    sourceOrderId: uuid("sourceOrderId").notNull(),
    lineIndex: integer("lineIndex").notNull(),
    expenseId: uuid("expenseId").$type<ExpenseId>(),
    productId: uuid("productId").$type<ProductId>(),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      name: [
        "ImportSourceProduct",
        "sourceOrderId",
        getTableName(importSourceOrder),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.sourceOrderId],
      foreignColumns: [importSourceOrder.id],
    }),
    foreignKey({
      name: [
        "ImportSourceProduct",
        "expenseId",
        getTableName(expense),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.expenseId],
      foreignColumns: [expense.id],
    }),
    foreignKey({
      name: [
        "ImportSourceProduct",
        "productId",
        getTableName(product),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.productId],
      foreignColumns: [product.id],
    }),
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
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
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
    createdAt: timestamp("createdAt", { mode: "date" }).notNull().defaultNow(),
    updatedAt: timestamp("updatedAt", { mode: "date" })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      name: [
        "PurchasePaymentEvidence",
        "purchaseId",
        getTableName(purchase),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.purchaseId],
      foreignColumns: [purchase.id],
    }),
    foreignKey({
      name: [
        "PurchasePaymentEvidence",
        "sourceClaimId",
        getTableName(importSourceClaim),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.sourceClaimId],
      foreignColumns: [importSourceClaim.id],
    }),
    foreignKey({
      name: [
        "PurchasePaymentEvidence",
        "orderObservationId",
        getTableName(sourceOrderObservation),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.orderObservationId],
      foreignColumns: [sourceOrderObservation.id],
    }),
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
  ],
);

export const importPreparedOrder = pgTable(
  "ImportPreparedOrder",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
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
    foreignKey({
      name: ["ImportPreparedOrder", "runId", getTableName(run), "id", "fk"]
        .join("_")
        .slice(0, 63),
      columns: [table.runId],
      foreignColumns: [run.id],
    }),
    foreignKey({
      name: [
        "ImportPreparedOrder",
        "vendorId",
        getTableName(vendor),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.vendorId],
      foreignColumns: [vendor.id],
    }),
    foreignKey({
      name: [
        "ImportPreparedOrder",
        "targetPurchaseId",
        getTableName(purchase),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.targetPurchaseId],
      foreignColumns: [purchase.id],
    }),
    foreignKey({
      name: [
        "ImportPreparedOrder",
        "primaryDocumentImageId",
        getTableName(image),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.primaryDocumentImageId],
      foreignColumns: [image.id],
    }),
    foreignKey({
      name: [
        "ImportPreparedOrder",
        "screenshotImageId",
        getTableName(image),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.screenshotImageId],
      foreignColumns: [image.id],
    }),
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
    check(
      "ImportPreparedOrder_source_kind_check",
      sql`${table.sourceKind} IN (${sqlEnumList(importSourceKind)})`,
    ),
  ],
);

export const importPreparedLine = pgTable(
  "ImportPreparedLine",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    preparedOrderId: uuid("preparedOrderId").notNull(),
    stableLineId: text("stableLineId").notNull(),
    position: integer("position").notNull(),
    line: jsonb("line").notNull(),
    identifiers: jsonb("identifiers").notNull().$type<Record<string, string>>(),
    candidates: jsonb("candidates").notNull(),
    createdAt: timestamp("createdAt", { mode: "date" }).notNull().defaultNow(),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      name: [
        "ImportPreparedLine",
        "preparedOrderId",
        getTableName(importPreparedOrder),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.preparedOrderId],
      foreignColumns: [importPreparedOrder.id],
    }),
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
