export {
  messageIntakeReceipt,
  observabilitySnapshot,
  parcelSyncReceipt,
  shopSyncWindowReceipt,
} from "./observability-schema";
export {
  derivedDirtyTarget,
  derivedDrain,
  derivedWriteReceipt,
  derivedWriteReceiptSettlement,
  derivedWriteReceiptTarget,
} from "./derived-write-schema";
export { qualitySnapshot } from "./quality-snapshot-schema";
export {
  emailPurchaseLink,
  emailTrackingRef,
} from "./tables/email-projections";
export {
  expenseContribution,
  expenseShare,
} from "./tables/expense-projections";
export {
  browserAgentCommand,
  browserCompanionGrant,
  browserMediaReservation,
  browserOrderLocator,
  browserProductEvidence,
  browserRepairProposal,
} from "./browser-companion-schema";
export {
  answer,
  decision,
  decisionCurrentState,
} from "./tables/field-provenance";
export { needsYouQuestion } from "./tables/needs-you";
export { projectReportDraft } from "./tables/project-report";
export { utilityBill, utilityDay } from "./tables/utility";
export { color } from "./tables/color";
export { standingRule } from "./tables/standing-rules";
import { type AiAnalysisRuntime } from "@cubby/schemas/ai";
import {
  aiAnalysisEntityKind,
  type AiAnalysisEntityKind,
} from "@cubby/schemas/ai-analysis-fields";
import type { AuditEntityKind, AuditFieldChange } from "@cubby/schemas/audit";
import type { Amount } from "@cubby/schemas/codec";
import {
  auditChannelSchema,
  writeSourceSchema,
  type AuditChannel,
  type WriteSource,
} from "@cubby/schemas/context";
import { dataExceptionReason } from "@cubby/schemas/data-quality-shape";
import {
  type EntityAttachmentRole,
  entityAttachmentRoleValues,
  entityAttachmentStorage,
} from "@cubby/schemas/entity-attachment";
import { entitySchema, type Entity } from "@cubby/schemas/entity-core";
import type { EntityLinkKind } from "@cubby/schemas/entity-link-catalog";
import type {
  AuditProvenance,
  ProvenanceJson,
} from "@cubby/schemas/field-provenance";
import type {
  EntityId,
  DeviceId,
  ExpenseId,
  RunId,
  LedgerTransferId,
  UserId,
} from "@cubby/schemas/identifiers";
import { productImagePurpose } from "@cubby/schemas/image-summary";
import type { LedgerSourceClaimNormalizedEvidence } from "@cubby/schemas/ledger-transfer-fields";
import type { PurchaseDocumentKind } from "@cubby/schemas/purchase";
import {
  purchaseDocumentKind,
  purchaseDocumentKindValues,
} from "@cubby/schemas/purchase-fields";
import {
  embeddableEntities,
  embeddableEntitySchema,
  type SearchableEntity,
  type SearchPlacementSummary,
} from "@cubby/schemas/search";
import {
  fuzzyExcludedEntityKinds,
  searchableEntitySchema,
} from "@cubby/schemas/search-types";
import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  customType,
  doublePrecision,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  pgView,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { z } from "zod";

import { entityIdentity } from "~/server/db/entity-identity-schema";
import {
  device,
  email,
  expense,
  image,
  ledgerTransfer,
  location,
  run,
} from "~/server/generated/entity-table-definitions.gen";

import {
  account,
  apikey,
  jwks,
  oauthAccessToken,
  oauthClient,
  oauthClientAssertion,
  oauthClientResource,
  oauthConsent,
  oauthRefreshToken,
  oauthResource,
  passkey,
  session,
  user,
  verification,
} from "./auth.schema";
import {
  entityLinkKindCheckSql,
  entityLinkNoSelfCheckSql,
  entityLinkQuantityCheckSql,
} from "./entity-link-schema";
import { sqlEnumConstant, sqlEnumList } from "./sql-enum";

export type { Amount };

const attachmentRoleSchema = z.enum(entityAttachmentRoleValues);

// `tsvector` is maintained by the search-document projection, rather than a
// generated column, because each document has field-specific weights.
const pgTsVector = customType<{
  data: string;
  driverData: string;
}>({
  dataType() {
    return "tsvector";
  },
});

export {
  account,
  apikey,
  jwks,
  oauthAccessToken,
  oauthClient,
  oauthClientAssertion,
  oauthClientResource,
  oauthConsent,
  oauthRefreshToken,
  oauthResource,
  passkey,
  session,
  user,
  verification,
};

import {
  baseTimestamps,
  softDeletedAt,
  pkUuid,
  entityRef,
  entityRefFk,
} from "~/server/db/schema-primitives";

export {
  entityIdentity,
  entityKindCount,
  entityKindCountDelta,
} from "~/server/db/entity-identity-schema";
// Entity tables + relations are generated from their declarations
// (`packages/schemas/src/entity-definitions/*.entity.ts`, `storage`).
export * from "~/server/generated/entity-table-definitions.gen";
export * from "./tables/ai-usage";
export * from "./tables/coaching";
export * from "./tables/health";
export * from "./tables/device";
export * from "./tables/finance";
export * from "./tables/food";
export * from "./tables/imports";
export * from "./tables/mail";
export * from "./tables/media";
export * from "./tables/outings";
export * from "./tables/product-experiences";
export * from "./tables/runs";
export * from "./tables/shipments";
export {
  inventoryStockCare,
  inventoryTagTask,
} from "./tables/inventory-shelf-care";
export { inventoryShelfWriteReceipt } from "./tables/inventory-shelf-write";
export { productFit, productUse } from "./tables/wardrobe";

/**
 * Materialized UPC-provider answers, keyed by the stable barcode rather than a
 * Product. A product can gain or lose an empty field without invalidating the
 * provider's answer; proposal membership is re-evaluated from this cache.
 *
 * `status=ready` includes a provider miss (`name` null): it is a successfully
 * checked UPC with no useful fields, not an outage. Provider outages deliberately do not
 * overwrite a previous answer, so callers can distinguish stale data from an
 * unavailable provider.
 */
export const upcLookupCache = pgTable(
  "UpcLookupCache",
  {
    upc: text("upc").primaryKey(),
    /** Null on a checked miss; `manual` rows (hand-entered) are never refreshed. */
    name: text("name"),
    manufacturer: text("manufacturer"),
    brand: text("brand"),
    category: text("category"),
    description: text("description"),
    priceDollars: doublePrecision("priceDollars"),
    imageUrl: text("imageUrl"),
    /** `manual` | `upcitemdb`; see UPC_SOURCE_NAMES. */
    source: text("source").notNull().default("upcitemdb"),
    status: text("status").notNull().default("ready"),
    fetchedAt: timestamp("fetchedAt", { mode: "date" }).notNull(),
  },
  (table) => [index("UpcLookupCache_status_idx").on(table.status)],
);

/**
 * Rebuildable, denormalized search projection. It is deliberately not an
 * authority for entity data: mutation side-effects refresh rows from the
 * source tables, and a full backfill can recreate it at any time.
 */
export const searchDocument = pgTable(
  "SearchDocument",
  {
    id: pkUuid(),
    ...entityRef<SearchableEntity>({ nullable: false }),
    title: text("title").notNull(),
    subtitle: text("subtitle"),
    typeHint: text("typeHint"),
    aliases: text("aliases")
      .array()
      .notNull()
      .default(sql`ARRAY[]::text[]`),
    keywords: text("keywords")
      .array()
      .notNull()
      .default(sql`ARRAY[]::text[]`),
    body: text("body").notNull(),
    imageText: text("imageText").notNull().default(""),
    normalizedText: text("normalizedText").notNull(),
    searchVector: pgTsVector("searchVector").notNull(),
    /** Stored prefix tsvector of `aliases || keywords` (NULL on >1,024 distinct prefixes overflow or before backfill). */
    namePrefixVector: pgTsVector("namePrefixVector"),
    /** Kind-tagged words of the names (`search-tags.ts`); NULL only on tombstones older than the column. */
    nameTags: pgTsVector("nameTags"),
    /** Kind-tagged words found only in the subtitle, body or photo captions. */
    noteTags: pgTsVector("noteTags"),
    /** Owning Product id for product-family grouping, projected at write time. */
    groupProductId: uuid("groupProductId"),
    /** Product-family role ("anchor" or "activity"), projected at write time. */
    groupRole: text("groupRole"),
    /** Record emoji mark cached at projection time. */
    emoji: text("emoji"),
    /** Preferred display-image R2 object key or URL cached at projection time. */
    coverImageKey: text("coverImageKey"),
    /** Short human context strings (placement path, on-hand count, location path). */
    facts: text("facts")
      .array()
      .notNull()
      .default(sql`ARRAY[]::text[]`),
    /** Pre-projected entity summary searchFacts (NULL until projected). */
    fieldFacts: jsonb("fieldFacts").$type<Record<string, unknown>>(),
    /** Pre-projected Product placement summary (counts and top location paths). */
    placementSummary: jsonb("placementSummary").$type<SearchPlacementSummary>(),
    sourceHash: text("sourceHash").notNull(),
    /** Hash of the current document's embedding prompt (model + dims + title/body/imageText). */
    embeddingTextHash: text("embeddingTextHash"),
    /** Hash of the vector last upserted to Vectorize for this document. */
    embeddedTextHash: text("embeddedTextHash"),
    /** When this document's vector was last upserted to Vectorize; cleared once removed. */
    embeddedAt: timestamp("embeddedAt", { mode: "date" }),
    ...baseTimestamps(),
    ...softDeletedAt(),
  },
  (table) => [
    // A rebuildable projection of one live identity (ADR 0006).
    entityRefFk("SearchDocument_entity_fk", table),
    // Full (non-partial) so the FK's RI trigger can use it on Entity deletes.
    index("SearchDocument_entity_fk_idx").on(table.entityId, table.entityKind),
    uniqueIndex("SearchDocument_live_entity_key")
      .on(table.entityKind, table.entityId)
      .where(sql`${table.deletedAt} IS NULL`),
    index("SearchDocument_title_active_idx")
      .using("btree", sql`lower(${table.title}) text_pattern_ops`)
      .where(sql`${table.deletedAt} IS NULL`),
    index("SearchDocument_vector_gin_idx")
      .using("gin", table.searchVector)
      .where(sql`${table.deletedAt} IS NULL`),
    index("SearchDocument_name_prefix_gin_idx")
      .using("gin", table.namePrefixVector)
      .where(sql`${table.deletedAt} IS NULL`),
    index("SearchDocument_name_prefix_overflow_idx")
      .on(table.id)
      .where(
        sql`${table.deletedAt} IS NULL AND ${table.namePrefixVector} IS NULL`,
      ),
    // Full (non-partial): PostgreSQL never intersects two indexes that share a
    // partial condition, and a search of several words intersects these.
    index("SearchDocument_name_tags_gin_idx").using("gin", table.nameTags),
    index("SearchDocument_note_tags_gin_idx").using("gin", table.noteTags),
    index("SearchDocument_normalized_gist_idx")
      .using("gist", sql`${table.normalizedText} gist_trgm_ops`)
      .where(
        sql`${table.deletedAt} IS NULL AND ${table.entityKind} NOT IN (${sqlEnumList(searchableEntitySchema, fuzzyExcludedEntityKinds)})`,
      ),
    index("SearchDocument_embedding_pending_idx")
      .on(table.updatedAt.desc(), table.id)
      .where(
        sql`${table.deletedAt} IS NULL AND ${table.entityKind} IN (${sqlEnumList(embeddableEntitySchema, embeddableEntities)}) AND (${table.embeddedTextHash} IS NULL OR (${table.embeddingTextHash} IS NOT NULL AND ${table.embeddedTextHash} <> ${table.embeddingTextHash}))`,
      ),
    index("SearchDocument_vector_cleanup_idx")
      .on(table.id)
      .where(
        sql`${table.deletedAt} IS NOT NULL AND ${table.embeddedAt} IS NOT NULL`,
      ),
    index("SearchDocument_group_product_idx")
      .on(table.groupProductId)
      .where(
        sql`${table.deletedAt} IS NULL AND ${table.groupProductId} IS NOT NULL`,
      ),
  ],
);

/**
 * A member's "this gap does not apply" for one data-quality check on one
 * entity (ADR 0006). The waiver holds until the member clears it; evidence
 * changes never reopen it.
 */
export const dataExceptionRecord = pgTable(
  "DataException",
  {
    id: pkUuid(),
    ...entityRef<string>({ nullable: false }),
    check: text("check").notNull(),
    reason: text("reason").notNull(),
    note: text("note").notNull(),
    ...baseTimestamps(),
  },
  (table) => [
    uniqueIndex("DataException_entity_check_key").on(
      table.entityId,
      table.check,
    ),
    entityRefFk("DataException_entity_fk", table),
    check(
      "DataException_reason_check",
      sql`${table.reason} IN (${sql.join(
        dataExceptionReason.options.map((reason) =>
          sqlEnumConstant(dataExceptionReason, reason),
        ),
        sql`, `,
      )})`,
    ),
  ],
);

/**
 * Every direct file association, for every entity (ADR 0006). Replaces the
 * per-entity gallery joins and the cookbook cover / vendor logo columns.
 *
 * `role` follows the subject kind's declared image storage: gallery entities
 * hold `attachment` rows, a cookbook one `cover`, a vendor one `logo`.
 * Every Product row carries a `purpose` and no other kind does;
 * `documentKind` is Purchase-only. CHECKs on the stored `entityKind` enforce
 * both.
 *
 * Detach soft-deletes. Upload idempotency lives here rather than on `Image`,
 * so a key reuses a file only while that exact association is active.
 */
// Table modules import each other; resolve targets only when Drizzle evaluates the foreign key.
const attachmentTargets = () => ({ image });

export const entityAttachment = pgTable(
  entityAttachmentStorage.table,
  {
    id: pkUuid(),
    entityId: uuid(entityAttachmentStorage.owner.column).notNull(),
    entityKind: text(entityAttachmentStorage.owner.kindColumn)
      .$type<Entity>()
      .notNull(),
    imageId: uuid(entityAttachmentStorage.image.column)
      .$type<EntityId<typeof entityAttachmentStorage.image.targetEntity>>()
      .notNull()
      .references(
        () =>
          attachmentTargets()[entityAttachmentStorage.image.targetEntity][
            entityAttachmentStorage.image.targetColumn
          ],
        { name: "EntityAttachment_imageId_Image_id_fk" },
      ),
    role: text("role", { enum: entityAttachmentRoleValues })
      .notNull()
      .default("attachment")
      .$type<EntityAttachmentRole>(),
    // Display order; ties (a promoted cover also sits at 0) break on
    // createdAt, then id.
    sortOrder: integer("sortOrder").notNull().default(0),
    purpose: text("purpose", { enum: ["item", "packaging", "label"] as const }),
    documentKind: text("documentKind", {
      enum: purchaseDocumentKindValues,
    }).$type<PurchaseDocumentKind>(),
    idempotencyKey: text("idempotencyKey"),
    ...baseTimestamps(),
    ...softDeletedAt(),
  },
  (table) => [
    foreignKey({
      name: entityAttachmentStorage.owner.foreignKey,
      columns: [table.entityId, table.entityKind],
      foreignColumns: [
        entityIdentity[entityAttachmentStorage.owner.targetId],
        entityIdentity[entityAttachmentStorage.owner.targetKind],
      ],
    }),
    uniqueIndex("EntityAttachment_entity_image_key")
      .on(table.entityId, table.imageId)
      .where(sql`${table.deletedAt} IS NULL`),
    uniqueIndex("EntityAttachment_entity_singular_role_key")
      .on(table.entityId, table.role)
      .where(
        sql`${table.role} IN (${sqlEnumConstant(attachmentRoleSchema, "cover")}, ${sqlEnumConstant(attachmentRoleSchema, "logo")}) AND ${table.deletedAt} IS NULL`,
      ),
    uniqueIndex("EntityAttachment_entity_idempotency_key")
      .on(table.entityId, table.idempotencyKey)
      .where(
        sql`${table.idempotencyKey} IS NOT NULL AND ${table.deletedAt} IS NULL`,
      ),
    index("EntityAttachment_entity_order_idx").on(
      table.entityId,
      table.sortOrder,
    ),
    index("EntityAttachment_imageId_idx").on(table.imageId),
    check(
      "EntityAttachment_role_check",
      sql`${table.role} IN (${sql.join(
        entityAttachmentRoleValues.map((role) =>
          sqlEnumConstant(attachmentRoleSchema, role),
        ),
        sql`, `,
      )})`,
    ),
    check(
      "EntityAttachment_purpose_check",
      sql`${table.purpose} IS NULL OR ${table.purpose} IN (${sql.join(
        productImagePurpose.options.map((purpose) =>
          sqlEnumConstant(productImagePurpose, purpose),
        ),
        sql`, `,
      )})`,
    ),
    check(
      "EntityAttachment_purpose_kind_check",
      sql`(${table.purpose} IS NOT NULL) = (${table.entityKind} = ${sqlEnumConstant(entitySchema, "product")})`,
    ),
    check(
      "EntityAttachment_documentKind_kind_check",
      sql`${table.documentKind} IS NULL OR ${table.entityKind} = ${sqlEnumConstant(entitySchema, "purchase")}`,
    ),
    check(
      "EntityAttachment_documentKind_value_check",
      sql`${table.documentKind} IS NULL OR ${table.documentKind} IN (${sql.join(
        purchaseDocumentKindValues.map((kind) =>
          sqlEnumConstant(purchaseDocumentKind, kind),
        ),
        sql`, `,
      )})`,
    ),
  ],
);

/** A cultivar or species the household sows or buys as a transplant. */
/**
 * Every many-to-many relationship between two entities (ADR 0007): a kit's
 * components, an order's products, a project's tools, a garden entry's
 * plantings, a wish's candidates, and task/project dependencies. Kinds and
 * their endpoint kinds are declared once in `@cubby/schemas/entity-link-catalog`;
 * the CHECKs below are rendered from that map (`entity-link-schema.ts`), and
 * the derived-DDL trigger refuses a live link to a deleted entity.
 *
 * `from` is the owning side (the kit, the blocked task, the order). Links
 * soft-delete; the partial pair key lets a detached pair be re-attached.
 */
export const entityLink = pgTable(
  "EntityLink",
  {
    id: pkUuid(),
    kind: text("kind").notNull().$type<EntityLinkKind>(),
    fromEntityId: uuid("fromEntityId").notNull(),
    fromKind: text("fromKind").notNull().$type<Entity>(),
    toEntityId: uuid("toEntityId").notNull(),
    toKind: text("toKind").notNull().$type<Entity>(),
    quantity: integer("quantity"),
    acquisitionConfirmed: boolean("acquisitionConfirmed")
      .notNull()
      .default(false),
    ...baseTimestamps(),
    ...softDeletedAt(),
  },
  (table) => [
    foreignKey({
      name: "EntityLink_from_fk",
      columns: [table.fromEntityId, table.fromKind],
      foreignColumns: [entityIdentity.id, entityIdentity.kind],
    }),
    foreignKey({
      name: "EntityLink_to_fk",
      columns: [table.toEntityId, table.toKind],
      foreignColumns: [entityIdentity.id, entityIdentity.kind],
    }),
    check("EntityLink_kind_check", sql.raw(entityLinkKindCheckSql())),
    check("EntityLink_quantity_check", sql.raw(entityLinkQuantityCheckSql())),
    check(
      "EntityLink_acquisition_confirmed_check",
      sql`NOT ${table.acquisitionConfirmed} OR ${table.kind} = 'purchaseProduct'`,
    ),
    check("EntityLink_no_self_check", sql.raw(entityLinkNoSelfCheckSql())),
    uniqueIndex("EntityLink_kind_from_to_key")
      .on(table.kind, table.fromEntityId, table.toEntityId)
      .where(sql`${table.deletedAt} IS NULL`),
    index("EntityLink_to_kind_idx")
      .on(table.toEntityId, table.kind)
      .where(sql`${table.deletedAt} IS NULL`),
    // Full (non-partial) FK indexes so RI triggers can use them on Entity deletes.
    index("EntityLink_from_fk_idx").on(table.fromEntityId, table.fromKind),
    index("EntityLink_to_fk_idx").on(table.toEntityId, table.toKind),
  ],
);

/**
 * The registry of places an identifier can come from: a vendor's catalog
 * (`amazon`), a provider export (`monarch`), or a system (`google-drive`). Every
 * `EntityExternalId.source`, statement import, statement row, and ledger claim
 * names one, so a slug is spelled once. `vendorId` names the Vendor the slug
 * is, when it is one.
 */
export {
  externalSource,
  entityExternalId,
} from "~/server/db/external-identifier-tables";
import { externalSource } from "~/server/db/external-identifier-tables";

/** Canonical external evidence claimed by exactly one Expense or LedgerTransfer. */
export const ledgerSourceClaim = pgTable(
  "LedgerSourceClaim",
  {
    id: pkUuid(),
    expenseId: uuid("expenseId")
      .$type<ExpenseId>()
      .references(() => expense.id, {
        name: "LedgerSourceClaim_expenseId_Expense_id_fk",
      }),
    ledgerTransferId: uuid("ledgerTransferId")
      .$type<LedgerTransferId>()
      .references(() => ledgerTransfer.id, {
        name: "LedgerSourceClaim_ledgerTransferId_LedgerTransfer_id_fk",
      }),
    source: text("source")
      .notNull()
      .references(() => externalSource.slug, {
        name: "LedgerSourceClaim_source_ExternalSource_slug_fk",
        onUpdate: "cascade",
      }),
    sourceKey: text("sourceKey").notNull(),
    sourceKeyVersion: integer("sourceKeyVersion").notNull(),
    normalizedEvidence: jsonb("normalizedEvidence")
      .notNull()
      .$type<LedgerSourceClaimNormalizedEvidence>(),
    targetAmountMinor: bigint("targetAmountMinor", {
      mode: "bigint",
    }).notNull(),
    reconciliationDecision: text("reconciliationDecision")
      .notNull()
      .$type<"amounts_match" | "accept_target_amount">(),
    reconciliationNote: text("reconciliationNote"),
    ...baseTimestamps(),
    ...softDeletedAt(),
  },
  (table) => [
    uniqueIndex("LedgerSourceClaim_source_sourceKey_key").on(
      table.source,
      table.sourceKey,
    ),
    index("LedgerSourceClaim_expenseId_idx").on(table.expenseId),
    index("LedgerSourceClaim_ledgerTransferId_idx").on(table.ledgerTransferId),
    check(
      "LedgerSourceClaim_owner_check",
      sql`(${table.expenseId} IS NOT NULL) <> (${table.ledgerTransferId} IS NOT NULL)`,
    ),
    check(
      "LedgerSourceClaim_sourceKeyVersion_check",
      sql`${table.sourceKeyVersion} > 0`,
    ),
    check(
      "LedgerSourceClaim_source_check",
      sql`${table.source} ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND ${table.source} = lower(trim(${table.source}))`,
    ),
    check(
      "LedgerSourceClaim_reconciliation_check",
      // oxlint-disable-next-line cubby/no-raw-enum-literal-in-sql -- number is a PostgreSQL JSON scalar type, not Cubby vocabulary.
      sql`abs(${table.targetAmountMinor}) <= 100000000000000
          AND coalesce(jsonb_typeof(${table.normalizedEvidence}->'amount') = 'number', false)
          AND (${table.normalizedEvidence}->>'amount')::numeric * 100 = trunc((${table.normalizedEvidence}->>'amount')::numeric * 100)
          AND abs((${table.normalizedEvidence}->>'amount')::numeric * 100) <= 100000000000000
          AND ((${table.reconciliationDecision} = 'amounts_match'
            AND ${table.reconciliationNote} IS NULL
            AND (${table.normalizedEvidence}->>'amount')::numeric * 100 = ${table.targetAmountMinor})
          OR (${table.reconciliationDecision} = 'accept_target_amount'
            AND ${table.reconciliationNote} IS NOT NULL
            AND length(trim(${table.reconciliationNote})) > 0
            AND (${table.normalizedEvidence}->>'amount')::numeric * 100 <> ${table.targetAmountMinor}))`,
    ),
  ],
);

/**
 * One relation per subject kind; ids are unique across entity tables, so a
 * join on `entityId` needs no kind filter.
 */

export const mailHandlingReceipt = pgTable(
  "MailHandlingReceipt",
  {
    id: pkUuid(),
    runId: uuid("runId")
      .notNull()
      .references(() => run.id),
    emailId: uuid("emailId")
      .notNull()
      .references(() => email.id),
    key: text("key").notNull().unique("MailHandlingReceipt_key_key"),
    receipt: jsonb("receipt").notNull().$type<ProvenanceJson>(),
    createdAt: timestamp("createdAt", { mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    // A Run's handled-mail pages read receipts in handled order.
    index("MailHandlingReceipt_runId_handledAt_id_idx").on(
      table.runId,
      sql`(${table.receipt} ->> 'handledAt')`,
      table.id,
    ),
    index("MailHandlingReceipt_emailId_idx").on(table.emailId),
  ],
);

export const photoInventoryEvidence = pgTable("PhotoInventoryEvidence", {
  id: pkUuid(),
  locationId: uuid("locationId")
    .notNull()
    .references(() => location.id),
  runId: uuid("runId").references(() => run.id),
  fingerprint: text("fingerprint")
    .notNull()
    .unique("PhotoInventoryEvidence_fingerprint_key"),
  sourceSnapshot: jsonb("sourceSnapshot").notNull().$type<ProvenanceJson>(),
  result: jsonb("result").notNull().$type<ProvenanceJson>(),
  createdAt: timestamp("createdAt", { mode: "date" }).notNull().defaultNow(),
});

export const aiAnalysis = pgTable(
  "AiAnalysis",
  {
    id: pkUuid(),
    entityKind: text("entityKind").notNull().$type<AiAnalysisEntityKind>(),
    entityId: uuid("entityId"),
    feature: text("feature").notNull(),
    provider: text("provider"),
    resultSchemaRevision: integer("resultSchemaRevision"),
    runtime: jsonb("runtime").$type<AiAnalysisRuntime>(),
    model: text("model").notNull(),
    promptVersion: text("promptVersion").notNull(),
    inputFingerprint: text("inputFingerprint").notNull(),
    result: jsonb("result").notNull().$type<unknown>(),
    ...baseTimestamps(),
    ...softDeletedAt(),
  },
  (table) => [
    uniqueIndex("AiAnalysis_active_key")
      .on(
        table.entityKind,
        table.entityId,
        table.feature,
        table.model,
        table.promptVersion,
        table.inputFingerprint,
        sql`coalesce(${table.provider}, '')`,
        sql`coalesce(${table.resultSchemaRevision}, 0)`,
      )
      .where(sql`${table.deletedAt} IS NULL`),
    index("AiAnalysis_entity_idx").on(table.entityKind, table.entityId),
    index("AiAnalysis_feature_idx").on(table.feature),
    check(
      "AiAnalysis_entityKind_check",
      sql`${table.entityKind} IN (${sql.join(
        aiAnalysisEntityKind.options.map((kind) =>
          sqlEnumConstant(aiAnalysisEntityKind, kind),
        ),
        sql`, `,
      )})`,
    ),
    // 'global' analyses (no owning entity) always have a null entityId, and
    // every other kind always names one; MATCH SIMPLE lets the null id skip
    // the FK check below for the global case.
    check(
      "AiAnalysis_global_check",
      sql`(${table.entityKind} = ${sqlEnumConstant(aiAnalysisEntityKind, "global")}) = (${table.entityId} IS NULL)`,
    ),
    // A rebuildable pointer to a live identity (ADR 0006); null on 'global'.
    foreignKey({
      name: "AiAnalysis_entity_fk",
      columns: [table.entityId, table.entityKind],
      foreignColumns: [entityIdentity.id, entityIdentity.kind],
    }),
  ],
);

export const auditLog = pgTable(
  "AuditLog",
  {
    id: pkUuid(),
    ...entityRef<AuditEntityKind>({ nullable: false }),
    action: text("action").notNull(), // 'create', 'update', 'delete'
    // Flat field diffs. An Image row written for an ImageSighting nests them
    // (`AuditStoredChanges`); every reader goes through `readStoredChanges`.
    changes: jsonb("changes").$type<Record<string, AuditFieldChange>>(),
    userId: text("userId")
      .notNull()
      .$type<UserId>()
      .references(() => user.id, { name: "AuditLog_userId_user_id_fk" }),
    channel: text("channel").notNull().$type<AuditChannel>().default("web"),
    writeSource: text("writeSource").$type<WriteSource>(),
    // Deliberately not an FK: revoking an OAuth client deletes it, while the
    // audit trail must keep the caller identity.
    oauthClientId: text("oauthClientId"),
    /** The app name the client reported. An untrusted label, never authorization. */
    clientName: text("clientName"),
    deviceId: uuid("deviceId")
      .$type<DeviceId>()
      .references(() => device.id, {
        name: "AuditLog_deviceId_Device_id_fk",
        onDelete: "set null",
      }),
    runId: uuid("runId")
      .$type<RunId>()
      .references(() => run.id, {
        name: "AuditLog_runId_Run_id_fk",
        onDelete: "set null",
      }),
    /** Provenance for Cubby's automatic field fills; null for member/manual writes. */
    provenance: jsonb("provenance").$type<AuditProvenance>(),
    createdAt: timestamp("createdAt", { mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    // Changes by Cubby: kernel applies, newest first.
    index("AuditLog_kernel_createdAt_idx")
      .on(table.createdAt.desc())
      .where(sql`${table.provenance} IS NOT NULL`),
    // NULLS FIRST is Postgres's own `DESC` default: it matches the feed's
    // `ORDER BY "createdAt" DESC, id DESC` and the index production carries.
    // Drizzle's bare `.desc()` would declare NULLS LAST, which that ORDER BY
    // cannot scan.
    index("AuditLog_createdAt_id_idx").on(
      table.createdAt.desc().nullsFirst(),
      table.id.desc().nullsFirst(),
    ),
    // Real identity FK (ADR 0006): the row names an entity that exists, of
    // the kind it claims. History keeps the identity that received the event.
    entityRefFk("AuditLog_entity_fk", table),
    // Everything one Run wrote, narrowed by entity kind (import provenance).
    index("AuditLog_runId_entityKind_idx")
      .on(table.runId, table.entityKind)
      .where(sql`${table.runId} IS NOT NULL`),
    check(
      "AuditLog_channel_check",
      sql`${table.channel} IN (${sql.join(
        auditChannelSchema.options.map((channel) =>
          sqlEnumConstant(auditChannelSchema, channel),
        ),
        sql`, `,
      )})`,
    ),
    check(
      "AuditLog_writeSource_check",
      sql`${table.writeSource} IS NULL OR ${table.writeSource} IN (${sql.join(
        writeSourceSchema.options.map((source) =>
          sqlEnumConstant(writeSourceSchema, source),
        ),
        sql`, `,
      )})`,
    ),
    index("AuditLog_entityKind_entityId_createdAt_idx").on(
      table.entityKind,
      table.entityId,
      table.createdAt.desc(),
    ),
    index("AuditLog_runId_idx").on(table.runId),
    index("AuditLog_userId_idx").on(table.userId),
    index("AuditLog_deviceId_idx").on(table.deviceId),
    index("AuditLog_entityId_idx").on(table.entityId),
  ],
);

type AppSettingValue =
  | string
  | number
  | boolean
  | null
  | AppSettingValue[]
  | { [key: string]: AppSettingValue };

export const appSettings = pgTable("AppSettings", {
  id: pkUuid(),
  metadata: jsonb("metadata").$type<Record<string, AppSettingValue>>(),
  ...baseTimestamps(),
});

/** Declare extension-owned views so drizzle-kit does not schedule unrecognized public-schema objects for DROP. */
export const pgStatStatements = pgView("pg_stat_statements", {
  // A representative column only: `.existing()` needs a shape, and since
  // Drizzle never creates or reads these, the shape is not verified against
  // the extension's real (and version-dependent) column list.
  query: text("query"),
}).existing();
export const pgStatStatementsInfo = pgView("pg_stat_statements_info", {
  dealloc: text("dealloc"),
}).existing();

export * from "./read-snapshot-schema";

/** Source-revision image observations; the mutable Image remains the display projection. */
export const imageEvidence = pgTable(
  "ImageEvidence",
  {
    id: pkUuid(),
    ...entityRef<"image">({ nullable: false }),
    inputHash: text("inputHash").notNull().unique(),
    kind: text("kind").notNull(),
    value: jsonb("value").notNull(),
    ...baseTimestamps(),
  },
  (table) => [
    entityRefFk("ImageEvidence_entity_fk", table),
    index("ImageEvidence_entity_fk_idx").on(table.entityId, table.entityKind),
  ],
);

/** A diagnostic observation and its decisions. The presentation is computed on read. */
export {
  googleCalendarEvent,
  googleCalendarOccurrence,
  googleCalendarSource,
  googleCalendarSync,
  googleCalendarSyncReceipt,
} from "./google-calendar-schema";
