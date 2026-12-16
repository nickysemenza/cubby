import { type IngredientId, parseEntityId } from "@cubby/schemas/identifiers";
import { and, eq, inArray } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { groupBy } from "es-toolkit";

import { selectNutritionProduct } from "~/domains/ingredient/server/repo/nutrition-product";
import {
  loadStoredNutritionProducts,
  provenanceFact,
} from "~/domains/product/server/repo/nutrition-facts";
import { calculateFoodAmount } from "~/lib/meal-food-nutrition";
import { formatEstimate } from "~/lib/nutrition-format";
import {
  preparationCue,
  productNutritionProvenance,
} from "~/lib/nutrition-provenance";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { ingredient } from "~/server/db/schema";
import type { SearchFactLoader } from "~/server/generic/search/repo/search-read-port";

/**
 * What tells two same-named Ingredients apart while logging: the part or
 * preparation the figures describe, calories per 100 g, and their source.
 */
export const loadIngredientFacts: SearchFactLoader = async (db, refs) => {
  const ids = refs.map(({ entityId }) => parseEntityId("ingredient", entityId));
  const parent = alias(ingredient, "parentIngredient");
  const rows = await getDb(db)
    .select({
      id: ingredient.id,
      naKinds: ingredient.naKinds,
      derivedPart: ingredient.derivedPart,
      yieldFactor: ingredient.yieldFactor,
      nutritionMode: ingredient.nutritionMode,
      parent: { id: parent.id, name: parent.name, naKinds: parent.naKinds },
    })
    .from(ingredient)
    .leftJoin(
      parent,
      and(
        eq(ingredient.derivedFromIngredientId, parent.id),
        notDeleted(parent),
      ),
    )
    .where(and(inArray(ingredient.id, ids), notDeleted(ingredient)));
  if (rows.length === 0) return new Map();
  const products = groupBy(
    await loadStoredNutritionProducts(db, {
      ingredientIds: [
        ...new Set(
          rows.flatMap((row) =>
            row.parent ? [row.id, row.parent.id] : [row.id],
          ),
        ),
      ],
    }),
    (row) => row.ingredientRowId ?? "",
  );
  const productsOf = (id: IngredientId) => products[id] ?? [];
  return new Map(
    rows.map((row) => {
      const { parent: source } = row;
      const conserved = source && row.nutritionMode === "conserved";
      const candidates = productsOf(conserved ? source.id : row.id);
      const provenance = productNutritionProvenance(
        candidates.length === 1 ? selectNutritionProduct(candidates) : null,
      );
      const per100 = calculateFoodAmount(
        { value: 100, unit: "g" },
        {
          kind: "ingredient",
          ingredient: { naKinds: row.naKinds, product: productsOf(row.id) },
          ...(source && row.yieldFactor != null && row.nutritionMode
            ? {
                derivedSource: {
                  ingredient: {
                    naKinds: source.naKinds,
                    product: productsOf(source.id),
                  },
                  yieldFactor: row.yieldFactor,
                  nutritionMode: row.nutritionMode,
                },
              }
            : {}),
        },
      ).totals.nutrition.kcal;
      // A label describes the package, not the linked USDA food's preparation.
      const state = source
        ? `${row.derivedPart ?? "made"} from ${source.name}`
        : provenance?.source === "usda" && provenance.usda
          ? preparationCue(provenance.usda.description)
          : null;
      return [
        row.id,
        [
          ...(state ? [state] : []),
          ...(per100.status === "complete" || per100.status === "partial"
            ? [formatEstimate(per100, "kcal", "kcal/100 g")]
            : []),
          provenance
            ? provenanceFact(provenance)
            : candidates.length > 1
              ? `${candidates.length} linked products`
              : "No nutrition",
        ],
      ];
    }),
  );
};
