import { NUTRITION_TOTALS_CALCULATION_VERSION } from "@cubby/schemas/nutrition";
import { and, sql } from "drizzle-orm";

import { notDeleted } from "~/server/db/helpers/predicates";
import { recipe } from "~/server/db/schema";
import { recordWorkSource } from "~/server/generic/work-queue/repo/record-source";

export const recipeTotalsWorkSource = recordWorkSource({
  id: "recipe-totals-stale",
  entity: "recipe",
  family: "execution",
  executor: "automatic",
  inputLabel: "Recipe totals awaiting refresh",
  reason:
    "Recipe cost and nutrition will update when the existing totals calculation publishes.",
  read: () => ({
    from: recipe,
    eligible: and(
      notDeleted(recipe),
      sql`(${recipe.totalsComputedAt} IS NULL OR ${recipe.totals}->>'calculationVersion' IS DISTINCT FROM ${String(NUTRITION_TOTALS_CALCULATION_VERSION)})`,
    ),
    columns: {
      id: sql`${recipe.shortcode}`,
      name: sql`${recipe.name}`,
      shared: true,
    },
  }),
});
