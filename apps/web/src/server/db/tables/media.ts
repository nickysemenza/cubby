import type { Entity } from "@cubby/schemas/entity-core";
import type { EntityId } from "@cubby/schemas/identifiers";
import type {
  DeviceId,
  ImageId,
  LedgerPartyId,
  ProductId,
} from "@cubby/schemas/identifiers";
import type { ImageCaptureLocation } from "@cubby/schemas/image-capture-fields";
import {
  imageDerivativePurpose,
  imageDerivativeStatus,
  type ImageDerivativePurpose,
  type ImageDerivativeStatus,
  type SubjectLiftMaskMetrics,
} from "@cubby/schemas/image-processing";
import {
  imageSightingMatchKind,
  imageSightingSourceType,
  type ImageSightingCamera,
} from "@cubby/schemas/image-sighting-fields";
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
import { z } from "zod";

import { baseTimestamps, pkUuid } from "~/server/db/schema-primitives";
/* oxlint-disable import/no-cycle -- Drizzle FK thunks between generated entity tables and hand-written tables */
import {
  device,
  image,
  imageProcessingJob,
  ledgerParty,
} from "~/server/generated/entity-table-definitions.gen";
/* oxlint-enable import/no-cycle */

import { entityIdentity } from "../entity-identity-schema";
import { sqlEnumConstant, sqlEnumList } from "../sql-enum";

const entityImageCoverMode = z.enum(["auto", "pinned", "none"]);
export type EntityImageCoverMode = z.infer<typeof entityImageCoverMode>;

const imageProcessingSubmissionJobDisposition = z.enum([
  "new",
  "reused",
  "running",
  "retry",
]);
const pngContentType = z.enum(["image/png"]);

export const imageSighting = pgTable(
  "ImageSighting",
  {
    id: pkUuid(),
    imageId: uuid("imageId").notNull().$type<EntityId<"image">>(),
    ledgerPartyId: uuid("ledgerPartyId").notNull().$type<LedgerPartyId>(),
    deviceId: uuid("deviceId").notNull().$type<DeviceId>(),
    assetKey: text("assetKey").notNull(),
    cloudIdentifier: text("cloudIdentifier"),
    localIdentifier: text("localIdentifier"),
    sourceType: text("sourceType", {
      enum: ["userLibrary", "cloudShared", "iTunesSynced"],
    }).notNull(),
    mediaSubtypes: text("mediaSubtypes")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    originalFilename: text("originalFilename"),
    pixelWidth: integer("pixelWidth"),
    pixelHeight: integer("pixelHeight"),
    hasAdjustments: boolean("hasAdjustments").notNull().default(false),
    capturedAt: timestamp("capturedAt", { mode: "date" }),
    capturedAtOffsetMinutes: integer("capturedAtOffsetMinutes"),
    addedAt: timestamp("addedAt", { mode: "date" }),
    location: jsonb("location").$type<ImageCaptureLocation | null>(),
    placeName: text("placeName"),
    camera: jsonb("camera").$type<ImageSightingCamera | null>(),
    matchKind: text("matchKind", {
      enum: ["import", "libraryMatch"],
    }).notNull(),
    hashDistance: integer("hashDistance"),
    aspectGate: boolean("aspectGate"),
    observedAt: timestamp("observedAt", { mode: "date" }).notNull(),
    ...baseTimestamps(),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      name: ["ImageSighting", "imageId", getTableName(image), "id", "fk"]
        .join("_")
        .slice(0, 63),
      columns: [table.imageId],
      foreignColumns: [image.id],
    }).onDelete("cascade"),
    foreignKey({
      name: [
        "ImageSighting",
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
      name: ["ImageSighting", "deviceId", getTableName(device), "id", "fk"]
        .join("_")
        .slice(0, 63),
      columns: [table.deviceId],
      foreignColumns: [device.id],
    }),
    uniqueIndex("ImageSighting_image_party_asset_key").on(
      table.imageId,
      table.ledgerPartyId,
      table.assetKey,
    ),
    index("ImageSighting_ledgerPartyId_idx").on(table.ledgerPartyId),
    index("ImageSighting_deviceId_idx").on(table.deviceId),
    check(
      "ImageSighting_sourceType_check",
      sql`${table.sourceType} IN (${sqlEnumList(imageSightingSourceType)})`,
    ),
    check(
      "ImageSighting_matchKind_check",
      sql`${table.matchKind} IN (${sqlEnumList(imageSightingMatchKind)})`,
    ),
  ],
);

export const imageDerivative = pgTable(
  "ImageDerivative",
  {
    id: pkUuid(),
    imageId: uuid("imageId").notNull().$type<ImageId>(),
    purpose: text("purpose").notNull().$type<ImageDerivativePurpose>(),
    status: text("status").notNull().$type<ImageDerivativeStatus>(),
    key: text("key").notNull(),
    sourceContentHash: text("sourceContentHash").notNull(),
    processorRevision: integer("processorRevision").notNull(),
    contentType: text("contentType"),
    sha256: text("sha256"),
    width: integer("width"),
    height: integer("height"),
    failureReason: text("failureReason"),
    maskMetrics: jsonb("maskMetrics").$type<SubjectLiftMaskMetrics>(),
    ...baseTimestamps(),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      name: ["ImageDerivative", "imageId", getTableName(image), "id", "fk"]
        .join("_")
        .slice(0, 63),
      columns: [table.imageId],
      foreignColumns: [image.id],
    }),
    uniqueIndex("ImageDerivative_image_purpose_source_revision_key").on(
      table.imageId,
      table.purpose,
      table.sourceContentHash,
      table.processorRevision,
    ),
    uniqueIndex("ImageDerivative_storage_key_key").on(table.key),
    index("ImageDerivative_status_idx").on(table.status),
    check(
      "ImageDerivative_purpose_check",
      sql`${table.purpose} IN (${sqlEnumList(imageDerivativePurpose)})`,
    ),
    check(
      "ImageDerivative_status_check",
      sql`${table.status} IN (${sqlEnumList(imageDerivativeStatus)})`,
    ),
    check(
      "ImageDerivative_ready_metadata_check",
      sql`${table.status} <> ${sqlEnumConstant(imageDerivativeStatus, "ready")} OR (${table.contentType} IS NOT NULL AND ${table.contentType} = ${sqlEnumConstant(pngContentType, "image/png")} AND ${table.sha256} IS NOT NULL AND ${table.width} IS NOT NULL AND ${table.width} > 0 AND ${table.height} IS NOT NULL AND ${table.height} > 0)`,
    ),
  ],
);

export const imageProcessingOrphan = pgTable(
  "ImageProcessingOrphan",
  {
    id: pkUuid(),
    key: text("key").notNull(),
    attemptId: uuid("attemptId"),
    reason: text("reason").notNull(),
    createdAt: timestamp("createdAt", { mode: "date" }).notNull().defaultNow(),
  },
  (table): PgTableExtraConfigValue[] => [
    uniqueIndex("ImageProcessingOrphan_key_key").on(table.key),
    index("ImageProcessingOrphan_createdAt_idx").on(table.createdAt),
  ],
);

export const imageProcessingEvent = pgTable(
  "ImageProcessingEvent",
  {
    id: pkUuid(),
    jobId: uuid("jobId").notNull().$type<EntityId<"imageJob">>(),
    eventKey: text("eventKey").notNull(),
    attempt: integer("attempt"),
    event: text("event").notNull(),
    level: text("level").notNull().default("info"),
    source: text("source").notNull().default("server"),
    details: jsonb("details").$type<unknown>(),
    occurredAt: timestamp("occurredAt", { mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      name: [
        "ImageProcessingEvent",
        "jobId",
        getTableName(imageProcessingJob),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.jobId],
      foreignColumns: [imageProcessingJob.id],
    }).onDelete("cascade"),
    uniqueIndex("ImageProcessingEvent_job_event_key").on(
      table.jobId,
      table.eventKey,
    ),
    index("ImageProcessingEvent_job_time_idx").on(
      table.jobId,
      table.occurredAt,
      table.id,
    ),
    index("ImageProcessingEvent_prune_idx")
      .on(table.occurredAt, table.id)
      .where(sql`${table.event} <> 'image.answer'`),
  ],
);

export const imageProcessingSubmission = pgTable(
  "ImageProcessingSubmission",
  {
    id: pkUuid(),
    publicId: text("publicId")
      .notNull()
      .default(sql`'IPS-' || upper(replace(gen_random_uuid()::text, '-', ''))`),
    createdAt: timestamp("createdAt", { mode: "date" }).notNull().defaultNow(),
  },
  (table): PgTableExtraConfigValue[] => [
    uniqueIndex("ImageProcessingSubmission_publicId_key").on(table.publicId),
  ],
);

export const imageProcessingSubmissionJob = pgTable(
  "ImageProcessingSubmissionJob",
  {
    id: pkUuid(),
    submissionId: uuid("submissionId").notNull(),
    jobId: uuid("jobId").notNull().$type<EntityId<"imageJob">>(),
    disposition: text("disposition").notNull(),
    baselineAttempts: integer("baselineAttempts").notNull(),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      name: [
        "ImageProcessingSubmissionJob",
        "submissionId",
        getTableName(imageProcessingSubmission),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.submissionId],
      foreignColumns: [imageProcessingSubmission.id],
    }).onDelete("cascade"),
    foreignKey({
      name: [
        "ImageProcessingSubmissionJob",
        "jobId",
        getTableName(imageProcessingJob),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.jobId],
      foreignColumns: [imageProcessingJob.id],
    }).onDelete("cascade"),
    uniqueIndex("ImageProcessingSubmissionJob_membership_key").on(
      table.submissionId,
      table.jobId,
    ),
    check(
      "ImageProcessingSubmissionJob_disposition_check",
      sql`${table.disposition} IN (${sqlEnumList(imageProcessingSubmissionJobDisposition, undefined, ",")})`,
    ),
    check(
      "ImageProcessingSubmissionJob_baseline_check",
      sql`${table.baselineAttempts} >= 0`,
    ),
  ],
);

/** Root-local cover curation preference: automatic, pinned to an eligible image, or explicit empty cover. */
export const entityImagePreference = pgTable(
  "EntityImagePreference",
  {
    id: pkUuid(),
    entityId: uuid("entityId").notNull(),
    entityKind: text("entityKind").$type<Entity>().notNull(),
    coverMode: text("coverMode", { enum: ["auto", "pinned", "none"] as const })
      .notNull()
      .default("auto")
      .$type<EntityImageCoverMode>(),
    coverImageId: uuid("coverImageId").$type<ImageId>(),
    ...baseTimestamps(),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      name: "EntityImagePreference_entity_fk",
      columns: [table.entityId, table.entityKind],
      foreignColumns: [entityIdentity.id, entityIdentity.kind],
    }).onDelete("cascade"),
    foreignKey({
      name: "EntityImagePreference_coverImageId_Image_id_fk",
      columns: [table.coverImageId],
      foreignColumns: [image.id],
    }).onDelete("cascade"),
    uniqueIndex("EntityImagePreference_entity_key").on(table.entityId),
    index("EntityImagePreference_coverImageId_idx").on(table.coverImageId),
    check(
      "EntityImagePreference_coverMode_check",
      sql`${table.coverMode} IN (${sqlEnumList(entityImageCoverMode)})`,
    ),
    check(
      "EntityImagePreference_pinned_image_check",
      sql`(${table.coverMode} = ${sqlEnumConstant(entityImageCoverMode, "pinned")} AND ${table.coverImageId} IS NOT NULL) OR (${table.coverMode} <> ${sqlEnumConstant(entityImageCoverMode, "pinned")} AND ${table.coverImageId} IS NULL)`,
    ),
  ],
);

/** Root-local display exclusion that never detaches the file from its owner. */
export const entityHiddenImage = pgTable(
  "EntityHiddenImage",
  {
    id: pkUuid(),
    entityId: uuid("entityId").notNull(),
    entityKind: text("entityKind").$type<Entity>().notNull(),
    imageId: uuid("imageId").notNull().$type<ImageId>(),
    createdAt: timestamp("createdAt", { mode: "date" }).notNull().defaultNow(),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      name: "EntityHiddenImage_entity_fk",
      columns: [table.entityId, table.entityKind],
      foreignColumns: [entityIdentity.id, entityIdentity.kind],
    }).onDelete("cascade"),
    foreignKey({
      name: "EntityHiddenImage_imageId_Image_id_fk",
      columns: [table.imageId],
      foreignColumns: [image.id],
    }).onDelete("cascade"),
    uniqueIndex("EntityHiddenImage_entity_image_key").on(
      table.entityId,
      table.imageId,
    ),
    index("EntityHiddenImage_image_idx").on(table.imageId),
  ],
);

/** Per-image subject association for multi-subject events (e.g. one Planting in a multi-plant GardenEntry, or one Recipe in a multi-dish Meal). */
export const imageSubject = pgTable(
  "ImageSubject",
  {
    id: pkUuid(),
    imageId: uuid("imageId").notNull().$type<ImageId>(),
    subjectEntityId: uuid("subjectEntityId").notNull(),
    subjectEntityKind: text("subjectEntityKind").$type<Entity>().notNull(),
    createdAt: timestamp("createdAt", { mode: "date" }).notNull().defaultNow(),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      name: "ImageSubject_imageId_Image_id_fk",
      columns: [table.imageId],
      foreignColumns: [image.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "ImageSubject_subject_fk",
      columns: [table.subjectEntityId, table.subjectEntityKind],
      foreignColumns: [entityIdentity.id, entityIdentity.kind],
    }).onDelete("cascade"),
    uniqueIndex("ImageSubject_image_subject_key").on(
      table.imageId,
      table.subjectEntityId,
    ),
    index("ImageSubject_subject_idx").on(
      table.subjectEntityId,
      table.subjectEntityKind,
    ),
  ],
);

export const productCoverLookupStatus = z.enum([
  "pending",
  "attached",
  "no_image",
  "failed",
  "cancelled",
]);
export type ProductCoverLookupStatus = z.infer<typeof productCoverLookupStatus>;

/**
 * One automatic catalog cover request per Product, captured with the create
 * that asked for it. The `product.cover-lookup` Pass owns the provider call,
 * staging and publication; this row owns the durable intent, its input
 * identity (catalog code and gallery fingerprint), bounded attempts and the
 * raw last failure.
 */
export const productCoverLookup = pgTable(
  "ProductCoverLookup",
  {
    productId: uuid("productId").primaryKey().$type<ProductId>(),
    /** Replaced on every new request, so a late attempt cannot settle it. */
    requestId: uuid("requestId")
      .notNull()
      .default(sql`gen_random_uuid()`),
    /** The Product's primary GTIN-14 when the request was captured. */
    gtin: text("gtin").notNull(),
    /** The provider-facing code (UPC or ISBN-13). */
    lookupCode: text("lookupCode").notNull(),
    /** The Product's gallery state when the request was captured. */
    galleryFingerprint: text("galleryFingerprint").notNull(),
    status: text("status")
      .notNull()
      .default("pending")
      .$type<ProductCoverLookupStatus>(),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: timestamp("nextAttemptAt", { mode: "date" }),
    lastError: text("lastError"),
    sourceUrl: text("sourceUrl"),
    imageId: uuid("imageId").$type<ImageId>(),
    requestedAt: timestamp("requestedAt", { mode: "date" })
      .notNull()
      .defaultNow(),
    completedAt: timestamp("completedAt", { mode: "date" }),
    updatedAt: timestamp("updatedAt", { mode: "date" })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      name: "ProductCoverLookup_productId_Entity_id_fk",
      columns: [table.productId],
      foreignColumns: [entityIdentity.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "ProductCoverLookup_imageId_Entity_id_fk",
      columns: [table.imageId],
      foreignColumns: [entityIdentity.id],
    }).onDelete("set null"),
    index("ProductCoverLookup_due_idx")
      .on(table.nextAttemptAt)
      .where(
        sql`${table.status} = ${sqlEnumConstant(productCoverLookupStatus, "pending")}`,
      ),
    check(
      "ProductCoverLookup_status_check",
      sql`${table.status} IN (${sqlEnumList(productCoverLookupStatus)})`,
    ),
    check("ProductCoverLookup_attempts_check", sql`${table.attempts} >= 0`),
  ],
);

/** One durable lookup for each Product's latest accepted evidence. */
export const productCatalogLookup = pgTable(
  "ProductCatalogLookup",
  {
    productId: uuid("productId").primaryKey().$type<ProductId>(),
    evidence: text("evidence").notNull(),
    requestId: uuid("requestId").notNull().defaultRandom(),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: timestamp("nextAttemptAt", { mode: "date" }).defaultNow(),
    requestedAt: timestamp("requestedAt", { mode: "date" })
      .notNull()
      .defaultNow(),
    attemptedAt: timestamp("attemptedAt", { mode: "date" }),
    outcome: jsonb("outcome"),
  },
  (t) => [
    foreignKey({
      name: "ProductCatalogLookup_productId_Entity_id_fk",
      columns: [t.productId],
      foreignColumns: [entityIdentity.id],
    }).onDelete("cascade"),
    index("ProductCatalogLookup_due_idx")
      .on(t.nextAttemptAt)
      .where(sql`${t.nextAttemptAt} is not null`),
  ],
);
