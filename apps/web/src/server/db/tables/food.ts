import type {
  CatalogCells,
  CatalogTableColumn,
} from "@cubby/schemas/catalog-table";
import type { Amount } from "@cubby/schemas/codec";
import type {
  IngredientId,
  LedgerPartyId,
  MealFoodEntryId,
  MealId,
  MealRecipeId,
  MealRecipePortionId,
  ProductCategoryId,
  ProductId,
  RecipeId,
  RunId,
} from "@cubby/schemas/identifiers";
import type {
  MealIntakeIntent,
  MealRecipeYieldDetails,
} from "@cubby/schemas/meal";
import type {
  StoredMealEntryEvidence,
  StoredMealFoodNutrients,
} from "@cubby/schemas/meal-fields";
import type { ProductGroupFacts } from "@cubby/schemas/product-group";
import type {
  DensityQualifier,
  IngredientUsage,
  ItemsRelation,
  RecipeDecisions,
  StoredIngredientQuantity,
  StoredParseQuality,
  StoredRecipeInstruction,
  StoredRecipeTotals,
} from "@cubby/schemas/recipe-shared";
import { sql, getTableName } from "drizzle-orm";
import {
  type PgTableExtraConfigValue,
  boolean,
  check,
  doublePrecision,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  real,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { z } from "zod";

import {
  baseTimestamps,
  pkUuid,
  softDeletedAt,
} from "~/server/db/schema-primitives";
import {
  ingredient,
  ledgerParty,
  meal,
  product,
  productCategory,
  recipe,
} from "~/server/generated/entity-table-definitions.gen";

import { sqlEnumConstant } from "../sql-enum";

const mealFoodSourceKind = z.enum(["ingredient", "product", "manual"]);
const mealIntakeIntentValues = z.enum(["logged", "planned", "skipped"]);

export const productUnitMappings = pgTable(
  "ProductUnitMapping",
  {
    id: pkUuid(),
    productId: uuid("productId").notNull().$type<ProductId>(),
    aValue: doublePrecision("aValue").notNull(),
    aUnit: text("aUnit").notNull(),
    bValue: doublePrecision("bValue").notNull(),
    bUnit: text("bUnit").notNull(),
    source: text("source"),
    ...baseTimestamps(),
    ...softDeletedAt(),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      name: [
        "ProductUnitMapping",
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
    index("ProductUnitMapping_productId_idx").on(table.productId),
  ],
);

export const productConversionCoverage = pgTable(
  "ProductConversionCoverage",
  {
    productId: uuid("productId").primaryKey().$type<ProductId>(),
    coverageTier: text("coverageTier").notNull(),
    coveredKinds: text("coveredKinds")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    applicableKinds: text("applicableKinds")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    islandCount: integer("islandCount").notNull().default(0),
    status: text("status").notNull().default("ready"),
    engineVersion: text("engineVersion").notNull(),
    computedAt: timestamp("computedAt", { mode: "date" }).notNull(),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      name: [
        "ProductConversionCoverage",
        "productId",
        getTableName(product),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.productId],
      foreignColumns: [product.id],
    }).onDelete("cascade"),
    index("ProductConversionCoverage_tier_idx").on(table.coverageTier),
    index("ProductConversionCoverage_island_idx").on(table.islandCount),
    index("ProductConversionCoverage_status_idx").on(table.status),
  ],
);

/**
 * McMaster-style catalog table layout for one ProductCategory: a rebuildable
 * projection of 1-16 tables and their ordered spec columns.
 */
export const catalogTable = pgTable(
  "CatalogTable",
  {
    id: pkUuid(),
    categoryId: uuid("categoryId").notNull().$type<ProductCategoryId>(),
    title: text("title").notNull(),
    columns: jsonb("columns")
      .$type<CatalogTableColumn[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    position: integer("position").notNull().default(0),
    /** The last backfill Run that wrote this table and was not undone. */
    runId: uuid("runId").$type<RunId>(),
    createdAt: timestamp("createdAt", { mode: "date" }).notNull().defaultNow(),
    updatedAt: timestamp("updatedAt", { mode: "date" }).notNull().defaultNow(),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      name: [
        "CatalogTable",
        "categoryId",
        getTableName(productCategory),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.categoryId],
      foreignColumns: [productCategory.id],
    }).onDelete("cascade"),
    index("CatalogTable_categoryId_idx").on(table.categoryId, table.position),
  ],
);

/**
 * Which other Products are the same maker's same item in another size, count,
 * color or flavor, plus which catalog table and verified spec cells this
 * Product carries (ADR 0022). A projection: any writer may drop a row and it
 * is rebuilt. Corrections live in `Decision`, model output in `Answer`.
 */
export const productCatalogEntry = pgTable(
  "ProductCatalogEntry",
  {
    productId: uuid("productId").primaryKey().$type<ProductId>(),
    /** A random key made with the group and never reused. A group is a brand and a key; null is ungrouped. */
    groupKey: uuid("groupKey"),
    facts: jsonb("facts").$type<ProductGroupFacts>().notNull().default({}),
    /** Hash of the Product columns this row was placed from; stale when they move on. */
    factsHash: text("factsHash").notNull(),
    /** The `Answer` that placed it; null when no model was asked. */
    answerHash: text("answerHash"),
    /** The last backfill Run that changed it and was not undone. Any at all lets Cubby place Products by itself. */
    runId: uuid("runId").$type<RunId>(),
    /** Which CatalogTable in its category this Product sits in; null when unplaced ("Other"). */
    tableId: uuid("tableId"),
    /** Verified spec cells keyed by CatalogTable column key. */
    cells: jsonb("cells").$type<CatalogCells>().notNull().default({}),
    /** Hash of the Product columns its table/cells were placed from; stale when they move on. */
    cellsHash: text("cellsHash").notNull().default(""),
    /** The `Answer` that placed its table/cells; null when no model was asked. */
    catalogAnswerHash: text("catalogAnswerHash"),
    /** The last catalog backfill Run that changed its table/cells and was not undone. */
    catalogRunId: uuid("catalogRunId").$type<RunId>(),
    createdAt: timestamp("createdAt", { mode: "date" }).notNull().defaultNow(),
    updatedAt: timestamp("updatedAt", { mode: "date" }).notNull().defaultNow(),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      name: [
        "ProductCatalogEntry",
        "productId",
        getTableName(product),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.productId],
      foreignColumns: [product.id],
    }).onDelete("cascade"),
    foreignKey({
      name: [
        "ProductCatalogEntry",
        "tableId",
        getTableName(catalogTable),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.tableId],
      foreignColumns: [catalogTable.id],
    }).onDelete("set null"),
    index("ProductCatalogEntry_groupKey_idx")
      .on(table.groupKey)
      .where(sql`${table.groupKey} IS NOT NULL`),
    index("ProductCatalogEntry_tableId_idx")
      .on(table.tableId)
      .where(sql`${table.tableId} IS NOT NULL`),
  ],
);

export const recipeSection = pgTable(
  "RecipeSection",
  {
    id: pkUuid(),
    recipeId: uuid("recipeId").notNull().$type<RecipeId>(),
    name: text("name"),
    ...baseTimestamps(),
    ...softDeletedAt(),
    instructions: jsonb("instructions")
      .notNull()
      .$type<StoredRecipeInstruction[]>()
      .default(sql`'[]'::jsonb`),
    sortOrder: integer("sortOrder"),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      name: ["RecipeSection", "recipeId", getTableName(recipe), "id", "fk"]
        .join("_")
        .slice(0, 63),
      columns: [table.recipeId],
      foreignColumns: [recipe.id],
    }),
    index("RecipeSection_recipeId_idx").on(table.recipeId),
    index("RecipeSection_createdAt_idx").on(table.createdAt),
  ],
);

export const recipeSectionIngredient = pgTable(
  "RecipeSectionIngredient",
  {
    id: pkUuid(),
    recipeSectionId: uuid("recipeSectionId").notNull(),
    // A line or option names exactly one target: an Ingredient or a sub-recipe.
    ingredientId: uuid("ingredientId").$type<IngredientId>(),
    subRecipeId: uuid("subRecipeId").$type<RecipeId>(),
    amounts: jsonb("amounts")
      .notNull()
      .$type<Amount[]>()
      .default(sql`'[]'::jsonb`),
    rawLine: text("rawLine"),
    modifier: text("modifier"),
    parserVersion: text("parserVersion"),
    optional: boolean("optional").notNull().default(false),
    usage: text("usage").$type<IngredientUsage>(),
    form: text("form"),
    densityQualifier: text("densityQualifier").$type<DensityQualifier>(),
    itemsRelation: text("itemsRelation").$type<ItemsRelation>(),
    quantity: jsonb("quantity").$type<StoredIngredientQuantity>(),
    parseQuality: jsonb("parseQuality").$type<StoredParseQuality>(),
    retainedFraction: doublePrecision("retainedFraction"),
    sortOrder: integer("sortOrder"),
    ...baseTimestamps(),
    ...softDeletedAt(),
  },
  (table): PgTableExtraConfigValue[] => [
    check(
      "RecipeSectionIngredient_retainedFraction_check",
      sql`${table.retainedFraction} IS NULL OR (${table.retainedFraction} > 0 AND ${table.retainedFraction} <= 1)`,
    ),
    foreignKey({
      name: [
        "RecipeSectionIngredient",
        "recipeSectionId",
        getTableName(recipeSection),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.recipeSectionId],
      foreignColumns: [recipeSection.id],
    }),
    foreignKey({
      name: [
        "RecipeSectionIngredient",
        "ingredientId",
        getTableName(ingredient),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.ingredientId],
      foreignColumns: [ingredient.id],
    }),
    foreignKey({
      name: [
        "RecipeSectionIngredient",
        "subRecipeId",
        getTableName(recipe),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.subRecipeId],
      foreignColumns: [recipe.id],
    }),
    check(
      "RecipeSectionIngredient_target_xor_check",
      sql`(${table.ingredientId} IS NULL) <> (${table.subRecipeId} IS NULL)`,
    ),
    index("RecipeSectionIngredient_recipeSectionId_idx").on(
      table.recipeSectionId,
    ),
    index("RecipeSectionIngredient_ingredientId_idx").on(table.ingredientId),
    index("RecipeSectionIngredient_subRecipeId_idx").on(table.subRecipeId),
    index("RecipeSectionIngredient_parserVersion_idx").on(table.parserVersion),
  ],
);

export const recipeSectionIngredientOption = pgTable(
  "RecipeSectionIngredientOption",
  {
    id: pkUuid(),
    recipeSectionIngredientId: uuid("recipeSectionIngredientId").notNull(),
    sortOrder: integer("sortOrder").notNull().default(0),
    // A line or option names exactly one target: an Ingredient or a sub-recipe.
    ingredientId: uuid("ingredientId").$type<IngredientId>(),
    subRecipeId: uuid("subRecipeId").$type<RecipeId>(),
    amounts: jsonb("amounts")
      .notNull()
      .$type<Amount[]>()
      .default(sql`'[]'::jsonb`),
    quantity: jsonb("quantity").$type<StoredIngredientQuantity>(),
    modifier: text("modifier"),
    ...baseTimestamps(),
    ...softDeletedAt(),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      name: [
        "RecipeSectionIngredientOption",
        "recipeSectionIngredientId",
        getTableName(recipeSectionIngredient),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.recipeSectionIngredientId],
      foreignColumns: [recipeSectionIngredient.id],
    }).onDelete("cascade"),
    foreignKey({
      name: [
        "RecipeSectionIngredientOption",
        "ingredientId",
        getTableName(ingredient),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.ingredientId],
      foreignColumns: [ingredient.id],
    }),
    foreignKey({
      name: [
        "RecipeSectionIngredientOption",
        "subRecipeId",
        getTableName(recipe),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.subRecipeId],
      foreignColumns: [recipe.id],
    }),
    check(
      "RecipeSectionIngredientOption_target_xor_check",
      sql`(${table.ingredientId} IS NULL) <> (${table.subRecipeId} IS NULL)`,
    ),
    index("RecipeSectionIngredientOption_lineId_idx").on(
      table.recipeSectionIngredientId,
    ),
    index("RecipeSectionIngredientOption_ingredientId_idx").on(
      table.ingredientId,
    ),
    index("RecipeSectionIngredientOption_subRecipeId_idx").on(
      table.subRecipeId,
    ),
    uniqueIndex("RecipeSectionIngredientOption_line_ingredient_key")
      .on(table.recipeSectionIngredientId, table.ingredientId)
      .where(sql`${table.deletedAt} IS NULL`),
    uniqueIndex("RecipeSectionIngredientOption_line_subRecipe_key")
      .on(table.recipeSectionIngredientId, table.subRecipeId)
      .where(
        sql`${table.deletedAt} IS NULL AND ${table.subRecipeId} IS NOT NULL`,
      ),
  ],
);

export const mealRecipe = pgTable(
  "MealRecipe",
  {
    id: uuid("id")
      .primaryKey()
      .$type<MealRecipeId>()
      .default(sql`gen_random_uuid()`),
    mealId: uuid("mealId").notNull().$type<MealId>(),
    recipeId: uuid("recipeId").notNull().$type<RecipeId>(),
    scale: real("scale").notNull().default(1),
    sortOrder: integer("sortOrder"),
    estimatedYieldGrams: integer("estimatedYieldGrams"),
    actualYieldGrams: integer("actualYieldGrams"),
    yieldDetails: jsonb("yieldDetails").$type<MealRecipeYieldDetails>(),
    cookNote: text("cookNote"),
    sharedGrams: integer("sharedGrams").notNull().default(0),
    closedAt: timestamp("closedAt", { mode: "date" }),
    decisions: jsonb("decisions").$type<RecipeDecisions>(),
    // Decision-adjusted recipe totals (unscaled), stored only while `decisions`
    // affect cost/nutrition. `decisionTotalsComputedAt IS NULL` with decisions
    // set marks the row stale for the derived catch-up drain.
    decisionTotals: jsonb("decisionTotals").$type<StoredRecipeTotals>(),
    decisionTotalsComputedAt: timestamp("decisionTotalsComputedAt", {
      mode: "date",
    }),
    ...baseTimestamps(),
    ...softDeletedAt(),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      name: ["MealRecipe", "mealId", getTableName(meal), "id", "fk"]
        .join("_")
        .slice(0, 63),
      columns: [table.mealId],
      foreignColumns: [meal.id],
    }),
    foreignKey({
      name: ["MealRecipe", "recipeId", getTableName(recipe), "id", "fk"]
        .join("_")
        .slice(0, 63),
      columns: [table.recipeId],
      foreignColumns: [recipe.id],
    }),
    index("MealRecipe_mealId_idx").on(table.mealId),
    index("MealRecipe_recipeId_idx").on(table.recipeId),
    index("MealRecipe_decisionTotals_stale_idx")
      .on(table.id)
      .where(
        sql`${table.decisions} IS NOT NULL AND ${table.decisionTotalsComputedAt} IS NULL AND ${table.deletedAt} IS NULL`,
      ),
    check(
      "MealRecipe_estimatedYieldGrams_check",
      sql`${table.estimatedYieldGrams} IS NULL OR ${table.estimatedYieldGrams} > 0`,
    ),
    check(
      "MealRecipe_actualYieldGrams_check",
      sql`${table.actualYieldGrams} IS NULL OR ${table.actualYieldGrams} > 0`,
    ),
    check("MealRecipe_sharedGrams_check", sql`${table.sharedGrams} >= 0`),
  ],
);

export const mealRecipePortion = pgTable(
  "MealRecipePortion",
  {
    id: uuid("id")
      .primaryKey()
      .$type<MealRecipePortionId>()
      .default(sql`gen_random_uuid()`),
    mealRecipeId: uuid("mealRecipeId").notNull().$type<MealRecipeId>(),
    mealId: uuid("mealId").notNull().$type<MealId>(),
    ledgerPartyId: uuid("ledgerPartyId").notNull().$type<LedgerPartyId>(),
    amountValue: doublePrecision("amountValue").notNull(),
    amountUnit: text("amountUnit").notNull(),
    confirmedAt: timestamp("confirmedAt", { mode: "date" }),
    intakeIntent: text("intakeIntent").$type<MealIntakeIntent>(),
    intakeUpdatedAt: timestamp("intakeUpdatedAt", { mode: "date" }),
    ...baseTimestamps(),
    ...softDeletedAt(),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      name: [
        "MealRecipePortion",
        "mealRecipeId",
        getTableName(mealRecipe),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.mealRecipeId],
      foreignColumns: [mealRecipe.id],
    }).onDelete("cascade"),
    foreignKey({
      name: ["MealRecipePortion", "mealId", getTableName(meal), "id", "fk"]
        .join("_")
        .slice(0, 63),
      columns: [table.mealId],
      foreignColumns: [meal.id],
    }),
    foreignKey({
      name: [
        "MealRecipePortion",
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
    uniqueIndex("MealRecipePortion_live_source_target_eater_key")
      .on(table.mealRecipeId, table.mealId, table.ledgerPartyId)
      .where(sql`${table.deletedAt} IS NULL`),
    index("MealRecipePortion_mealRecipeId_idx").on(table.mealRecipeId),
    index("MealRecipePortion_mealId_idx").on(table.mealId),
    index("MealRecipePortion_ledgerPartyId_idx").on(table.ledgerPartyId),
    check(
      "MealRecipePortion_amount_check",
      sql`
  (${table.amountValue} IS NULL AND ${table.amountUnit} IS NULL) OR (
    ${table.amountValue} IS NOT NULL AND ${table.amountUnit} IS NOT NULL
    AND ${table.amountValue} > 0 AND ${table.amountValue} < 'Infinity'::double precision
    AND length(trim(${table.amountUnit})) > 0 AND ${table.amountUnit} = trim(${table.amountUnit})
  )
`,
    ),
    check(
      "MealRecipePortion_intakeIntent_check",
      sql`${table.intakeIntent} IS NULL OR ${table.intakeIntent} IN (${sqlEnumConstant(mealIntakeIntentValues, "logged")}, ${sqlEnumConstant(mealIntakeIntentValues, "planned")}, ${sqlEnumConstant(mealIntakeIntentValues, "skipped")})`,
    ),
  ],
);

export const mealFoodEntry = pgTable(
  "MealFoodEntry",
  {
    id: uuid("id")
      .primaryKey()
      .$type<MealFoodEntryId>()
      .default(sql`gen_random_uuid()`),
    mealId: uuid("mealId").notNull().$type<MealId>(),
    ledgerPartyId: uuid("ledgerPartyId").notNull().$type<LedgerPartyId>(),
    sourceKind: text("sourceKind")
      .notNull()
      .$type<"ingredient" | "product" | "manual">(),
    ingredientId: uuid("ingredientId").$type<IngredientId>(),
    productId: uuid("productId").$type<ProductId>(),
    amountValue: doublePrecision("amountValue"),
    amountUnit: text("amountUnit"),
    name: text("name"),
    nutrients: jsonb("nutrients").$type<StoredMealFoodNutrients>(),
    isEstimate: boolean("isEstimate").notNull().default(false),
    // What was originally recorded. Reads never convert or calculate from it.
    evidence: jsonb("evidence").$type<StoredMealEntryEvidence>(),
    intakeIntent: text("intakeIntent").$type<MealIntakeIntent>(),
    intakeUpdatedAt: timestamp("intakeUpdatedAt", { mode: "date" }),
    ...baseTimestamps(),
    ...softDeletedAt(),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      name: ["MealFoodEntry", "mealId", getTableName(meal), "id", "fk"]
        .join("_")
        .slice(0, 63),
      columns: [table.mealId],
      foreignColumns: [meal.id],
    }),
    foreignKey({
      name: [
        "MealFoodEntry",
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
        "MealFoodEntry",
        "ingredientId",
        getTableName(ingredient),
        "id",
        "fk",
      ]
        .join("_")
        .slice(0, 63),
      columns: [table.ingredientId],
      foreignColumns: [ingredient.id],
    }),
    foreignKey({
      name: ["MealFoodEntry", "productId", getTableName(product), "id", "fk"]
        .join("_")
        .slice(0, 63),
      columns: [table.productId],
      foreignColumns: [product.id],
    }),
    index("MealFoodEntry_mealId_idx").on(table.mealId),
    index("MealFoodEntry_ledgerPartyId_idx").on(table.ledgerPartyId),
    index("MealFoodEntry_ingredientId_idx").on(table.ingredientId),
    index("MealFoodEntry_productId_idx").on(table.productId),
    check(
      "MealFoodEntry_amount_check",
      sql`
  (${table.amountValue} IS NULL AND ${table.amountUnit} IS NULL) OR (
    ${table.amountValue} IS NOT NULL AND ${table.amountUnit} IS NOT NULL
    AND ${table.amountValue} > 0 AND ${table.amountValue} < 'Infinity'::double precision
    AND length(trim(${table.amountUnit})) > 0 AND ${table.amountUnit} = trim(${table.amountUnit})
  )
`,
    ),
    check(
      "MealFoodEntry_source_check",
      sql`(${table.sourceKind} = ${sqlEnumConstant(mealFoodSourceKind, "ingredient")} AND ${table.ingredientId} IS NOT NULL AND ${table.productId} IS NULL AND ${table.amountValue} IS NOT NULL AND ${table.name} IS NULL AND ${table.nutrients} IS NULL) OR (${table.sourceKind} = ${sqlEnumConstant(mealFoodSourceKind, "product")} AND ${table.ingredientId} IS NULL AND ${table.productId} IS NOT NULL AND ${table.amountValue} IS NOT NULL AND ${table.name} IS NULL AND ${table.nutrients} IS NULL) OR (${table.sourceKind} = ${sqlEnumConstant(mealFoodSourceKind, "manual")} AND ${table.ingredientId} IS NULL AND ${table.productId} IS NULL AND length(trim(${table.name})) > 0 AND ${table.name} IS NOT NULL AND ${table.nutrients} IS NOT NULL AND jsonb_typeof(${table.nutrients}) = 'object' AND ${table.nutrients} <> '{}'::jsonb)`,
    ),
    check(
      "MealFoodEntry_evidence_check",
      sql`${table.evidence} IS NULL OR (jsonb_typeof(${table.evidence}) = 'object' AND ${table.evidence} <> '{}'::jsonb)`,
    ),
    check(
      "MealFoodEntry_intakeIntent_check",
      sql`${table.intakeIntent} IS NULL OR ${table.intakeIntent} IN (${sqlEnumConstant(mealIntakeIntentValues, "logged")}, ${sqlEnumConstant(mealIntakeIntentValues, "planned")}, ${sqlEnumConstant(mealIntakeIntentValues, "skipped")})`,
    ),
  ],
);
