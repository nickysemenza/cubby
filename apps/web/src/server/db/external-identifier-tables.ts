import {
  GTIN_KIND,
  type EntityExternalIdKind,
} from "@cubby/schemas/external-id";
import type { VendorId } from "@cubby/schemas/identifiers";
import { NORMALIZED_ORDER_ID_SQL } from "@cubby/schemas/purchase-order-identity";
import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  index,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

import {
  externalIdKindCheckSql,
  externalIdPrimaryCheckSql,
} from "~/server/db/external-id-schema";
import {
  baseTimestamps,
  softDeletedAt,
  pkUuid,
  entityRef,
  entityRefFk,
} from "~/server/db/schema-primitives";
import { vendor } from "~/server/generated/identity-storage-tables.gen";

export const externalSource = pgTable(
  "ExternalSource",
  {
    slug: text("slug").primaryKey(),
    label: text("label").notNull(),
    vendorId: uuid("vendorId")
      .$type<VendorId>()
      .references(() => vendor.id, {
        name: "ExternalSource_vendorId_Vendor_id_fk",
      }),
    // A Vendor may own export and settlement sources; exactly one of its
    // sources issues its Product identifiers.
    issuer: boolean("issuer").notNull().default(false),
    createdAt: timestamp("createdAt", { mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    check(
      "ExternalSource_slug_check",
      sql`${table.slug} ~ '^[a-z0-9]+(-[a-z0-9]+)*$'`,
    ),
    uniqueIndex("ExternalSource_vendor_issuer_key")
      .on(table.vendorId)
      .where(sql`${table.issuer}`),
  ],
);

/**
 * Every identifier an outside system gives an entity: a product's ASIN or
 * barcode, a project's Google Drive folder. Kinds and the
 * entities they attach to are declared in `EXTERNAL_ID_KINDS`; the CHECKs are
 * rendered from it (`external-id-schema.ts`).
 *
 * An identifier names at most one live entity (`source, kind, externalId`),
 * which is what makes collision detection and statement matching exact. Rows
 * soft-delete with their entity, so a re-import after a delete can claim the
 * identifier again.
 */
export const entityExternalId = pgTable(
  "EntityExternalId",
  {
    id: pkUuid(),
    ...entityRef({ nullable: false }),
    source: text("source")
      .notNull()
      .references(() => externalSource.slug, {
        name: "EntityExternalId_source_ExternalSource_slug_fk",
        onUpdate: "cascade",
      }),
    kind: text("kind").notNull().$type<EntityExternalIdKind>(),
    externalId: text("externalId").notNull(),
    url: text("url"),
    /** The value that stands for its `(entity, source, kind)` slot; NULL for slotless kinds. */
    isPrimary: boolean("isPrimary"),
    ...baseTimestamps(),
    ...softDeletedAt(),
  },
  (table) => [
    entityRefFk("EntityExternalId_entity_fk", table),
    check("EntityExternalId_kind_check", sql.raw(externalIdKindCheckSql())),
    check(
      "EntityExternalId_primary_check",
      sql.raw(externalIdPrimaryCheckSql()),
    ),
    // Barcodes are stored in ONE canonical encoding (GTIN-14): Postgres
    // `lpad` truncates longer input, so the format is a constraint, not a
    // convention.
    check(
      "EntityExternalId_gtin_check",
      sql`${table.kind} <> ${sql.raw(`'${GTIN_KIND}'`)} OR ${table.externalId} ~ '^[0-9]{14}$'`,
    ),
    uniqueIndex("EntityExternalId_source_kind_externalId_key")
      .on(table.source, table.kind, table.externalId)
      .where(sql`${table.deletedAt} IS NULL`),
    uniqueIndex("EntityExternalId_entity_source_kind_primary_key")
      .on(table.entityId, table.source, table.kind)
      .where(sql`${table.isPrimary} AND ${table.deletedAt} IS NULL`),
    index("EntityExternalId_entityId_idx").on(table.entityId),
    // An email waiting on an order looks it up by its normalized number.
    index("EntityExternalId_order_hash_idx")
      .on(
        sql`md5(${sql.raw(NORMALIZED_ORDER_ID_SQL[0])}${table.externalId}${sql.raw(NORMALIZED_ORDER_ID_SQL[1])})`,
      )
      .where(sql`${table.deletedAt} IS NULL`),
  ],
);
