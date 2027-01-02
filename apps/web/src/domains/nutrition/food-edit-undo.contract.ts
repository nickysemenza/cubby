import * as schemas from "@cubby/schemas/food-edit-undo";

import { defineContract, mutation, query } from "~/contracts/define";

const FOOD_EDIT_UNDO_TAGS = [
  ["foodEditUndo"],
  ["product"],
  ["ingredient"],
  ["recipe"],
  ["meal"],
] as const;

/**
 * Guarded, receipt-backed Undo for Product nutrition, Ingredient nutrition/derivation,
 * and Recipe structure/servings edits. Serves web, Apple, and MCP from one server writer.
 */
export const foodEditUndoContract = defineContract(
  "foodEditUndo",
  {
    latestFoodEdit: query({
      exposure: "capability",
      native: {
        method: "latestFoodEditUndo",
        doc: "Inspect the latest undoable food or recipe edit for a product, ingredient, or recipe, including any conflicts or pending nutrition recalculation.",
      },
      description:
        "Inspect the latest food or recipe edit receipt for a Product, Ingredient, or Recipe. Reports whether it can be undone (`undoable`), was already undone (`already_undone`), is blocked by a newer edit or cooked preparation decision (`blocked`), or has no receipt (`none`), plus any pending nutrition recalculation.",
      input: schemas.latestFoodEditUndoInput,
      output: schemas.foodEditUndoStatusOut,
      cache: { tags: [...FOOD_EDIT_UNDO_TAGS] },
    }),
    undoFoodEdit: mutation({
      exposure: "capability",
      native: {
        method: "undoFoodEdit",
        doc: "Undo a food or recipe edit using its receipt ID while preserving later logged portions and manual food entries.",
      },
      description:
        "Undo a Product nutrition, Ingredient derivation/nutrition, or Recipe edit by receipt ID. Restores prior values (including exact Recipe section, line, and option IDs) against current portions without modifying manual foods, stock, or coaching targets. Refuses if a newer edit touched the same fields or a cooked preparation decision depends on a removed line.",
      command: { label: "Undo food or recipe edit", confirmation: null },
      input: schemas.undoFoodEditInput,
      output: schemas.undoFoodEditOut,
      invalidates: ["product", "ingredient", "recipe", "meal"],
    }),
    retryFoodEditRecalculation: mutation({
      exposure: "capability",
      native: {
        method: "retryFoodEditRecalculation",
        doc: "Retry pending recipe and cooked-batch nutrition recalculation after a food or recipe edit undo.",
      },
      description:
        "Retry pending recipe and cooked-batch nutrition recalculation for a Product, Ingredient, or Recipe without re-running the undo.",
      command: { label: "Retry nutrition recalculation", confirmation: null },
      input: schemas.retryFoodEditRecalculationInput,
      output: schemas.retryFoodEditRecalculationOut,
      invalidates: ["recipe", "meal"],
    }),
  },
  { exposure: "capability", mcpToolGroup: "nutrition" },
);
