import type {
  ImageId,
  LedgerPartyId,
  PlaceId,
  ProductExperienceId,
  ProductId,
} from "@cubby/schemas/identifiers";
import { sql } from "drizzle-orm";
import {
  type PgTableExtraConfigValue,
  check,
  foreignKey,
  index,
  numeric,
  pgTable,
  text,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

import {
  baseTimestamps,
  pkUuid,
  softDeletedAt,
} from "~/server/db/schema-primitives";
import {
  image,
  ledgerParty,
  place,
  product,
} from "~/server/generated/entity-table-definitions.gen";

/** One occasion when members tried a Product. It never touches stock or money. */
export const productExperience = pgTable(
  "ProductExperience",
  {
    id: uuid("id")
      .primaryKey()
      .$type<ProductExperienceId>()
      .default(sql`gen_random_uuid()`),
    productId: uuid("productId").notNull().$type<ProductId>(),
    /** Where a correction moved it from, so the move can be undone. */
    previousProductId: uuid("previousProductId").$type<ProductId>(),
    date: text("date"),
    placeId: uuid("placeId").$type<PlaceId>(),
    imageId: uuid("imageId").$type<ImageId>(),
    idempotencyKey: text("idempotencyKey").notNull(),
    ...baseTimestamps(),
    ...softDeletedAt(),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      name: "ProductExperience_productId_Product_id_fk",
      columns: [table.productId],
      foreignColumns: [product.id],
    }),
    foreignKey({
      name: "ProductExperience_previousProductId_Product_id_fk",
      columns: [table.previousProductId],
      foreignColumns: [product.id],
    }),
    foreignKey({
      name: "ProductExperience_placeId_Place_id_fk",
      columns: [table.placeId],
      foreignColumns: [place.id],
    }),
    foreignKey({
      name: "ProductExperience_imageId_Image_id_fk",
      columns: [table.imageId],
      foreignColumns: [image.id],
    }),
    uniqueIndex("ProductExperience_idempotencyKey_key").on(
      table.idempotencyKey,
    ),
    index("ProductExperience_productId_idx").on(table.productId),
    index("ProductExperience_previousProductId_idx").on(
      table.previousProductId,
    ),
    index("ProductExperience_placeId_idx").on(table.placeId),
    index("ProductExperience_imageId_idx").on(table.imageId),
  ],
);

/** One member's own score and note for an occasion. */
export const productExperienceParticipant = pgTable(
  "ProductExperienceParticipant",
  {
    id: pkUuid(),
    experienceId: uuid("experienceId").notNull().$type<ProductExperienceId>(),
    ledgerPartyId: uuid("ledgerPartyId").notNull().$type<LedgerPartyId>(),
    score: numeric("score", { precision: 3, scale: 1 }),
    note: text("note"),
    ...baseTimestamps(),
    ...softDeletedAt(),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      name: "ProductExperienceParticipant_experienceId_fk",
      columns: [table.experienceId],
      foreignColumns: [productExperience.id],
    }),
    foreignKey({
      name: "ProductExperienceParticipant_ledgerPartyId_LedgerParty_id_fk",
      columns: [table.ledgerPartyId],
      foreignColumns: [ledgerParty.id],
    }),
    // Not partial: adding a removed member back restores their row.
    uniqueIndex(
      "ProductExperienceParticipant_experienceId_ledgerPartyId_key",
    ).on(table.experienceId, table.ledgerPartyId),
    index("ProductExperienceParticipant_ledgerPartyId_idx").on(
      table.ledgerPartyId,
    ),
    check(
      "ProductExperienceParticipant_score_check",
      sql`${table.score} IS NULL OR (${table.score} >= 1.0 AND ${table.score} <= 10.0)`,
    ),
  ],
);
