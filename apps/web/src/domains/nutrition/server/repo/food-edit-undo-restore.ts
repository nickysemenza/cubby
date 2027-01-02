import type {
  IngredientId,
  ProductId,
  RecipeId,
} from "@cubby/schemas/identifiers";
import { NUTRITION_TOTALS_CALCULATION_VERSION } from "@cubby/schemas/nutrition";
import type { RecipeDecisions } from "@cubby/schemas/recipe-shared";
import { and, eq, inArray, sql } from "drizzle-orm";
import { uniq } from "es-toolkit";

import {
  commitMealRecipeDecisionTotals,
  prepareMealRecipeDecisionTotals,
} from "~/domains/meal/server/repo/decision-totals";
import type { RecipeCostingService } from "~/domains/recipe/server/repo/recipe-costing";
import { selectStaleRecipeIds } from "~/domains/recipe/server/repo/totals";
import type { Database, DrizzleTransaction } from "~/server/db";
import { textArrayParam } from "~/server/db/helpers/array-param";
import {
  databaseForTransaction,
  unwrapDb,
  withTransaction,
} from "~/server/db/helpers/core";
import { mealRecipeAffectingDecisionsSql } from "~/server/db/helpers/meal-recipe-totals";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import {
  cookbook,
  ingredient,
  product,
  productUnitMappings,
  recipe,
  recipeSection,
  recipeSectionIngredient,
  recipeSectionIngredientOption,
} from "~/server/db/schema";
import {
  contributingCaptureTables,
  rebuildDeclarations,
  requestDerivedCatchUp,
} from "~/server/generic/derived/repo/rebuild";
import {
  captureSourceRevisionFence,
  publishFencedProjectionObligation,
  StaleSourceRevision,
  withoutDerivedCapture,
} from "~/server/generic/derived/repo/write-capture";

import {
  pickRecipeLineColumns,
  type FoodEditEntityKind,
  type RecipeUndoSnapshot,
  type StoredUnitMappingSnapshot,
} from "./food-edit-undo-types";

export type RecalculationServicePort = {
  recipeCosting: Pick<
    RecipeCostingService,
    "recompute" | "computeTotalsWithDecisions"
  >;
};

async function findParentRecipeClosure(
  db: Database | DrizzleTransaction,
  seedRecipeIds: readonly RecipeId[],
): Promise<RecipeId[]> {
  const uniqueSeeds = uniq([...seedRecipeIds]);
  if (uniqueSeeds.length === 0) return [];
  const { rows } = await unwrapDb(db).execute<{ id: RecipeId }>(sql`
    WITH RECURSIVE edges("parentId", "childId") AS (
      SELECT rs."recipeId" AS "parentId", rsi."subRecipeId" AS "childId"
      FROM "RecipeSectionIngredient" rsi
      JOIN "RecipeSection" rs ON rs.id = rsi."recipeSectionId" AND ${notDeleted("rs")}
      JOIN "Recipe" r ON r.id = rs."recipeId" AND ${notDeleted("r")}
      WHERE ${notDeleted("rsi")} AND rsi."subRecipeId" IS NOT NULL
      UNION
      SELECT rs."recipeId" AS "parentId", opt."subRecipeId" AS "childId"
      FROM "RecipeSectionIngredientOption" opt
      JOIN "RecipeSectionIngredient" rsi ON rsi.id = opt."recipeSectionIngredientId" AND ${notDeleted("rsi")}
      JOIN "RecipeSection" rs ON rs.id = rsi."recipeSectionId" AND ${notDeleted("rs")}
      JOIN "Recipe" r ON r.id = rs."recipeId" AND ${notDeleted("r")}
      WHERE ${notDeleted("opt")} AND opt."subRecipeId" IS NOT NULL
    ),
    closure(id) AS (
      SELECT unnest(${uuidArrayParam(uniqueSeeds)}) AS id
      UNION
      SELECT e."parentId" AS id
      FROM closure c
      JOIN edges e ON e."childId" = c.id
    )
    SELECT id FROM closure ORDER BY id
  `);
  return rows.map((row) => row.id);
}

export async function findAffectedRecipeIds(
  db: Database | DrizzleTransaction,
  entityKind: FoodEditEntityKind,
  entityId: string,
  extraIngredientIds: readonly IngredientId[] = [],
): Promise<RecipeId[]> {
  if (entityKind === "recipe") {
    return findParentRecipeClosure(db, [entityId as RecipeId]);
  }
  const ingredientIds = new Set<IngredientId>(extraIngredientIds);
  if (entityKind === "ingredient") {
    ingredientIds.add(entityId as IngredientId);
  } else {
    const [row] = await unwrapDb(db)
      .select({ ingredientId: product.ingredientId })
      .from(product)
      .where(and(eq(product.id, entityId as ProductId), notDeleted(product)))
      .limit(1);
    if (row?.ingredientId) ingredientIds.add(row.ingredientId);
  }
  if (ingredientIds.size === 0) return [];
  const { rows } = await unwrapDb(db).execute<{ id: RecipeId }>(sql`
    WITH base(id) AS (
      SELECT unnest(${uuidArrayParam([...ingredientIds])}) AS id
    ),
    ing(id) AS (
      SELECT id FROM base
      UNION
      SELECT d.id FROM "Ingredient" d
      JOIN base ON base.id = d."derivedFromIngredientId"
      WHERE ${notDeleted("d")}
    )
    SELECT DISTINCT rs."recipeId" AS id
    FROM "RecipeSectionIngredient" rsi
    JOIN "RecipeSection" rs ON rs.id = rsi."recipeSectionId" AND ${notDeleted("rs")}
    JOIN "Recipe" r ON r.id = rs."recipeId" AND ${notDeleted("r")}
    WHERE ${notDeleted("rsi")} AND rsi."ingredientId" IN (SELECT id FROM ing)
    UNION
    SELECT DISTINCT rs."recipeId" AS id
    FROM "RecipeSectionIngredientOption" opt
    JOIN "RecipeSectionIngredient" rsi ON rsi.id = opt."recipeSectionIngredientId" AND ${notDeleted("rsi")}
    JOIN "RecipeSection" rs ON rs.id = rsi."recipeSectionId" AND ${notDeleted("rs")}
    JOIN "Recipe" r ON r.id = rs."recipeId" AND ${notDeleted("r")}
    WHERE ${notDeleted("opt")} AND ${notDeleted("rsi")} AND opt."ingredientId" IN (SELECT id FROM ing)
  `);
  return findParentRecipeClosure(
    db,
    rows.map((row) => row.id),
  );
}

async function findAffectedStaleMealRecipeIds(
  db: Database | DrizzleTransaction,
  recipeIds: readonly RecipeId[],
  subject: {
    entityKind: FoodEditEntityKind;
    shortcode: string;
    ingredientShortcodes?: readonly string[];
  },
): Promise<string[]> {
  const loweredIngredients = uniq(
    (subject.ingredientShortcodes ?? []).map((code) => code.toLowerCase()),
  );
  const conditions = [];
  if (recipeIds.length > 0) {
    conditions.push(sql`mr."recipeId" = ANY(${uuidArrayParam(recipeIds)})`);
  }
  if (subject.entityKind === "product") {
    conditions.push(sql`EXISTS (
      SELECT 1 FROM jsonb_each(mr.decisions) d
      WHERE lower(d.value ->> 'productId') = ${subject.shortcode.toLowerCase()}
    )`);
  }
  if (loweredIngredients.length > 0) {
    conditions.push(sql`EXISTS (
      SELECT 1 FROM jsonb_each(mr.decisions) d
      WHERE lower(d.value ->> 'substituteIngredientId') = ANY(${textArrayParam(loweredIngredients)})
    )`);
  }
  if (conditions.length === 0) return [];
  const { rows } = await unwrapDb(db).execute<{ id: string }>(sql`
    SELECT mr.id::text AS id
    FROM "MealRecipe" mr
    JOIN "Recipe" r ON r.id = mr."recipeId"
    WHERE mr.decisions IS NOT NULL
      AND ${notDeleted("mr")}
      AND ${notDeleted("r")}
      AND (
        mr."decisionTotalsComputedAt" IS NULL
        OR CASE
          WHEN mr."decisionTotals" IS NULL THEN ${mealRecipeAffectingDecisionsSql(sql`mr.decisions`)}
          ELSE mr."decisionTotals" ->> 'calculationVersion' IS DISTINCT FROM ${String(NUTRITION_TOTALS_CALCULATION_VERSION)}
        END
      )
      AND (${sql.join(conditions, sql` OR `)})
    ORDER BY mr.id
  `);
  return rows.map((row) => row.id);
}

export async function inspectRecalculationState(
  db: Database | DrizzleTransaction,
  input: {
    entityKind: FoodEditEntityKind;
    entityId: string;
    shortcode: string;
    extraIngredientIds?: readonly IngredientId[];
    ingredientShortcodes?: readonly string[];
  },
) {
  const affectedRecipeIds = await findAffectedRecipeIds(
    db,
    input.entityKind,
    input.entityId,
    input.extraIngredientIds,
  );
  const staleRecipeIds = await selectStaleRecipeIds(db, affectedRecipeIds);
  const staleMealRecipeIds = await findAffectedStaleMealRecipeIds(
    db,
    affectedRecipeIds,
    {
      entityKind: input.entityKind,
      shortcode: input.shortcode,
      ingredientShortcodes: input.ingredientShortcodes,
    },
  );
  return {
    affectedRecipeIds,
    staleRecipeIds,
    staleMealRecipeIds,
  };
}

export async function runRecalculationForSubject(
  db: Database,
  input: {
    entityKind: FoodEditEntityKind;
    entityId: string;
    shortcode: string;
    extraIngredientIds?: readonly IngredientId[];
    ingredientShortcodes?: readonly string[];
  },
  services: RecalculationServicePort,
): Promise<{
  recomputedRecipes: number;
  recomputedMealRecipes: number;
  pendingRecipeCount: number;
  pendingMealRecipeCount: number;
  error?: string;
}> {
  let initial: Awaited<ReturnType<typeof inspectRecalculationState>> | null =
    null;
  try {
    initial = await inspectRecalculationState(db, input);
    if (
      initial.staleRecipeIds.length === 0 &&
      initial.staleMealRecipeIds.length === 0
    ) {
      return {
        recomputedRecipes: 0,
        recomputedMealRecipes: 0,
        pendingRecipeCount: 0,
        pendingMealRecipeCount: 0,
      };
    }
    let recomputedRecipes = 0;
    if (initial.staleRecipeIds.length > 0) {
      recomputedRecipes = await services.recipeCosting.recompute(
        initial.staleRecipeIds,
      );
    }
    const postRecipe = await inspectRecalculationState(db, input);
    let recomputedMealRecipes = 0;
    if (postRecipe.staleMealRecipeIds.length > 0) {
      const recipeTotalsDecl = rebuildDeclarations().find(
        (entry) => entry.compute === "recipe.totals",
      );
      const mealDecisionTables = [
        ...new Set([
          ...(recipeTotalsDecl
            ? contributingCaptureTables(recipeTotalsDecl)
            : [
                "EntityExternalId",
                "Ingredient",
                "Product",
                "ProductUnitMapping",
                "Recipe",
                "RecipeSection",
                "RecipeSectionIngredient",
                "RecipeSectionIngredientOption",
              ]),
          "MealRecipe",
        ]),
      ].sort();
      const fence = await captureSourceRevisionFence(
        db,
        mealDecisionTables,
        [],
        undefined,
        { trackDrainXmin: true },
      );
      const prepared = await prepareMealRecipeDecisionTotals(
        db,
        services.recipeCosting,
        postRecipe.staleMealRecipeIds,
      );
      try {
        recomputedMealRecipes = await withTransaction(db, (tx) =>
          publishFencedProjectionObligation(tx, fence, () =>
            withoutDerivedCapture(tx, () =>
              commitMealRecipeDecisionTotals(
                databaseForTransaction(tx),
                prepared,
              ),
            ),
          ),
        );
      } catch (error) {
        if (error instanceof StaleSourceRevision) {
          await requestDerivedCatchUp(db);
          recomputedMealRecipes = 0;
        } else {
          throw error;
        }
      }
    }
    const after = await inspectRecalculationState(db, input);
    return {
      recomputedRecipes,
      recomputedMealRecipes,
      pendingRecipeCount: after.staleRecipeIds.length,
      pendingMealRecipeCount: after.staleMealRecipeIds.length,
    };
  } catch (error) {
    let after: Awaited<ReturnType<typeof inspectRecalculationState>> | null;
    try {
      after = await inspectRecalculationState(db, input);
    } catch {
      // SILENT: Undo already committed; surface the original recalculation error below with pending fallback counts.
      after = null;
    }
    const fallbackRecipes = Math.max(
      after?.staleRecipeIds.length ?? 0,
      initial?.staleRecipeIds.length ?? 0,
    );
    const fallbackMealRecipes = Math.max(
      after?.staleMealRecipeIds.length ?? 0,
      initial?.staleMealRecipeIds.length ?? 0,
    );
    return {
      recomputedRecipes: 0,
      recomputedMealRecipes: 0,
      pendingRecipeCount: fallbackRecipes,
      pendingMealRecipeCount: fallbackMealRecipes,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function restoreProductUnitMappings(
  tx: DrizzleTransaction,
  productId: ProductId,
  beforeMappings: readonly StoredUnitMappingSnapshot[],
): Promise<void> {
  const client = unwrapDb(tx);
  const existing = await client
    .select({ id: productUnitMappings.id })
    .from(productUnitMappings)
    .where(eq(productUnitMappings.productId, productId));
  const existingIds = new Set(existing.map((row) => row.id));
  const keepIds = new Set(beforeMappings.map((row) => row.id));
  const removedIds: string[] = [];
  for (const id of existingIds) {
    if (!keepIds.has(id)) removedIds.push(id);
  }
  if (removedIds.length > 0) {
    await client
      .delete(productUnitMappings)
      .where(inArray(productUnitMappings.id, removedIds));
  }

  for (const row of beforeMappings) {
    if (existingIds.has(row.id)) {
      await client
        .update(productUnitMappings)
        .set({
          aValue: row.aValue,
          aUnit: row.aUnit,
          bValue: row.bValue,
          bUnit: row.bUnit,
          source: row.source,
          deletedAt: null,
          updatedAt: new Date(),
        })
        .where(eq(productUnitMappings.id, row.id));
    } else {
      await client.insert(productUnitMappings).values({
        id: row.id,
        productId,
        aValue: row.aValue,
        aUnit: row.aUnit,
        bValue: row.bValue,
        bUnit: row.bUnit,
        source: row.source,
      });
    }
  }
}

export async function loadRecipePreparationDecisions(
  tx: DrizzleTransaction,
  recipeId: RecipeId,
): Promise<
  Array<{
    mealRecipeId: string;
    mealShortcode: string;
    mealDate: string;
    mealType: string | null;
    decisions: RecipeDecisions;
  }>
> {
  const parentClosure = await findParentRecipeClosure(tx, [recipeId]);
  if (parentClosure.length === 0) return [];
  const { rows } = await unwrapDb(tx).execute<{
    mealRecipeId: string;
    mealShortcode: string;
    mealDate: string;
    mealType: string | null;
    decisions: RecipeDecisions;
  }>(sql`
    SELECT
      mr.id::text AS "mealRecipeId",
      m.shortcode AS "mealShortcode",
      m.date::text AS "mealDate",
      m."mealType" AS "mealType",
      mr.decisions AS decisions
    FROM "MealRecipe" mr
    JOIN "Meal" m ON m.id = mr."mealId" AND ${notDeleted("m")}
    WHERE mr."recipeId" = ANY(${uuidArrayParam(parentClosure)})
      AND mr.decisions IS NOT NULL
      AND ${notDeleted("mr")}
    ORDER BY m.date DESC, mr.id ASC
  `);
  return rows;
}

export async function checkLiveRecipeTargets(
  tx: DrizzleTransaction,
  before: RecipeUndoSnapshot,
): Promise<
  Array<{
    entity: "ingredient" | "recipe" | "cookbook";
    id: string;
    detail: string;
  }>
> {
  const client = unwrapDb(tx);
  const ingredientIds = new Set<IngredientId>();
  const recipeIds = new Set<RecipeId>();
  if (before.recipe.defaultSubstituteIngredientId) {
    ingredientIds.add(before.recipe.defaultSubstituteIngredientId);
  }
  if (before.recipe.forkedFromRecipeId) {
    recipeIds.add(before.recipe.forkedFromRecipeId);
  }
  for (const section of before.sections) {
    for (const line of section.ingredients) {
      if (line.ingredientId) ingredientIds.add(line.ingredientId);
      if (line.subRecipeId) recipeIds.add(line.subRecipeId);
      for (const opt of line.options) {
        if (opt.ingredientId) ingredientIds.add(opt.ingredientId);
        if (opt.subRecipeId) recipeIds.add(opt.subRecipeId);
      }
    }
  }

  const missing: Array<{
    entity: "ingredient" | "recipe" | "cookbook";
    id: string;
    detail: string;
  }> = [];

  const appendMissing = (
    expectedIds: ReadonlySet<string>,
    liveRows: readonly { id: string }[],
    entity: "ingredient" | "recipe",
    detail: string,
  ) => {
    const liveSet = new Set(liveRows.map((row) => row.id));
    for (const id of expectedIds) {
      if (!liveSet.has(id)) missing.push({ entity, id, detail });
    }
  };

  if (ingredientIds.size > 0) {
    const live = await client
      .select({ id: ingredient.id })
      .from(ingredient)
      .where(
        and(inArray(ingredient.id, [...ingredientIds]), notDeleted(ingredient)),
      );
    appendMissing(
      ingredientIds,
      live,
      "ingredient",
      "An ingredient from the previous version was deleted.",
    );
  }

  if (recipeIds.size > 0) {
    const live = await client
      .select({ id: recipe.id })
      .from(recipe)
      .where(and(inArray(recipe.id, [...recipeIds]), notDeleted(recipe)));
    appendMissing(
      recipeIds,
      live,
      "recipe",
      "A linked recipe from the previous version was deleted.",
    );
  }

  if (before.recipe.cookbookId) {
    const [liveBook] = await client
      .select({ id: cookbook.id })
      .from(cookbook)
      .where(
        and(eq(cookbook.id, before.recipe.cookbookId), notDeleted(cookbook)),
      )
      .limit(1);
    if (!liveBook) {
      missing.push({
        entity: "cookbook",
        id: before.recipe.cookbookId,
        detail: "The previous cookbook was deleted.",
      });
    }
  }

  return missing;
}

/**
 * Restore a recipe's exact scalar fields, sections, instructions, ingredient
 * lines, and alternative options while preserving exact prior row UUIDs.
 */
export async function restoreRecipeSnapshot(
  tx: DrizzleTransaction,
  recipeId: RecipeId,
  before: RecipeUndoSnapshot,
): Promise<void> {
  const client = unwrapDb(tx);
  const currentSections = await client
    .select({ id: recipeSection.id })
    .from(recipeSection)
    .where(eq(recipeSection.recipeId, recipeId));
  const currentSectionIds = new Set(currentSections.map((row) => row.id));

  const currentLines =
    currentSectionIds.size > 0
      ? await client
          .select({ id: recipeSectionIngredient.id })
          .from(recipeSectionIngredient)
          .where(
            inArray(recipeSectionIngredient.recipeSectionId, [
              ...currentSectionIds,
            ]),
          )
      : [];
  const currentLineIds = new Set(currentLines.map((row) => row.id));

  const beforeSectionIds = new Set(before.sections.map((s) => s.id));
  const beforeLineIds = new Set(
    before.sections.flatMap((s) => s.ingredients.map((l) => l.id)),
  );

  // 1. Remove all current options (we reinsert exact `before` options with IDs).
  if (currentLineIds.size > 0) {
    await client
      .delete(recipeSectionIngredientOption)
      .where(
        inArray(recipeSectionIngredientOption.recipeSectionIngredientId, [
          ...currentLineIds,
        ]),
      );
  }

  // 2. Remove lines that did not exist in `before`.
  const linesToDelete = [...currentLineIds].filter(
    (id) => !beforeLineIds.has(id),
  );
  if (linesToDelete.length > 0) {
    await client
      .delete(recipeSectionIngredient)
      .where(inArray(recipeSectionIngredient.id, linesToDelete));
  }

  // 3. Upsert every `before` section with its exact ID and original createdAt
  //    ordering key before updating lines that might move back to it.
  const now = new Date();
  for (const section of before.sections) {
    const sectionCreatedAt = section.createdAt
      ? new Date(section.createdAt)
      : undefined;
    if (currentSectionIds.has(section.id)) {
      await client
        .update(recipeSection)
        .set({
          name: section.name,
          sortOrder: section.sortOrder,
          instructions: section.instructions,
          ...(sectionCreatedAt ? { createdAt: sectionCreatedAt } : {}),
          deletedAt: null,
          updatedAt: now,
        })
        .where(eq(recipeSection.id, section.id));
    } else {
      await client.insert(recipeSection).values({
        id: section.id,
        recipeId,
        name: section.name,
        sortOrder: section.sortOrder,
        instructions: section.instructions,
        ...(sectionCreatedAt ? { createdAt: sectionCreatedAt } : {}),
      });
    }
  }

  // 4. Upsert every `before` line with its exact ID, createdAt, and full provenance.
  for (const section of before.sections) {
    for (const line of section.ingredients) {
      const lineCreatedAt = line.createdAt
        ? new Date(line.createdAt)
        : undefined;
      const lineValues = {
        recipeSectionId: section.id,
        ...pickRecipeLineColumns(line),
        ...(lineCreatedAt ? { createdAt: lineCreatedAt } : {}),
      };
      if (currentLineIds.has(line.id)) {
        await client
          .update(recipeSectionIngredient)
          .set({ ...lineValues, deletedAt: null, updatedAt: now })
          .where(eq(recipeSectionIngredient.id, line.id));
      } else {
        await client.insert(recipeSectionIngredient).values({
          id: line.id,
          ...lineValues,
        });
      }
    }
  }

  // 5. Delete sections that did not exist in `before` (now that lines moved out).
  const sectionsToDelete = [...currentSectionIds].filter(
    (id) => !beforeSectionIds.has(id),
  );
  if (sectionsToDelete.length > 0) {
    await client
      .delete(recipeSection)
      .where(inArray(recipeSection.id, sectionsToDelete));
  }

  // 6. Reinsert exact `before` options with their exact IDs and createdAt.
  const optionRows = before.sections.flatMap((section) =>
    section.ingredients.flatMap((line) =>
      line.options.map((opt) => ({
        id: opt.id,
        recipeSectionIngredientId: line.id,
        sortOrder: opt.sortOrder,
        ingredientId: opt.ingredientId,
        subRecipeId: opt.subRecipeId,
        amounts: opt.amounts,
        quantity: opt.quantity,
        modifier: opt.modifier,
        ...(opt.createdAt ? { createdAt: new Date(opt.createdAt) } : {}),
      })),
    ),
  );
  if (optionRows.length > 0) {
    await client.insert(recipeSectionIngredientOption).values(optionRows);
  }

  // 7. Restore exact scalar columns on Recipe and mark totals stale.
  await client
    .update(recipe)
    .set({
      name: before.recipe.name,
      sourceType: before.recipe.sourceType,
      sourceUrl: before.recipe.sourceUrl,
      sourceLabel: before.recipe.sourceLabel,
      cookbookId: before.recipe.cookbookId,
      cookbookSourceRecipeId: before.recipe.cookbookSourceRecipeId,
      cookbookExtractionRevision: before.recipe.cookbookExtractionRevision,
      yield: before.recipe.yield,
      servings: before.recipe.servings,
      tags: before.recipe.tags,
      notes: before.recipe.notes,
      isStaple: before.recipe.isStaple,
      forkedFromRecipeId: before.recipe.forkedFromRecipeId,
      defaultSubstituteIngredientId:
        before.recipe.defaultSubstituteIngredientId,
      activeMinutes: before.recipe.activeMinutes,
      totalMinutes: before.recipe.totalMinutes,
      meta: before.recipe.meta,
      totalsComputedAt: null,
      updatedAt: now,
    })
    .where(and(eq(recipe.id, recipeId), notDeleted(recipe)));
}
