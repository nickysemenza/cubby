import { useCallback } from "react";

import { VerbMenuItem } from "../../entity/actions/action-verb-ui";
import { defineEntityAction } from "../../entity/actions/entity-action-definition";
import type {
  EntityActionHandles,
  EntityActionRow,
} from "../../entity/actions/entity-actions";
import { useDuplicateRecipe } from "./use-duplicate-recipe";

/**
 * Recipe actions that do not need the list's filter or cookbook scope.
 *
 * The definitions deliberately live beside their hooks instead of in the
 * central registry: this makes the recipe-specific navigation and mutation
 * ownership explicit, while the registry only decides which surfaces resolve
 * them.
 */
function useDuplicateRecipeEntityAction(): EntityActionHandles {
  const { duplicateRecipe, isPending } = useDuplicateRecipe();

  const run = useCallback(
    async (rows: readonly EntityActionRow[]) => {
      const row = rows[0];
      if (!row) return { success: false };
      duplicateRecipe(row.id);
      return { success: true };
    },
    [duplicateRecipe],
  );

  return {
    run,
    rowMenuItem: (row) => (
      <VerbMenuItem
        key="duplicate"
        verb="duplicate"
        disabled={isPending}
        onSelect={() => duplicateRecipe(row.id)}
      />
    ),
    dialog: null,
    availability: () =>
      isPending
        ? {
            status: "disabled",
            reason: "A recipe is already being duplicated.",
          }
        : { status: "available" },
  };
}

export const recipeEntityActionDefinitions = [
  defineEntityAction({
    verb: "duplicate",
    entities: ["recipe"],
    arity: "single",
    surfaces: ["row", "inspector", "detail"],
    group: "primary",
    priority: 100,
    use: useDuplicateRecipeEntityAction,
  }),
] as const;
