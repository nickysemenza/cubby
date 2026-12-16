import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { mealIntakeIntent } from "@cubby/schemas/meal-shared";
import { and, asc, eq, exists, gte, lt, notExists, sql } from "drizzle-orm";

import { shiftPlainDate } from "~/lib/household-date";
import { createIntakeClock } from "~/lib/meal-intake";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  ingredient,
  meal,
  mealRecipe,
  mealRecipePortion,
  needsYouQuestion,
  product,
  productUnitMappings,
  recipe,
  recipeSection,
  recipeSectionIngredient,
} from "~/server/db/schema";

import { stageNutritionRepair } from "./nutrition-repair";

type PackageAmount = { value: number; unit: "oz" | "g" | "lb" | "kg" };

/** A conservative proposal from a stored single-container retail title. */
export function singlePackageAmount(name: string): PackageAmount | null {
  if (!/\b(?:bag|pouch|box)\b/iu.test(name)) return null;
  if (
    /\b(?:multipack|multi[- ]pack|pack|packs|bundle|case|variety|count|ct)\b|\d\s*[x×]\s*\d|\bfl\.?\s*oz\b|\bfluid\b/iu.test(
      name,
    )
  )
    return null;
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

const COUNT_UNITS = [
  "each",
  "whole",
  "package",
  "packages",
  "pack",
  "packs",
  "pouch",
  "pouches",
  "bag",
  "bags",
  "box",
  "boxes",
];
const MAX_PRODUCTS_PER_PASS = 100;
const MAX_GROUPS_PER_PASS = 3;

/**
 * Stage bounded, evidence-only proposals for recently eaten recipe ingredients.
 * Existing questions in any status leave this scan, so dismissal stays final
 * and already-reviewed groups cannot block the next ingredient.
 */
export async function discoverNutritionRepairs(db: Database): Promise<{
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
        // Before today, every non-skipped plan has elapsed in household time.
        lt(meal.date, clock.today),
        sql`${mealRecipePortion.intakeIntent} IS DISTINCT FROM ${mealIntakeIntent.enum.skipped}`,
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
  const rows = await database
    .select({
      ingredientId: ingredient.shortcode,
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
        exists(recentRecipeUse),
        notExists(reviewedGroup),
        notExists(packageMapping),
        sql`${product.name} ~* '\\m(bag|pouch|box)\\M'`,
      ),
    )
    // Rotate the bounded candidate window daily. Ambiguous titles that cannot
    // produce a proposal must not permanently occupy its first hundred rows.
    .orderBy(
      sql`md5(${ingredient.shortcode} || ${clock.today})`,
      asc(product.shortcode),
    )
    .limit(MAX_PRODUCTS_PER_PASS);

  const groups = new Map<
    string,
    Array<{ id: string; source: string; packageAmount: PackageAmount }>
  >();
  for (const row of rows) {
    const packageAmount = singlePackageAmount(row.name);
    if (!packageAmount) continue;
    const group = groups.get(row.ingredientId) ?? [];
    if (group.length >= 20) continue;
    group.push({
      id: row.productId,
      source: `Stored product title: “${row.name}”. Verify the single package net weight before approving.`,
      packageAmount,
    });
    groups.set(row.ingredientId, group);
  }
  let staged = 0;
  for (const [ingredientId, products] of groups) {
    const result = await stageNutritionRepair(db, {
      ingredientId: parseShortcodeFor("ingredient", ingredientId),
      products: products.map((item) => ({
        ...item,
        id: parseShortcodeFor("product", item.id),
      })),
    });
    if (result.staged) staged += 1;
    if (staged >= MAX_GROUPS_PER_PASS) break;
  }
  return { considered: rows.length, staged };
}
