import type { Amount } from "@cubby/schemas/codec";
import type {
  DiaryHistorySubject,
  DiaryRecipeUsage,
} from "@cubby/schemas/diary";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { and, eq } from "drizzle-orm";

import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  ingredient,
  product,
  recipe,
  recipeSection,
  recipeSectionIngredient,
  recipeSectionIngredientOption,
} from "~/server/db/schema";
import { amountFormatter } from "~/server/generic/entity-report/repo/records";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";

/** The line target a subject is cooked as, or null for an unlinked product. */
async function lineTarget(db: Database, subject: DiaryHistorySubject) {
  if (subject.kind === "recipe")
    return {
      column: "subRecipeId" as const,
      id: await resolveOrThrow(db, "recipe", subject.recipeId),
    };
  if (subject.kind === "ingredient")
    return {
      column: "ingredientId" as const,
      id: await resolveOrThrow(db, "ingredient", subject.ingredientId),
    };
  const productId = await resolveOrThrow(db, "product", subject.productId);
  const [linked] = await getDb(db)
    .select({ id: ingredient.id })
    .from(product)
    .innerJoin(
      ingredient,
      and(eq(product.ingredientId, ingredient.id), notDeleted(ingredient)),
    )
    .where(eq(product.id, productId))
    .limit(1);
  return linked ? { column: "ingredientId" as const, id: linked.id } : null;
}

/** Every live recipe line or line option that names a subject, by recipe name. */
export async function readRecipeUsages(
  db: Database,
  subject: DiaryHistorySubject,
): Promise<DiaryRecipeUsage[]> {
  const target = await lineTarget(db, subject);
  if (!target) return [];
  const lineMatches =
    target.column === "subRecipeId"
      ? eq(recipeSectionIngredient.subRecipeId, target.id)
      : eq(recipeSectionIngredient.ingredientId, target.id);
  const optionMatches =
    target.column === "subRecipeId"
      ? eq(recipeSectionIngredientOption.subRecipeId, target.id)
      : eq(recipeSectionIngredientOption.ingredientId, target.id);
  const liveSection = and(
    eq(recipeSection.id, recipeSectionIngredient.recipeSectionId),
    notDeleted(recipeSection),
  );
  const liveRecipe = and(
    eq(recipe.id, recipeSection.recipeId),
    notDeleted(recipe),
  );
  const [lines, options] = await Promise.all([
    getDb(db)
      .select({
        recipeId: recipe.shortcode,
        name: recipe.name,
        sectionName: recipeSection.name,
        amounts: recipeSectionIngredient.amounts,
      })
      .from(recipeSectionIngredient)
      .innerJoin(recipeSection, liveSection)
      .innerJoin(recipe, liveRecipe)
      .where(and(lineMatches, notDeleted(recipeSectionIngredient))),
    getDb(db)
      .select({
        recipeId: recipe.shortcode,
        name: recipe.name,
        sectionName: recipeSection.name,
        amounts: recipeSectionIngredientOption.amounts,
      })
      .from(recipeSectionIngredientOption)
      .innerJoin(
        recipeSectionIngredient,
        and(
          eq(
            recipeSectionIngredientOption.recipeSectionIngredientId,
            recipeSectionIngredient.id,
          ),
          notDeleted(recipeSectionIngredient),
        ),
      )
      .innerJoin(recipeSection, liveSection)
      .innerJoin(recipe, liveRecipe)
      .where(and(optionMatches, notDeleted(recipeSectionIngredientOption))),
  ]);
  const formatAmount = await amountFormatter();
  const usage =
    (role: DiaryRecipeUsage["role"]) =>
    (row: {
      recipeId: string;
      name: string;
      sectionName: string | null;
      amounts: Amount[];
    }): DiaryRecipeUsage => ({
      recipeId: parseShortcodeFor("recipe", row.recipeId),
      name: row.name,
      sectionName: row.sectionName,
      role,
      quantityText: row.amounts.length
        ? row.amounts.map(formatAmount).join(" / ")
        : null,
    });
  return [...lines.map(usage("primary")), ...options.map(usage("option"))].sort(
    (a, b) =>
      a.name.localeCompare(b.name) || a.recipeId.localeCompare(b.recipeId),
  );
}
