import { lazy } from "react";

import { detailSlot, named } from "~/domains/plugin-helpers";
import { createUnitMappingsColumn } from "~/domains/units/ui/unit-mappings-column";
import { defineEntityAction } from "~/entity/actions/entity-action-definition";
import type { EntityActionHandles } from "~/entity/actions/entity-actions";
import { useStagedMerge } from "~/entity/actions/merge-entity-actions";
import { useActionMutation } from "~/entity/hooks/use-action-mutation";
import { defineEntityWebPlugin } from "~/entity/plugin-types";
import { implemented } from "~/entity/presentation-coverage";
import { ingredient } from "~/integrations/tanstack-query/generated/domains/ingredient.gen";
import { savedWithBackgroundWork } from "~/lib/recompute-summary";

const slots = () => import("./slots");

function useMergeIngredientsEntityAction(): EntityActionHandles {
  const mutation = useActionMutation({
    mutationFn: ingredient.merge.mutationOptions,
    success: (result) =>
      savedWithBackgroundWork(result.sideEffects, "Ingredients merged"),
  });
  return useStagedMerge("ingredient", mutation);
}

export const plugin = defineEntityWebPlugin("ingredient")({
  detailEditOverride: lazy(() =>
    named(import("./ingredient-edit-dialog"), "IngredientEditDialog"),
  ),
  detailSlots: {
    "nutrition-product": detailSlot<"ingredient">(
      () => named(slots(), "IngredientNutritionProduct"),
      undefined,
      undefined,
      () => named(slots(), "IngredientFoodHistory"),
    ),
    "recipe-usages": implemented({
      component: lazy(() => named(slots(), "IngredientRecipeUsages")),
      // A recipe that makes this ingredient, not one that uses it.
      createLabel: "Add homemade version",
      create: ({ id }) => ({
        entity: "recipe",
        operation: "create",
        intent: "full",
        seed: { defaultSubstituteIngredientId: id },
      }),
    }),
  },
  unitMappingsColumn: createUnitMappingsColumn,
  entityActions: [
    defineEntityAction({
      verb: "merge",
      entities: ["ingredient"],
      arity: "both",
      minSelection: 2,
      group: "organize",
      priority: 100,
      use: useMergeIngredientsEntityAction,
    }),
  ],
});
