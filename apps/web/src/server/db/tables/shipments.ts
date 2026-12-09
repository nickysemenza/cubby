import type { ProvenanceJson as KernelJson } from "@cubby/schemas/field-provenance";
import type { EntityId } from "@cubby/schemas/identifiers";
import type { ShipmentId } from "@cubby/schemas/identifiers";
import type { RetainedMailContent } from "@cubby/schemas/mailbox-research";
import {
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
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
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
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    sourceKey: text("sourceKey").notNull(),
    checksum: text("checksum").notNull(),
    originalContent: jsonb("originalContent").$type<RetainedMailContent>(),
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
    index("ShipmentSourceCapture_text_gin_idx")
      .using(
        "gin",
        sql`(upper(regexp_replace(coalesce(${table.originalContent}->>'bodyText', '') || ' ' || coalesce(${table.originalContent}->>'bodyHtml', '') || ' ' || coalesce(${table.source}->>'content', '') || ' ' || coalesce(${table.source}->>'url', ''), '[[:space:]]', '', 'g'))) gin_trgm_ops`,
      )
      .with({ fastupdate: "off" }),
  ],
);

export const shipmentSourcePackage = pgTable(
  "ShipmentSourcePackage",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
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
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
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
  ],
);

export const shipmentObservationCapture = pgTable(
  "ShipmentObservationCapture",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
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
  ],
);

/** Parcel-level product membership for split shipments. */
export const shipmentItem = pgTable(
  "ShipmentItem",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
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
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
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
