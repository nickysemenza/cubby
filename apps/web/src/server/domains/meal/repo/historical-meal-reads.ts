import { optionalAmountFromColumns } from "@cubby/schemas/codec";
import {
  parseShortcodeFor,
  type LedgerPartyId,
} from "@cubby/schemas/identifiers";
import { and, eq, inArray, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import type {
  HistoricalMealBatchInput,
  HistoricalMealBatchOut,
} from "~/contracts/historical-meal.schemas";
import type { FoodAmountSource } from "~/lib/meal-food-nutrition";
import type { DrizzleTransaction } from "~/server/db";
import { databaseForTransaction } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { requestedRows } from "~/server/db/helpers/requested";
import {
  ingredient,
  meal,
  mealFoodEntry,
  mealRecipe,
  mealRecipePortion,
  mealSourceReceipt,
  product,
  productUnitMappings,
  recipe,
} from "~/server/db/schema";
import {
  externalIdKey,
  findProductsByExternalIds,
} from "~/server/domains/product/repo/find-by-external-ids";
import type { UsdaFoodBatchPort } from "~/server/domains/usda-food/repo/usda-helpers";
import { sourceRowFingerprint } from "~/server/mcp/source-row";

import { loadMealFoodCatalog } from "./food-catalog";

type Food = HistoricalMealBatchInput["slots"][number]["rows"][number]["food"];
type Reference = NonNullable<
  HistoricalMealBatchOut["slots"][number]["rows"][number]["reference"]
>;

export async function loadHistoricalFoodReferences(
  tx: DrizzleTransaction,
  foods: Food[],
  lock: boolean,
  usdaClient: UsdaFoodBatchPort,
) {
  const ids = foods.flatMap((food) =>
    food.sourceKind === "productExternalId" ? [food.identifier] : [],
  );
  const initialExternalIds = await findProductsByExternalIds(tx, ids);
  const productCodes = [
    ...foods.flatMap((food) =>
      food.sourceKind === "product" ? [food.productId] : [],
    ),
    ...[...initialExternalIds.values()].flatMap((hits) =>
      hits.map((hit) => hit.shortcode),
    ),
  ];
  const ingredientCodes = foods.flatMap((food) =>
    food.sourceKind === "ingredient" ? [food.ingredientId] : [],
  );
  const recipeCodes = foods.flatMap((food) =>
    food.sourceKind === "recipe" ? [food.recipeId] : [],
  );
  const products = tx
    .select({
      id: product.id,
      shortcode: product.shortcode,
      name: product.name,
    })
    .from(product)
    .where(and(inArray(product.shortcode, productCodes), notDeleted(product)))
    .orderBy(product.id);
  const ingredients = tx
    .select({
      id: ingredient.id,
      shortcode: ingredient.shortcode,
      name: ingredient.name,
      recipeId: ingredient.recipeId,
      parentId: ingredient.derivedFromIngredientId,
    })
    .from(ingredient)
    .where(
      and(
        inArray(ingredient.shortcode, ingredientCodes),
        notDeleted(ingredient),
      ),
    )
    .orderBy(ingredient.id);
  const recipes = tx
    .select({
      id: recipe.id,
      shortcode: recipe.shortcode,
      name: recipe.name,
      yield: recipe.yield,
      servings: recipe.servings,
      totals: recipe.totals,
      totalsComputedAt: recipe.totalsComputedAt,
      updatedAt: recipe.updatedAt,
    })
    .from(recipe)
    .where(and(inArray(recipe.shortcode, recipeCodes), notDeleted(recipe)))
    .orderBy(recipe.id);
  const productRows = new Map(
    (productCodes.length
      ? await (lock ? products.for("share") : products)
      : []
    ).map((row) => [row.shortcode, row]),
  );
  const ingredientRows = new Map(
    (ingredientCodes.length
      ? await (lock ? ingredients.for("share") : ingredients)
      : []
    ).map((row) => [row.shortcode, row]),
  );
  const recipeRows = new Map(
    (recipeCodes.length
      ? await (lock ? recipes.for("share") : recipes)
      : []
    ).map((row) => [row.shortcode, row]),
  );

  if (lock) {
    const parents = [...ingredientRows.values()].flatMap((row) =>
      row.parentId ? [row.parentId] : [],
    );
    if (parents.length)
      await tx
        .select({ id: ingredient.id })
        .from(ingredient)
        .where(inArray(ingredient.id, parents))
        .orderBy(ingredient.id)
        .for("share");
    const dependencies = [
      ...parents,
      ...[...ingredientRows.values()].map((row) => row.id),
    ];
    const linked = dependencies.length
      ? await tx
          .select({ id: product.id })
          .from(product)
          .where(inArray(product.ingredientId, dependencies))
          .orderBy(product.id)
          .for("share")
      : [];
    const ids = [...linked, ...productRows.values()].map((row) => row.id);
    if (ids.length)
      await tx
        .select({ id: productUnitMappings.id })
        .from(productUnitMappings)
        .where(inArray(productUnitMappings.productId, ids))
        .orderBy(productUnitMappings.id)
        .for("share");
  }

  // Identifier writers lock the owning Product before changing its IDs.
  // Re-read those bindings after taking the Product locks for apply.
  const byExternalId = lock
    ? await findProductsByExternalIds(tx, ids)
    : initialExternalIds;

  const catalog = await loadMealFoodCatalog(
    databaseForTransaction(tx),
    usdaClient,
    [...productRows.keys()],
    [...ingredientRows.values()]
      .filter((row) => !row.recipeId)
      .map((row) => row.id),
  );

  return (
    food: Food,
  ): {
    reference: Reference | null;
    identity?: string;
    recipe?: Pick<
      typeof recipe.$inferSelect,
      "yield" | "servings" | "totals" | "totalsComputedAt"
    >;
    amountSource?: FoodAmountSource;
    revision?: unknown;
    error?: string;
  } => {
    switch (food.sourceKind) {
      case "manual":
        return { reference: null };
      case "productExternalId":
      case "product": {
        const hits =
          food.sourceKind === "productExternalId"
            ? byExternalId.get(externalIdKey(food.identifier))
            : undefined;
        if (hits && hits.length > 1)
          return {
            reference: null,
            error:
              "This external ID matches multiple live Products. Review the candidates and supply the verified Product shortcode.",
          };
        const code =
          food.sourceKind === "product" ? food.productId : hits?.[0]?.shortcode;
        const row = code ? productRows.get(code) : undefined;
        if (!row)
          return {
            reference: null,
            error: "No live Product matches this reference.",
          };
        const id = parseShortcodeFor("product", row.shortcode);
        const item = catalog.productById.get(id);
        return {
          reference: { sourceKind: "product", id, name: row.name },
          identity: row.id,
          amountSource: item
            ? { kind: "product", product: item }
            : { kind: "unavailable" },
          revision: item,
        };
      }
      case "ingredient": {
        const row = ingredientRows.get(food.ingredientId);
        if (!row)
          return {
            reference: null,
            error: "No live Ingredient matches this shortcode.",
          };
        if (row.recipeId)
          return {
            reference: null,
            error: "Use a recipe portion for this recipe-backed Ingredient.",
          };
        const id = parseShortcodeFor("ingredient", row.shortcode);
        const amountSource = catalog.ingredientSource(id);
        return {
          reference: {
            sourceKind: "ingredient",
            id,
            name: row.name,
          },
          identity: row.id,
          amountSource,
          revision: amountSource,
        };
      }
      case "recipe": {
        const row = recipeRows.get(food.recipeId);
        return row
          ? {
              reference: {
                sourceKind: "recipe",
                id: parseShortcodeFor("recipe", row.shortcode),
                name: row.name,
              },
              identity: row.id,
              recipe: row,
              revision: row,
            }
          : {
              reference: null,
              error: "No live Recipe matches this shortcode.",
            };
      }
    }
  };
}

type Receipt = typeof mealSourceReceipt.$inferSelect;
const mealFields = {
  id: meal.id,
  shortcode: meal.shortcode,
  date: meal.date,
  mealType: meal.mealType,
  mealKind: meal.mealKind,
  name: meal.name,
};
const occurrenceFields = {
  id: mealRecipe.id,
  mealId: mealRecipe.mealId,
  recipeId: mealRecipe.recipeId,
  scale: mealRecipe.scale,
  estimatedYieldGrams: mealRecipe.estimatedYieldGrams,
  actualYieldGrams: mealRecipe.actualYieldGrams,
  yieldDetails: mealRecipe.yieldDetails,
  sharedGrams: mealRecipe.sharedGrams,
  decisions: mealRecipe.decisions,
  closedAt: mealRecipe.closedAt,
  updatedAt: mealRecipe.updatedAt,
};

export async function loadHistoricalMealState(
  tx: DrizzleTransaction,
  input: HistoricalMealBatchInput,
  memberId: LedgerPartyId,
  lock: boolean,
) {
  const receipts = await tx
    .select()
    .from(mealSourceReceipt)
    .where(
      and(
        eq(mealSourceReceipt.memberId, memberId),
        eq(mealSourceReceipt.source, input.source),
        inArray(
          mealSourceReceipt.rowKey,
          input.slots.flatMap((slot) => slot.rows.map((row) => row.rowKey)),
        ),
      ),
    );
  const slots = requestedRows(
    input.slots,
    { date: "text", mealType: "text" },
    "requested_meal_slots",
  );
  const mealQuery = tx
    .select(mealFields)
    .from(meal)
    .where(
      and(
        notDeleted(meal),
        or(
          sql`EXISTS (
            SELECT 1 FROM ${slots.from}
            WHERE ${meal.date} = ${slots.col("date")}::date
              AND (${meal.mealType} = ${slots.col("mealType")} OR ${meal.mealType} IS NULL)
          )`,
          inArray(
            meal.id,
            receipts.map((row) => row.mealId),
          ),
        ),
      ),
    )
    .orderBy(meal.id);
  const meals = await (lock ? mealQuery.for("update") : mealQuery);
  const mealIds = meals.map((row) => row.id);

  const occurrenceQuery = tx
    .select({ occurrence: occurrenceFields, label: recipe.name })
    .from(mealRecipe)
    // includes-deleted: a live occurrence with a missing catalog reference still prevents appending.
    .innerJoin(recipe, eq(recipe.id, mealRecipe.recipeId))
    .where(and(notDeleted(mealRecipe), inArray(mealRecipe.mealId, mealIds)))
    .orderBy(mealRecipe.id);
  const occurrences = await (lock
    ? occurrenceQuery.for("update", { of: mealRecipe })
    : occurrenceQuery);

  const foodQuery = tx
    .select({
      entry: mealFoodEntry,
      productName: product.name,
      ingredientName: ingredient.name,
      receiptSource: mealSourceReceipt.source,
      receiptMemberId: mealSourceReceipt.memberId,
    })
    .from(mealFoodEntry)
    // includes-deleted: an entry with a missing catalog reference still prevents appending.
    .leftJoin(product, eq(product.id, mealFoodEntry.productId))
    // includes-deleted: retain the overlapping food label even if the catalog entry was removed.
    .leftJoin(ingredient, eq(ingredient.id, mealFoodEntry.ingredientId))
    .leftJoin(
      mealSourceReceipt,
      and(
        eq(mealSourceReceipt.foodId, mealFoodEntry.id),
        eq(mealSourceReceipt.memberId, mealFoodEntry.ledgerPartyId),
      ),
    )
    .where(
      and(
        notDeleted(mealFoodEntry),
        or(
          inArray(mealFoodEntry.mealId, mealIds),
          inArray(
            mealFoodEntry.id,
            receipts.flatMap((row) => (row.foodId ? [row.foodId] : [])),
          ),
        ),
      ),
    )
    .orderBy(mealFoodEntry.id);
  const foods = await (lock
    ? foodQuery.for("update", { of: mealFoodEntry })
    : foodQuery);

  const parent = alias(meal, "HistoricalPreparationMeal");
  const portionQuery = tx
    .select({
      entry: mealRecipePortion,
      occurrence: occurrenceFields,
      label: recipe.name,
      receiptSource: mealSourceReceipt.source,
      receiptMemberId: mealSourceReceipt.memberId,
    })
    .from(mealRecipePortion)
    .innerJoin(
      mealRecipe,
      and(
        eq(mealRecipe.id, mealRecipePortion.mealRecipeId),
        notDeleted(mealRecipe),
      ),
    )
    .innerJoin(
      parent,
      and(eq(parent.id, mealRecipe.mealId), notDeleted(parent)),
    )
    // includes-deleted: retain the overlapping portion label even if its Recipe was removed.
    .innerJoin(recipe, eq(recipe.id, mealRecipe.recipeId))
    .leftJoin(
      mealSourceReceipt,
      and(
        eq(mealSourceReceipt.portionId, mealRecipePortion.id),
        eq(mealSourceReceipt.memberId, mealRecipePortion.ledgerPartyId),
      ),
    )
    .where(
      and(
        notDeleted(mealRecipePortion),
        or(
          inArray(mealRecipePortion.mealId, mealIds),
          inArray(
            mealRecipePortion.mealRecipeId,
            occurrences.map(({ occurrence }) => occurrence.id),
          ),
          inArray(
            mealRecipePortion.id,
            receipts.flatMap((row) => (row.portionId ? [row.portionId] : [])),
          ),
        ),
      ),
    )
    .orderBy(mealRecipePortion.id);
  const portions = await (lock
    ? portionQuery.for("update", { of: mealRecipePortion })
    : portionQuery);

  const mealById = new Map(meals.map((row) => [row.id, row]));
  const foodById = new Map(foods.map((row) => [row.entry.id, row]));
  const portionById = new Map(portions.map((row) => [row.entry.id, row]));
  return {
    receiptByKey: new Map(receipts.map((row) => [row.rowKey, row])),
    mealById,
    async receiptEntryHash(receipt: Receipt) {
      const target = mealById.get(receipt.mealId);
      const food = receipt.foodId ? foodById.get(receipt.foodId) : undefined;
      const portion = receipt.portionId
        ? portionById.get(receipt.portionId)
        : undefined;
      if (!target || (!food && !portion)) return null;
      return sourceRowFingerprint([
        target,
        food?.entry ?? portion?.entry,
        portion?.occurrence,
      ]);
    },
    candidates(slot: HistoricalMealBatchInput["slots"][number]) {
      return meals
        .filter(
          (row) =>
            row.date === slot.date &&
            (row.mealType === slot.mealType || row.mealType === null),
        )
        .map((target) => {
          const direct = foods.filter(
            ({ entry }) => entry.mealId === target.id,
          );
          const related = portions.filter(
            ({ entry, occurrence }) =>
              entry.mealId === target.id || occurrence.mealId === target.id,
          );
          const owned = occurrences.filter(
            ({ occurrence }) => occurrence.mealId === target.id,
          );
          const hasOtherEaters = [...direct, ...related].some(
            ({ entry }) => entry.ledgerPartyId !== memberId,
          );
          const hasPlansOrSharedPreparation =
            [...direct, ...related].some(
              ({ entry }) => entry.intakeIntent !== "logged",
            ) ||
            related.some(
              ({ entry, occurrence }) => entry.mealId !== occurrence.mealId,
            ) ||
            owned.some(
              ({ occurrence }) =>
                occurrence.sharedGrams > 0 ||
                !related.some(
                  ({ entry }) => entry.mealRecipeId === occurrence.id,
                ),
            ) ||
            (direct.length === 0 && related.length === 0);
          const entries = [
            ...direct
              .filter(({ entry }) => entry.ledgerPartyId === memberId)
              .map(({ entry, productName, ingredientName }) => ({
                label: entry.name ?? productName ?? ingredientName ?? "Food",
                amount: optionalAmountFromColumns(entry),
                intakeIntent: entry.intakeIntent,
                nutrients: entry.nutrients ?? undefined,
              })),
            ...related
              .filter(
                ({ entry }) =>
                  entry.mealId === target.id &&
                  entry.ledgerPartyId === memberId,
              )
              .map(({ entry, label }) => ({
                label,
                amount: optionalAmountFromColumns(entry),
                intakeIntent: entry.intakeIntent,
              })),
          ];
          return {
            view: {
              mealId: parseShortcodeFor("meal", target.shortcode),
              name: target.name,
              canAppend:
                target.mealType === slot.mealType &&
                !hasOtherEaters &&
                !hasPlansOrSharedPreparation,
              hasOtherEaters,
              hasPlansOrSharedPreparation,
              entries,
            },
            sourceOwned: [...direct, ...related].every(
              ({ receiptSource, receiptMemberId }) =>
                receiptSource === input.source && receiptMemberId === memberId,
            ),
            revision: [target, direct, related, owned],
          };
        });
    },
  };
}

export async function writtenMealEntryHash(
  tx: DrizzleTransaction,
  receipt: Pick<Receipt, "mealId" | "foodId" | "portionId">,
) {
  const [target] = await tx
    .select(mealFields)
    .from(meal)
    .where(eq(meal.id, receipt.mealId));
  if (receipt.foodId) {
    const [entry] = await tx
      .select()
      .from(mealFoodEntry)
      .where(eq(mealFoodEntry.id, receipt.foodId));
    return sourceRowFingerprint([target, entry, undefined]);
  }
  const [row] = await tx
    .select({ entry: mealRecipePortion, occurrence: occurrenceFields })
    .from(mealRecipePortion)
    .innerJoin(mealRecipe, eq(mealRecipe.id, mealRecipePortion.mealRecipeId))
    .where(eq(mealRecipePortion.id, receipt.portionId!));
  return sourceRowFingerprint([target, row!.entry, row!.occurrence]);
}
