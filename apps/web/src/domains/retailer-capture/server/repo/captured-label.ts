import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { and, eq, isNull } from "drizzle-orm";

import { loadAllGtins } from "~/domains/product/server/repo/gtin";
import { stageNutritionRepair } from "~/domains/work/server/repo/nutrition-repair";
import type { Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { withMoneyLock } from "~/server/db/money-lock";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { ingredient, product } from "~/server/db/schema";
import { needsYouQuestion } from "~/server/db/tables/needs-you";

import { capturedLabel } from "../policy/captured-label";

// A listing is review evidence only. Keep account URLs and the rest of the page private.
export async function stageCapturedLabel(
  db: Database,
  shortcode: string,
  items: readonly unknown[],
) {
  const label = capturedLabel(items);
  return label ? stageListingReview(db, shortcode, label) : false;
}

export function stageListingReview(
  db: Database,
  shortcode: string,
  label: NonNullable<ReturnType<typeof capturedLabel>>,
) {
  return withMoneyLock(db, async (tx) => {
    const q = repositoryQueries(tx);
    const [row] = await q
      .select({ id: product.id, ingredient: ingredient.shortcode })
      .from(product)
      .innerJoin(ingredient, eq(ingredient.id, product.ingredientId))
      .where(
        and(
          eq(product.shortcode, shortcode),
          notDeleted(product),
          notDeleted(ingredient),
          isNull(product.labelNutrition),
          isNull(product.fdc_id),
        ),
      );
    if (!row) return false;
    const ids = (await loadAllGtins(tx, [row.id])).get(row.id);
    if (!ids?.includes(label.gtin)) return false;
    const [open] = await q
      .select({ id: needsYouQuestion.id })
      .from(needsYouQuestion)
      .where(
        and(
          eq(needsYouQuestion.clusterKey, "nutrition-repair:" + row.ingredient),
          eq(needsYouQuestion.status, "open"),
        ),
      )
      .limit(1);
    if (open) return false;
    const source = [
      "Captured listing " + label.gtin,
      label.variant,
      label.packageWeight,
      label.ingredients && "Ingredients as listed: " + label.ingredients,
    ]
      .filter(Boolean)
      .join(" · ");
    const result = await stageNutritionRepair(
      tx,
      {
        ingredientId: parseShortcodeFor("ingredient", row.ingredient),
        products: [
          {
            id: parseShortcodeFor("product", shortcode),
            source,
            label: {
              source,
              servingGrams: label.servingGrams,
              nutrients: label.nutrients,
            },
          },
        ],
      },
      undefined,
      { [shortcode]: label.gtin },
    );
    return result.staged;
  });
}
