import {
  type recipeOut,
  type recipeUpdateData,
} from "@cubby/schemas/entities/recipe";
import type { RecipeShortcode } from "@cubby/schemas/identifiers";
import {
  type recipeIngredientInput,
  type RecipeLineOptionInput,
  recipeLineAsInput,
} from "@cubby/schemas/recipe";
import type { z } from "zod";

import type { recipeLinePatchFields } from "~/domains/recipe/recipe.contract";
import type { EntityKernelContext } from "~/server/entity-kernel/adapter";
import { executeEntity, executeEntityAs } from "~/server/entity-kernel/execute";
import { createAppError } from "~/server/errors/app-error";

type RecipeDetail = z.infer<typeof recipeOut>;
type LineInput = z.infer<typeof recipeIngredientInput>;
type SectionsUpdate = NonNullable<z.infer<typeof recipeUpdateData>["sections"]>;
export type RecipeLinePatch = z.infer<typeof recipeLinePatchFields>;

const linePrimaryAsOption = (line: LineInput): RecipeLineOptionInput =>
  line.type === "ingredient"
    ? {
        type: "ingredient",
        ingredientId: line.ingredientId,
        amounts: line.amounts,
        quantity: line.quantity,
        modifier: line.modifier,
      }
    : {
        type: "recipe",
        recipeId: line.recipeId,
        amounts: line.amounts,
        quantity: line.quantity,
        modifier: line.modifier,
      };

const applyPatch = (line: LineInput, patch: RecipeLinePatch): LineInput => {
  const baseProvenance = {
    id: line.id,
    rawLine: patch.rawLine ?? line.rawLine,
    modifier: patch.modifier ?? line.modifier,
    parserVersion: line.parserVersion,
    optional: patch.optional ?? line.optional,
    usage: line.usage,
    form: line.form,
    densityQualifier: line.densityQualifier,
    itemsRelation: line.itemsRelation,
    quantity: line.quantity,
    parseQuality: line.parseQuality,
    retainedFraction:
      patch.retainedFraction !== undefined
        ? patch.retainedFraction
        : line.retainedFraction,
  };

  if (patch.promoteOptionIndex !== undefined) {
    const sourceOptions = patch.options ?? line.options ?? [];
    const targetIdx = patch.promoteOptionIndex - 1;
    const promoted = sourceOptions[targetIdx];
    if (!promoted) {
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        `Option index ${patch.promoteOptionIndex} is out of range`,
      );
    }
    const remaining = sourceOptions.filter((_, idx) => idx !== targetIdx);
    const nextOptions: RecipeLineOptionInput[] = [
      linePrimaryAsOption(line),
      ...remaining,
    ];
    const promotedHasAmounts = (promoted.amounts?.length ?? 0) > 0;
    const promotedHasQty = promoted.quantity?.kind === "measured";
    const nextAmounts =
      patch.amounts ?? (promotedHasAmounts ? promoted.amounts! : line.amounts);
    const nextQuantity =
      patch.amounts !== undefined
        ? null
        : promotedHasAmounts || promotedHasQty
          ? (promoted.quantity ?? null)
          : line.quantity;
    const nextModifier = patch.modifier ?? promoted.modifier ?? line.modifier;
    const shared = {
      ...baseProvenance,
      amounts: nextAmounts,
      quantity: nextQuantity,
      modifier: nextModifier,
      options: nextOptions,
    };
    return promoted.type === "ingredient"
      ? {
          ...shared,
          type: "ingredient",
          ingredientId: promoted.ingredientId,
          recipeId: null,
        }
      : {
          ...shared,
          type: "recipe",
          recipeId: promoted.recipeId,
          ingredientId: null,
        };
  }

  const shared = {
    ...baseProvenance,
    amounts: patch.amounts ?? line.amounts,
    options: patch.options ?? line.options,
  };
  if (patch.ingredientId)
    return {
      ...shared,
      type: "ingredient",
      ingredientId: patch.ingredientId,
      recipeId: null,
    };
  if (patch.subRecipeId)
    return {
      ...shared,
      type: "recipe",
      recipeId: patch.subRecipeId,
      ingredientId: null,
    };
  return line.type === "ingredient"
    ? {
        ...shared,
        type: "ingredient",
        ingredientId: line.ingredientId,
        recipeId: null,
      }
    : {
        ...shared,
        type: "recipe",
        recipeId: line.recipeId,
        ingredientId: null,
      };
};

interface RecipeLinePatchUpdate {
  sections: SectionsUpdate;
  line: LineInput;
}

/**
 * The smallest `sections` update that changes one line. Every section is
 * named by id (an update that omits a section id replaces all sections, and
 * one that omits a named section deletes it); only the line's own section
 * resends its lines, each with its id so the others update in place with
 * their current values. Instructions are left out, so they are untouched.
 */
function buildRecipeLinePatch(
  recipe: Pick<RecipeDetail, "id" | "sections">,
  lineId: string,
  patch: RecipeLinePatch,
): RecipeLinePatchUpdate {
  const located = recipe.sections.flatMap((section) =>
    section.ingredients
      .filter((line) => line.id === lineId)
      .map((line) => ({ section, line })),
  )[0];
  if (!located)
    throw createAppError(
      "RECIPE_NOT_FOUND",
      `Line ${lineId} is not in recipe ${recipe.id}`,
    );
  const { section, line: target } = located;
  const patched = applyPatch(recipeLineAsInput(target), patch);
  const ingredients = section.ingredients.map((line) =>
    line.id === lineId ? patched : recipeLineAsInput(line),
  );
  return {
    sections: recipe.sections.map((candidate) =>
      candidate.id === section.id
        ? { id: candidate.id, ingredients }
        : { id: candidate.id },
    ),
    line: patched,
  };
}

/** Read the recipe, write the one-line `sections` update, and report the patched line. */
export async function patchRecipeLine(
  context: EntityKernelContext,
  input: { recipeId: RecipeShortcode; lineId: string; patch: RecipeLinePatch },
) {
  const detail = await executeEntityAs(context, "get", {
    entity: "recipe",
    id: input.recipeId,
    missing: "error",
  });
  if (!detail.item)
    throw createAppError("RECIPE_NOT_FOUND", "Recipe not found");
  const { sections, line } = buildRecipeLinePatch(
    detail.item,
    input.lineId,
    input.patch,
  );
  await executeEntity(context, {
    action: "update",
    entity: "recipe",
    id: input.recipeId,
    data: { sections },
  });
  return {
    recipeId: input.recipeId,
    line: {
      type: line.type,
      ingredientId: line.ingredientId,
      subRecipeId: line.recipeId,
      amounts: line.amounts,
      rawLine: line.rawLine,
      modifier: line.modifier,
    },
  };
}
