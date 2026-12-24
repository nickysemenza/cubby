import type { ProvenanceJson as KernelJson } from "@cubby/schemas/field-provenance";
import type { EntityId } from "@cubby/schemas/identifiers";
import type { ShipmentId } from "@cubby/schemas/identifiers";
import type { RetainedMailContent } from "@cubby/schemas/mailbox-research";
import {
  shipmentTrackingRegistrationStatus,
  type ShipmentTrackingRegistrationStatus,
  trackingApiProvider,
  type TrackingApiProvider,
} from "@cubby/schemas/parcel";
import {
  type ExtractedCaptureEvidence,
  type ShipmentEvidenceSource,
  type ShipmentObservationInput,
  shipmentTrackingLinkOutcome,
  type ShipmentTrackingLinkOutcome,
  shipmentTrackingLinkStatus,
  type ShipmentTrackingLinkStatus,
  shipmentTrackingPortalKind,
  type ShipmentTrackingPortalKind,
} from "@cubby/schemas/shipment-evidence";
import { sql, getTableName } from "drizzle-orm";
import {
  type PgTableExtraConfigValue,
  boolean,
  check,
  date,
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

import { pkUuid } from "~/server/db/schema-primitives";
import {
  email,
  expense,
  product,
  purchase,
  shipment,
  shopOrder,
} from "~/server/generated/entity-table-definitions.gen";

import { user } from "../auth.schema";
import { sqlEnumConstant, sqlEnumList } from "../sql-enum";

export const shipmentPackageObservation = pgTable(
  "ShipmentPackageObservation",
  {
    id: pkUuid(),
    scopeKey: text("scopeKey").notNull(),
    sourceKey: text("sourceKey").notNull(),
    packageKey: text("packageKey").notNull(),
    actorUserId: text("actorUserId"),
    values: jsonb("values").notNull().$type<KernelJson>(),
    manual: boolean("manual").notNull().default(false),
    createdAt: timestamp("createdAt", { mode: "date" }).notNull().defaultNow(),
  },
  (table): PgTableExtraConfigValue[] => [
    index("ShipmentPackageObservation_scope_idx").on(
      table.scopeKey,
      table.createdAt,
    ),
  ],
);

export const shipmentIdentityLock = pgTable(
  "ShipmentIdentityLock",
  {
    key: text("key").primaryKey(),
    revision: integer("revision").notNull().default(0),
  },
  (_table): PgTableExtraConfigValue[] => [],
);

export const shipmentSourceCapture = pgTable(
  "ShipmentSourceCapture",
  {
    id: pkUuid(),
    sourceKey: text("sourceKey").notNull(),
    checksum: text("checksum").notNull(),
    /** Legacy inline raw email content; new captures offload to `contentObjectKey` in R2. */
    originalContent: jsonb("originalContent").$type<RetainedMailContent>(),
    /** Content-addressed R2 key (`shipment-source-capture/<checksum>.json.gz`) for raw email captures. */
    contentObjectKey: text("contentObjectKey"),
    /** Compact `{ texts, links }` digest extracted from email captures so hot reads stay pure Postgres. */
    extractedEvidence:
      jsonb("extractedEvidence").$type<ExtractedCaptureEvidence>(),
    /** Normalized uppercase whitespace-stripped text + links indexed by `ShipmentSourceCapture_searchText_gin_idx`. */
    searchText: text("searchText"),
    source: jsonb("source").notNull().$type<ShipmentEvidenceSource>(),
    emailId: uuid("emailId").$type<EntityId<"email">>(),
    shopOrderId: uuid("shopOrderId").$type<EntityId<"shopOrder">>(),
    actorUserId: text("actorUserId").notNull(),
    createdAt: timestamp("createdAt", { mode: "date" }).notNull().defaultNow(),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      name: [
        "ShipmentSourceCapture",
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
        "ShipmentSourceCapture",
        "shopOrderId",
        getTableName(shopOrder),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.shopOrderId],
      foreignColumns: [shopOrder.id],
    }),
    index("ShipmentSourceCapture_shopOrder_idx").on(table.shopOrderId),
    index("ShipmentSourceCapture_email_idx")
      .on(table.emailId)
      .where(sql`${table.emailId} IS NOT NULL`),
    foreignKey({
      name: [
        "ShipmentSourceCapture",
        "actorUserId",
        getTableName(user),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.actorUserId],
      foreignColumns: [user.id],
    }),
    uniqueIndex("ShipmentSourceCapture_source_checksum_key").on(
      table.sourceKey,
      table.checksum,
    ),
    index("ShipmentSourceCapture_searchText_gin_idx")
      .using("gin", sql`${table.searchText} gin_trgm_ops`)
      .with({ fastupdate: "off" }),
    // Shrinks to 0 bytes once legacy rows have offloaded `originalContent` and populated `searchText`.
    index("ShipmentSourceCapture_pending_offload_idx")
      .on(table.createdAt, table.id)
      .where(
        sql`${table.originalContent} IS NOT NULL OR ${table.searchText} IS NULL`,
      ),
  ],
);

export const shipmentSourcePackage = pgTable(
  "ShipmentSourcePackage",
  {
    id: pkUuid(),
    shipmentId: uuid("shipmentId").notNull().$type<ShipmentId>(),
    sourceKey: text("sourceKey").notNull(),
    packageKey: text("packageKey").notNull(),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      name: [
        "ShipmentSourcePackage",
        "shipmentId",
        getTableName(shipment),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.shipmentId],
      foreignColumns: [shipment.id],
    }),
    uniqueIndex("ShipmentSourcePackage_source_package_key").on(
      table.sourceKey,
      table.packageKey,
    ),
    index("ShipmentSourcePackage_shipment_idx").on(table.shipmentId),
  ],
);

export const shipmentObservation = pgTable(
  "ShipmentObservation",
  {
    id: pkUuid(),
    shipmentId: uuid("shipmentId").notNull().$type<ShipmentId>(),
    sourceCaptureId: uuid("sourceCaptureId").notNull(),
    sourceKey: text("sourceKey").notNull(),
    sourcePackageId: uuid("sourcePackageId").notNull(),
    sourceEventKey: text("sourceEventKey"),
    occurrenceKey: text("occurrenceKey").notNull(),
    fingerprint: text("fingerprint").notNull(),
    memberReviewed: boolean("memberReviewed").notNull().default(false),
    event: jsonb("event").notNull().$type<ShipmentObservationInput>(),
    firstSeenAt: timestamp("firstSeenAt", { mode: "date" }).notNull(),
    lastSeenAt: timestamp("lastSeenAt", { mode: "date" }).notNull(),
    supersededById: uuid("supersededById"),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      name: [
        "ShipmentObservation",
        "shipmentId",
        getTableName(shipment),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.shipmentId],
      foreignColumns: [shipment.id],
    }),
    foreignKey({
      name: [
        "ShipmentObservation",
        "sourceCaptureId",
        getTableName(shipmentSourceCapture),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.sourceCaptureId],
      foreignColumns: [shipmentSourceCapture.id],
    }),
    foreignKey({
      name: [
        "ShipmentObservation",
        "sourcePackageId",
        getTableName(shipmentSourcePackage),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.sourcePackageId],
      foreignColumns: [shipmentSourcePackage.id],
    }),
    foreignKey({
      name: [
        "ShipmentObservation",
        "supersededById",
        getTableName(shipmentObservation),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.supersededById],
      foreignColumns: [shipmentObservation.id],
    }),
    index("ShipmentObservation_shipment_idx").on(table.shipmentId),
    index("ShipmentObservation_sourceCapture_live_idx")
      .on(table.sourceCaptureId)
      .where(sql`${table.supersededById} IS NULL`),
  ],
);

export const shipmentObservationCapture = pgTable(
  "ShipmentObservationCapture",
  {
    id: pkUuid(),
    observationId: uuid("observationId").notNull(),
    captureId: uuid("captureId").notNull(),
    firstSeenAt: timestamp("firstSeenAt", { mode: "date" }).notNull(),
    lastSeenAt: timestamp("lastSeenAt", { mode: "date" }).notNull(),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      name: [
        "ShipmentObservationCapture",
        "observationId",
        getTableName(shipmentObservation),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.observationId],
      foreignColumns: [shipmentObservation.id],
    }),
    foreignKey({
      name: [
        "ShipmentObservationCapture",
        "captureId",
        getTableName(shipmentSourceCapture),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.captureId],
      foreignColumns: [shipmentSourceCapture.id],
    }),
    uniqueIndex("ShipmentObservationCapture_observation_capture_key").on(
      table.observationId,
      table.captureId,
    ),
    index("ShipmentObservationCapture_capture_observation_idx").on(
      table.captureId,
      table.observationId,
    ),
  ],
);

/** Parcel-level product membership for split shipments. */
export const shipmentItem = pgTable(
  "ShipmentItem",
  {
    id: pkUuid(),
    shipmentId: uuid("shipmentId").notNull().$type<ShipmentId>(),
    productId: uuid("productId").notNull().$type<EntityId<"product">>(),
    expenseId: uuid("expenseId").$type<EntityId<"expense">>(),
    quantity: integer("quantity"),
    createdAt: timestamp("createdAt", { mode: "date" }).notNull().defaultNow(),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      name: "ShipmentItem_shipmentId_Shipment_id_fk",
      columns: [table.shipmentId],
      foreignColumns: [shipment.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "ShipmentItem_productId_Product_id_fk",
      columns: [table.productId],
      foreignColumns: [product.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "ShipmentItem_expenseId_Expense_id_fk",
      columns: [table.expenseId],
      foreignColumns: [expense.id],
    }).onDelete("set null"),
    uniqueIndex("ShipmentItem_shipment_product_key").on(
      table.shipmentId,
      table.productId,
    ),
  ],
);

/**
 * A public tracking page unwrapped from an Email link (Shopify order status,
 * Narvar, Malomo, Wonderment, AfterShip, Route, Cirro/GOFO, Swiship, OnTrac,
 * UniUni). Cubby re-fetches an active link on a decaying cadence until it
 * reports delivery, fails permanently or reaches `expiresAt`; each fetch that
 * reads parcel facts records `tracking_page` Shipment evidence.
 */
export const shipmentTrackingLink = pgTable(
  "ShipmentTrackingLink",
  {
    id: pkUuid(),
    emailId: uuid("emailId").$type<EntityId<"email">>(),
    shipmentId: uuid("shipmentId").$type<ShipmentId>(),
    purchaseId: uuid("purchaseId").$type<EntityId<"purchase">>(),
    /** The unwrapped public URL; secrets stay out of logs, not out of the row. */
    url: text("url").notNull(),
    portalKind: text("portalKind")
      .notNull()
      .$type<ShipmentTrackingPortalKind>(),
    status: text("status")
      .notNull()
      .default("active")
      .$type<ShipmentTrackingLinkStatus>(),
    nextCheckAt: timestamp("nextCheckAt", { mode: "date" }),
    attemptCount: integer("attemptCount").notNull().default(0),
    expiresAt: timestamp("expiresAt", { mode: "date" }).notNull(),
    lastCheckedAt: timestamp("lastCheckedAt", { mode: "date" }),
    lastOutcome: text("lastOutcome").$type<ShipmentTrackingLinkOutcome>(),
    lastError: text("lastError"),
    lastDurationMs: integer("lastDurationMs"),
    createdAt: timestamp("createdAt", { mode: "date" }).notNull().defaultNow(),
    updatedAt: timestamp("updatedAt", { mode: "date" }).notNull().defaultNow(),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      name: "ShipmentTrackingLink_emailId_Email_id_fk",
      columns: [table.emailId],
      foreignColumns: [email.id],
    }).onDelete("set null"),
    foreignKey({
      name: "ShipmentTrackingLink_shipmentId_Shipment_id_fk",
      columns: [table.shipmentId],
      foreignColumns: [shipment.id],
    }).onDelete("set null"),
    foreignKey({
      name: "ShipmentTrackingLink_purchaseId_Purchase_id_fk",
      columns: [table.purchaseId],
      foreignColumns: [purchase.id],
    }).onDelete("set null"),
    uniqueIndex("ShipmentTrackingLink_url_key").on(table.url),
    index("ShipmentTrackingLink_due_idx")
      .on(table.nextCheckAt)
      .where(
        sql`${table.status} = ${sqlEnumConstant(shipmentTrackingLinkStatus, "active")}`,
      ),
    index("ShipmentTrackingLink_emailId_idx").on(table.emailId),
    index("ShipmentTrackingLink_shipmentId_idx").on(table.shipmentId),
    index("ShipmentTrackingLink_purchaseId_idx").on(table.purchaseId),
    check(
      "ShipmentTrackingLink_status_check",
      sql`${table.status} IN (${sqlEnumList(shipmentTrackingLinkStatus)})`,
    ),
    check(
      "ShipmentTrackingLink_portalKind_check",
      sql`${table.portalKind} IN (${sqlEnumList(shipmentTrackingPortalKind)})`,
    ),
    check(
      "ShipmentTrackingLink_lastOutcome_check",
      sql`${table.lastOutcome} IS NULL OR ${table.lastOutcome} IN (${sqlEnumList(shipmentTrackingLinkOutcome)})`,
    ),
    check(
      "ShipmentTrackingLink_attemptCount_check",
      sql`${table.attemptCount} >= 0`,
    ),
  ],
);

/**
 * A Shipment's registration with a tracking API (Parcel): the account that
 * tracks it, the carrier code it was added under and what the last pull saw.
 * An active registration (`registered`, `synced_from_provider`) stands the
 * Shipment's public tracking-page polling down to fallback.
 */
export const shipmentTrackingRegistration = pgTable(
  "ShipmentTrackingRegistration",
  {
    id: pkUuid(),
    shipmentId: uuid("shipmentId").$type<ShipmentId>().notNull(),
    provider: text("provider").notNull().$type<TrackingApiProvider>(),
    /** The member whose provider account tracks it; null until one is chosen. */
    ledgerPartyId: uuid("ledgerPartyId"),
    carrierCode: text("carrierCode"),
    trackingNumber: text("trackingNumber"),
    status: text("status")
      .notNull()
      .default("pending")
      .$type<ShipmentTrackingRegistrationStatus>(),
    registeredAt: timestamp("registeredAt", { mode: "date" }),
    lastSyncedAt: timestamp("lastSyncedAt", { mode: "date" }),
    lastParcelStatusCode: integer("lastParcelStatusCode"),
    /** Parcel reported it completed with no scans; no delivery was recorded. */
    emptyDeliveredWarning: boolean("emptyDeliveredWarning")
      .notNull()
      .default(false),
    lastError: text("lastError"),
    attemptCount: integer("attemptCount").notNull().default(0),
    /**
     * The sync holding this row while its `add-delivery` call is in flight;
     * only that sync may settle it, and never over `registered` or
     * `synced_from_provider`. Null when no call is in flight.
     */
    claimToken: uuid("claimToken"),
    claimedAt: timestamp("claimedAt", { mode: "date" }),
    /**
     * The account connection (its key and session) this row was claimed or
     * synced under. A newer connection on the same member releases the row, and
     * an add settled under an older one never lands.
     */
    connectionGeneration: integer("connectionGeneration"),
    createdAt: timestamp("createdAt", { mode: "date" }).notNull().defaultNow(),
    updatedAt: timestamp("updatedAt", { mode: "date" }).notNull().defaultNow(),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      name: "ShipmentTrackingRegistration_shipmentId_Shipment_id_fk",
      columns: [table.shipmentId],
      foreignColumns: [shipment.id],
    }).onDelete("cascade"),
    uniqueIndex("ShipmentTrackingRegistration_shipment_provider_key").on(
      table.shipmentId,
      table.provider,
    ),
    index("ShipmentTrackingRegistration_provider_status_idx").on(
      table.provider,
      table.status,
    ),
    check(
      "ShipmentTrackingRegistration_provider_check",
      sql`${table.provider} IN (${sqlEnumList(trackingApiProvider)})`,
    ),
    check(
      "ShipmentTrackingRegistration_status_check",
      sql`${table.status} IN (${sqlEnumList(shipmentTrackingRegistrationStatus)})`,
    ),
    check(
      "ShipmentTrackingRegistration_attemptCount_check",
      sql`${table.attemptCount} >= 0`,
    ),
    check(
      "ShipmentTrackingRegistration_lastParcelStatusCode_check",
      sql`${table.lastParcelStatusCode} IS NULL OR ${table.lastParcelStatusCode} BETWEEN 0 AND 8`,
    ),
  ],
);

/**
 * Trigger-maintained reverse index from normalized tracking key to live Shipment.
 * Lets `shipment_identity_candidates()` narrow candidate Shipment IDs by btree
 * index before evaluating canonical `shipment_tracking_refs()` and
 * `shipment_identity_window()`. `carrierKey`, `firstDay`, and `lastDay` are
 * deprecated nullable columns retained for zero-downtime compatibility and are
 * never read.
 */
export const shipmentTrackingKey = pgTable(
  "ShipmentTrackingKey",
  {
    shipmentId: uuid("shipmentId").notNull().$type<ShipmentId>(),
    trackingKey: text("trackingKey").notNull(),
    carrierKey: text("carrierKey"),
    firstDay: date("firstDay", { mode: "string" }),
    lastDay: date("lastDay", { mode: "string" }),
  },
  (table): PgTableExtraConfigValue[] => [
    primaryKey({ columns: [table.shipmentId, table.trackingKey] }),
    foreignKey({
      name: "ShipmentTrackingKey_shipmentId_Shipment_id_fk",
      columns: [table.shipmentId],
      foreignColumns: [shipment.id],
    }).onDelete("cascade"),
    index("ShipmentTrackingKey_trackingKey_shipment_idx").on(
      table.trackingKey,
      table.shipmentId,
    ),
  ],
);
