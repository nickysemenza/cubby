import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { mealIntakeIntent } from "@cubby/schemas/meal-shared";
import type { ProductLabelNutrition } from "@cubby/schemas/nutrition";
import {
  and,
  asc,
  eq,
  exists,
  isNull,
  or,
  gte,
  lt,
  notExists,
  sql,
} from "drizzle-orm";

import { shiftPlainDate } from "~/lib/household-date";
import { createIntakeClock } from "~/lib/meal-intake";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  ingredient,
  entityAttachment,
  meal,
  mealFoodEntry,
  mealRecipe,
  mealRecipePortion,
  needsYouQuestion,
  product,
  productUnitMappings,
  recipe,
  recipeSection,
  recipeSectionIngredient,
} from "~/server/db/schema";

import { labelEvidence } from "./nutrition-label-evidence";
import { stageNutritionRepair, COUNT_UNITS } from "./nutrition-repair";
import { discoverFoods, type FoodLookup } from "./nutrition-usda";

type PackageAmount = { value: number; unit: "oz" | "g" | "lb" | "kg" };

/** A conservative proposal from a stored single-container retail title. */
export function singlePackageAmount(name: string): PackageAmount | null {
  if (
    !/\b(?:bag|pouch|box|bottle|jar|can|tin|tub|carton|sack|packet|container|net wt|net weight)\b/iu.test(
      name,
    ) &&
    !/[,–-]\s*\d+(?:\.\d+)?\s*(?:oz|lbs?|g|kg)\s*$/iu.test(name)
  )
    return null;
  if (
    /\b(?:multipack|multi[- ]pack|pack|packs|bundle|case|variety|count|ct)\b|\d\s*[x×]\s*\d|\bfl\.?\s*oz\b|\bfluid\b/iu.test(
      name,
    )
  )
    return null;
  // A range, fraction or nutrient claim is not a net package weight.
  if (
    /\d\s*(?:[-–—/,]|to)\s*\d|[¼½¾⅐-⅞]|\d\s*(?:g|grams?)\s*(?:of\s+)?(?:protein|sugars?|fiber|carbs?|fat|per\b)/iu.test(
      name,
    )
  )
    return null;
  if (/\bservings?\b/iu.test(name)) return null;
  const matches = [
    ...name.matchAll(
      /\b(\d+(?:\.\d+)?)\s*(kg|kilograms?|g|grams?|oz|ounces?|lbs?|pounds?)\b/giu,
    ),
  ];
  if (matches.length !== 1) return null;
  const match = matches[0];
  if (!match) return null;
  const value = Number(match[1]);
  if (!Number.isFinite(value) || value <= 0) return null;
  const unitText = match[2]?.toLowerCase() ?? "";
  const unit =
    unitText === "kg" || unitText.startsWith("kilo")
      ? "kg"
      : unitText === "g" || unitText.startsWith("gram")
        ? "g"
        : unitText.startsWith("lb") || unitText.startsWith("pound")
          ? "lb"
          : "oz";
  return { value, unit };
}

const MAX_PRODUCTS_PER_PASS = 100;
const MAX_GROUPS_PER_PASS = 3;

/**
 * Stage bounded, evidence-only proposals for recently eaten recipe ingredients.
 * Existing questions in any status leave this scan, so dismissal stays final
 * and already-reviewed groups cannot block the next ingredient.
 */
export async function discoverNutritionRepairs(
  db: Database,
  usda: FoodLookup,
): Promise<{
  considered: number;
  staged: number;
}> {
  const database = getDb(db);
  const clock = createIntakeClock();
  const recentRecipeUse = database
    .select({ id: mealRecipePortion.id })
    .from(mealRecipePortion)
    .innerJoin(
      mealRecipe,
      and(
        eq(mealRecipe.id, mealRecipePortion.mealRecipeId),
        notDeleted(mealRecipe),
      ),
    )
    .innerJoin(
      meal,
      and(eq(meal.id, mealRecipePortion.mealId), notDeleted(meal)),
    )
    .innerJoin(
      recipe,
      and(eq(recipe.id, mealRecipe.recipeId), notDeleted(recipe)),
    )
    .innerJoin(
      recipeSection,
      and(eq(recipeSection.recipeId, recipe.id), notDeleted(recipeSection)),
    )
    .innerJoin(
      recipeSectionIngredient,
      and(
        eq(recipeSectionIngredient.recipeSectionId, recipeSection.id),
        eq(recipeSectionIngredient.ingredientId, ingredient.id),
        notDeleted(recipeSectionIngredient),
      ),
    )
    .where(
      and(
        notDeleted(mealRecipePortion),
        gte(meal.date, shiftPlainDate(clock.today, -89)),
        or(
          lt(meal.date, clock.today),
          and(
            eq(meal.date, clock.today),
            eq(mealRecipePortion.intakeIntent, "logged"),
          ),
        ),
        sql`${mealRecipePortion.intakeIntent} IS DISTINCT FROM ${mealIntakeIntent.enum.skipped}`,
      ),
    );
  const recentEntry = database
    .select({ id: mealFoodEntry.id })
    .from(mealFoodEntry)
    .innerJoin(meal, and(eq(meal.id, mealFoodEntry.mealId), notDeleted(meal)))
    .where(
      and(
        notDeleted(mealFoodEntry),
        or(
          eq(mealFoodEntry.productId, product.id),
          eq(mealFoodEntry.ingredientId, ingredient.id),
        ),
        gte(meal.date, shiftPlainDate(clock.today, -89)),
        or(
          lt(meal.date, clock.today),
          and(
            eq(meal.date, clock.today),
            eq(mealFoodEntry.intakeIntent, "logged"),
          ),
        ),
        sql`${mealFoodEntry.intakeIntent} IS DISTINCT FROM ${mealIntakeIntent.enum.skipped}`,
      ),
    );
  const reviewedGroup = database
    .select({ id: needsYouQuestion.id })
    .from(needsYouQuestion)
    .where(
      eq(
        needsYouQuestion.clusterKey,
        sql`'nutrition-repair:' || ${ingredient.shortcode}`,
      ),
    );
  const packageMapping = database
    .select({ id: productUnitMappings.id })
    .from(productUnitMappings)
    .where(
      and(
        eq(productUnitMappings.productId, product.id),
        notDeleted(productUnitMappings),
        sql`${productUnitMappings.aValue} > 0 AND ${productUnitMappings.bValue} > 0`,
        sql`(lower(${productUnitMappings.aUnit}) IN (${sql.join(
          COUNT_UNITS.map((unit) => sql`${unit}`),
          sql`, `,
        )}) OR lower(${productUnitMappings.bUnit}) IN (${sql.join(
          COUNT_UNITS.map((unit) => sql`${unit}`),
          sql`, `,
        )}))`,
      ),
    );
  const hasLabel = exists(
    database
      .select({ id: entityAttachment.imageId })
      .from(entityAttachment)
      .where(
        and(
          eq(entityAttachment.entityId, product.id),
          eq(entityAttachment.purpose, "label"),
          notDeleted(entityAttachment),
        ),
      ),
  );
  const rows = await database
    .select({
      ingredientId: ingredient.shortcode,
      ingredientName: ingredient.name,
      fdc: product.fdc_id,
      hasLabelNutrition: sql<boolean>`${product.labelNutrition} IS NOT NULL`,
      rowId: product.id,
      hasMapping: exists(packageMapping),
      needsLabel: sql<boolean>`${product.labelNutrition} IS NULL AND ${hasLabel}`,
      productId: product.shortcode,
      name: product.name,
    })
    .from(product)
    .innerJoin(
      ingredient,
      and(eq(ingredient.id, product.ingredientId), notDeleted(ingredient)),
    )
    .where(
      and(
        notDeleted(product),
        or(exists(recentRecipeUse), exists(recentEntry)),
        notExists(reviewedGroup),
        or(
          and(notExists(packageMapping), sql`${product.name} ~ '[0-9]'`),
          isNull(product.labelNutrition),
        ),
      ),
    )
    // Rotate the bounded candidate window daily. Ambiguous titles that cannot
    // produce a proposal must not permanently occupy its first hundred rows.
    .orderBy(
      sql`md5(${ingredient.shortcode} || ${clock.today})`,
      asc(product.shortcode),
    )
    .limit(MAX_PRODUCTS_PER_PASS);

  const labels = await labelEvidence(
    db,
    rows.filter((r) => r.needsLabel).map((r) => r.rowId),
  );
  const suggestions = await discoverFoods(
    db,
    rows.filter((row) => !row.hasLabelNutrition && !labels.has(row.rowId)),
    usda,
  );
  const groups = new Map<
    string,
    Array<{
      id: string;
      source: string;
      packageAmount?: PackageAmount;
      label?: ProductLabelNutrition;
      fdcId?: number;
      servingGrams?: number;
    }>
  >();
  for (const row of rows) {
    const packageAmount = row.hasMapping ? null : singlePackageAmount(row.name);
    const label = labels.get(row.rowId);
    const suggestion = suggestions.get(row.rowId);
    if (!packageAmount && !label && !suggestion) continue;
    const group = groups.get(row.ingredientId) ?? [];
    if (group.length >= 20) continue;
    group.push({
      id: row.productId,
      ...suggestion,
      source: [
        suggestion?.source,
        packageAmount
          ? `Stored product title: “${row.name}”. Verify the single package net weight before approving.`
          : label?.source,
      ]
        .filter(Boolean)
        .join(" · "),
      ...(packageAmount ? { packageAmount } : {}),
      ...(label ? { label } : {}),
    });
    groups.set(row.ingredientId, group);
  }
  let staged = 0;
  for (const [ingredientId, products] of groups) {
    const result = await stageNutritionRepair(
      db,
      {
        ingredientId: parseShortcodeFor("ingredient", ingredientId),
        products: products.map((item) => ({
          ...item,
          id: parseShortcodeFor("product", item.id),
        })),
      },
      usda,
    );
    if (result.staged) staged += 1;
    if (staged >= MAX_GROUPS_PER_PASS) break;
  }
  return { considered: rows.length, staged };
}
