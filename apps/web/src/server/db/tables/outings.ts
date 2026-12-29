import type {
  ArtistId,
  LedgerPartyId,
  OutingAttendanceId,
  OutingId,
  OutingSetAttendanceId,
  OutingSetId,
  PlaceId,
  ProductExperienceId,
  ProductId,
  RankingComparisonId,
  RecipeId,
} from "@cubby/schemas/identifiers";
import {
  outingSetTypeSchema,
  outingTierSchema,
  type OutingSetType,
  type OutingTier,
} from "@cubby/schemas/outing-fields";
import {
  rankingOutcomeSchema,
  rankingScopeSchema,
  type RankingOutcome,
  type RankingScope,
} from "@cubby/schemas/ranking";
import { getTableName, sql } from "drizzle-orm";
import {
  type PgTableExtraConfigValue,
  boolean,
  check,
  foreignKey,
  index,
  integer,
  numeric,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

import {
  baseTimestamps,
  pkUuid,
  softDeletedAt,
} from "~/server/db/schema-primitives";
import {
  artist,
  ledgerParty,
  outing,
  place,
  product,
  recipe,
} from "~/server/generated/entity-table-definitions.gen";

import { sqlEnumConstant, sqlEnumList } from "../sql-enum";

export const outingSet = pgTable(
  "OutingSet",
  {
    id: uuid("id")
      .primaryKey()
      .$type<OutingSetId>()
      .default(sql`gen_random_uuid()`),
    outingId: uuid("outingId").notNull().$type<OutingId>(),
    date: text("date").notNull(),
    sortOrder: integer("sortOrder").notNull().default(0),
    setType: text("setType").notNull().$type<OutingSetType>().default("live"),
    stage: text("stage"),
    placeOverrideId: uuid("placeOverrideId").$type<PlaceId>(),
    placeholderLabel: text("placeholderLabel"),
    publicSlug: text("publicSlug"),
    ...baseTimestamps(),
    ...softDeletedAt(),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      name: ["OutingSet", "outingId", getTableName(outing), "id", "fk"]
        .join("_")
        .slice(0, 63),
      columns: [table.outingId],
      foreignColumns: [outing.id],
    }),
    foreignKey({
      name: ["OutingSet", "placeOverrideId", getTableName(place), "id", "fk"]
        .join("_")
        .slice(0, 63),
      columns: [table.placeOverrideId],
      foreignColumns: [place.id],
    }),
    uniqueIndex("OutingSet_publicSlug_key")
      .on(table.publicSlug)
      .where(
        sql`${table.deletedAt} IS NULL AND ${table.publicSlug} IS NOT NULL`,
      ),
    index("OutingSet_outingId_sortOrder_idx").on(
      table.outingId,
      table.sortOrder,
    ),
    index("OutingSet_date_idx").on(table.date),
    index("OutingSet_placeOverrideId_idx").on(table.placeOverrideId),
    check(
      "OutingSet_setType_check",
      sql`${table.setType} IN (${sqlEnumList(outingSetTypeSchema)})`,
    ),
    check("OutingSet_sortOrder_check", sql`${table.sortOrder} >= 0`),
  ],
);

export const outingSetArtist = pgTable(
  "OutingSetArtist",
  {
    id: pkUuid(),
    outingSetId: uuid("outingSetId").notNull().$type<OutingSetId>(),
    artistId: uuid("artistId").notNull().$type<ArtistId>(),
    position: integer("position").notNull().default(0),
    ...baseTimestamps(),
    ...softDeletedAt(),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      name: [
        "OutingSetArtist",
        "outingSetId",
        getTableName(outingSet),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.outingSetId],
      foreignColumns: [outingSet.id],
    }),
    foreignKey({
      name: ["OutingSetArtist", "artistId", getTableName(artist), "id", "fk"]
        .join("_")
        .slice(0, 63),
      columns: [table.artistId],
      foreignColumns: [artist.id],
    }),
    uniqueIndex("OutingSetArtist_outingSetId_position_key")
      .on(table.outingSetId, table.position)
      .where(sql`${table.deletedAt} IS NULL`),
    uniqueIndex("OutingSetArtist_outingSetId_artistId_key")
      .on(table.outingSetId, table.artistId)
      .where(sql`${table.deletedAt} IS NULL`),
    index("OutingSetArtist_artistId_idx").on(table.artistId),
    check("OutingSetArtist_position_check", sql`${table.position} >= 0`),
  ],
);

export const outingAttendance = pgTable(
  "OutingAttendance",
  {
    id: uuid("id")
      .primaryKey()
      .$type<OutingAttendanceId>()
      .default(sql`gen_random_uuid()`),
    outingId: uuid("outingId").notNull().$type<OutingId>(),
    ledgerPartyId: uuid("ledgerPartyId").notNull().$type<LedgerPartyId>(),
    tier: text("tier").$type<OutingTier>(),
    rating: numeric("rating", { precision: 3, scale: 1 }),
    review: text("review"),
    publishToSite: boolean("publishToSite").notNull().default(false),
    ...baseTimestamps(),
    ...softDeletedAt(),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      name: ["OutingAttendance", "outingId", getTableName(outing), "id", "fk"]
        .join("_")
        .slice(0, 63),
      columns: [table.outingId],
      foreignColumns: [outing.id],
    }),
    foreignKey({
      name: [
        "OutingAttendance",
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
    uniqueIndex("OutingAttendance_outingId_ledgerPartyId_key")
      .on(table.outingId, table.ledgerPartyId)
      .where(sql`${table.deletedAt} IS NULL`),
    index("OutingAttendance_ledgerPartyId_idx").on(table.ledgerPartyId),
    check(
      "OutingAttendance_tier_check",
      sql`${table.tier} IS NULL OR ${table.tier} IN (${sqlEnumList(outingTierSchema)})`,
    ),
    check(
      "OutingAttendance_rating_check",
      sql`${table.rating} IS NULL OR (${table.rating} >= 1.0 AND ${table.rating} <= 10.0)`,
    ),
  ],
);

export const outingSetAttendance = pgTable(
  "OutingSetAttendance",
  {
    id: uuid("id")
      .primaryKey()
      .$type<OutingSetAttendanceId>()
      .default(sql`gen_random_uuid()`),
    outingSetId: uuid("outingSetId").notNull().$type<OutingSetId>(),
    ledgerPartyId: uuid("ledgerPartyId").notNull().$type<LedgerPartyId>(),
    rating: numeric("rating", { precision: 3, scale: 1 }),
    notes: text("notes"),
    ...baseTimestamps(),
    ...softDeletedAt(),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      name: [
        "OutingSetAttendance",
        "outingSetId",
        getTableName(outingSet),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.outingSetId],
      foreignColumns: [outingSet.id],
    }),
    foreignKey({
      name: [
        "OutingSetAttendance",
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
    uniqueIndex("OutingSetAttendance_outingSetId_ledgerPartyId_key")
      .on(table.outingSetId, table.ledgerPartyId)
      .where(sql`${table.deletedAt} IS NULL`),
    index("OutingSetAttendance_ledgerPartyId_idx").on(table.ledgerPartyId),
    check(
      "OutingSetAttendance_rating_check",
      sql`${table.rating} IS NULL OR (${table.rating} >= 1.0 AND ${table.rating} <= 10.0)`,
    ),
  ],
);

export const rankingComparison = pgTable(
  "RankingComparison",
  {
    id: uuid("id")
      .primaryKey()
      .$type<RankingComparisonId>()
      .default(sql`gen_random_uuid()`),
    ledgerPartyId: uuid("ledgerPartyId").notNull().$type<LedgerPartyId>(),
    scope: text("scope").notNull().$type<RankingScope>(),
    outingSetAId: uuid("outingSetAId").$type<OutingSetId>(),
    outingSetBId: uuid("outingSetBId").$type<OutingSetId>(),
    recipeAId: uuid("recipeAId").$type<RecipeId>(),
    recipeBId: uuid("recipeBId").$type<RecipeId>(),
    /** The Product as voted on. Never rewritten by a later correction. */
    productAId: uuid("productAId").$type<ProductId>(),
    productBId: uuid("productBId").$type<ProductId>(),
    /**
     * The voter's experiences each side was judged from. Reads follow these to
     * the Products they are recorded under now, so corrections, regrouping and
     * undo never touch a vote.
     */
    experienceAIds: uuid("experienceAIds").$type<ProductExperienceId>().array(),
    experienceBIds: uuid("experienceBIds").$type<ProductExperienceId>().array(),
    outcome: text("outcome").notNull().$type<RankingOutcome>(),
    isRecheck: boolean("isRecheck").notNull().default(false),
    idempotencyKey: text("idempotencyKey").notNull(),
    createdAt: timestamp("createdAt", { mode: "date" })
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
    updatedAt: timestamp("updatedAt", { mode: "date" })
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
    voidedAt: timestamp("voidedAt", { mode: "date" }),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      name: [
        "RankingComparison",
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
        "RankingComparison",
        "outingSetAId",
        getTableName(outingSet),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.outingSetAId],
      foreignColumns: [outingSet.id],
    }).onDelete("restrict"),
    foreignKey({
      name: [
        "RankingComparison",
        "outingSetBId",
        getTableName(outingSet),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.outingSetBId],
      foreignColumns: [outingSet.id],
    }).onDelete("restrict"),
    foreignKey({
      name: ["RankingComparison", "recipeAId", getTableName(recipe), "id", "fk"]
        .join("_")
        .slice(0, 63),
      columns: [table.recipeAId],
      foreignColumns: [recipe.id],
    }).onDelete("restrict"),
    foreignKey({
      name: ["RankingComparison", "recipeBId", getTableName(recipe), "id", "fk"]
        .join("_")
        .slice(0, 63),
      columns: [table.recipeBId],
      foreignColumns: [recipe.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "RankingComparison_productAId_Product_id_fk",
      columns: [table.productAId],
      foreignColumns: [product.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "RankingComparison_productBId_Product_id_fk",
      columns: [table.productBId],
      foreignColumns: [product.id],
    }).onDelete("restrict"),
    uniqueIndex("RankingComparison_ledgerPartyId_idempotencyKey_key").on(
      table.ledgerPartyId,
      table.idempotencyKey,
    ),
    index("RankingComparison_party_scope_createdAt_idx").on(
      table.ledgerPartyId,
      table.scope,
      table.createdAt,
    ),
    index("RankingComparison_outingSetAId_idx").on(table.outingSetAId),
    index("RankingComparison_outingSetBId_idx").on(table.outingSetBId),
    index("RankingComparison_recipeAId_idx").on(table.recipeAId),
    index("RankingComparison_recipeBId_idx").on(table.recipeBId),
    index("RankingComparison_productAId_idx").on(table.productAId),
    index("RankingComparison_productBId_idx").on(table.productBId),
    check(
      "RankingComparison_scope_check",
      sql`${table.scope} IN (${sqlEnumList(rankingScopeSchema)})`,
    ),
    check(
      "RankingComparison_outcome_check",
      sql`${table.outcome} IN (${sqlEnumList(rankingOutcomeSchema)})`,
    ),
    check(
      "RankingComparison_scope_targets_check",
      sql`((${table.scope} = ${sqlEnumConstant(rankingScopeSchema, "outing_sets:shows")} AND ${table.outingSetAId} IS NOT NULL AND ${table.outingSetBId} IS NOT NULL AND ${table.outingSetAId} <> ${table.outingSetBId} AND ${table.recipeAId} IS NULL AND ${table.recipeBId} IS NULL AND ${table.productAId} IS NULL AND ${table.productBId} IS NULL AND ${table.experienceAIds} IS NULL AND ${table.experienceBIds} IS NULL) OR (${table.scope} = ${sqlEnumConstant(rankingScopeSchema, "recipes")} AND ${table.recipeAId} IS NOT NULL AND ${table.recipeBId} IS NOT NULL AND ${table.recipeAId} <> ${table.recipeBId} AND ${table.outingSetAId} IS NULL AND ${table.outingSetBId} IS NULL AND ${table.productAId} IS NULL AND ${table.productBId} IS NULL AND ${table.experienceAIds} IS NULL AND ${table.experienceBIds} IS NULL) OR (${table.scope} = ${sqlEnumConstant(rankingScopeSchema, "products")} AND ${table.productAId} IS NOT NULL AND ${table.productBId} IS NOT NULL AND ${table.productAId} <> ${table.productBId} AND ${table.experienceAIds} IS NOT NULL AND cardinality(${table.experienceAIds}) > 0 AND ${table.experienceBIds} IS NOT NULL AND cardinality(${table.experienceBIds}) > 0 AND ${table.outingSetAId} IS NULL AND ${table.outingSetBId} IS NULL AND ${table.recipeAId} IS NULL AND ${table.recipeBId} IS NULL))`,
    ),
  ],
);
