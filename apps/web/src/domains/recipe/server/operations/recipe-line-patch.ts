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
import { and, eq } from "drizzle-orm";
import type { z } from "zod";

import type { recipeLinePatchFields } from "~/domains/recipe/recipe.contract";
import {
  databaseForTransaction,
  withTransaction,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { recipe } from "~/server/db/schema";
import type { EntityKernelContext } from "~/server/entity-kernel/adapter";
import { executeEntity, executeEntityAs } from "~/server/entity-kernel/execute";
import { createAppError } from "~/server/errors/app-error";
import { enterRemovalGate } from "~/server/generic/removal/repo/kernel-writes";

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
    quantity: patch.amounts === undefined ? line.quantity : null,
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
    const nextOptions = sourceOptions.map((option, idx) =>
      idx === targetIdx ? linePrimaryAsOption(line) : option,
    );
    const promotedHasAmounts = (promoted.amounts?.length ?? 0) > 0;
    const promotedHasQty = promoted.quantity?.kind === "measured";
    if (promotedHasQty && !promotedHasAmounts && patch.amounts === undefined) {
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "This option has a structured measurement. Supply amounts to promote it.",
      );
    }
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

type StoredLine = RecipeDetail["sections"][number]["ingredients"][number];

export function locateRecipeLine(recipe: RecipeDetail, lineId: string) {
  for (const section of recipe.sections) {
    const line = section.ingredients.find(
      (candidate) => candidate.id === lineId,
    );
    if (line) return { section, line };
  }
  throw createAppError(
    "RECIPE_NOT_FOUND",
    `Line ${lineId} is not in recipe ${recipe.id}`,
  );
}

/** Rebuild the section update from the locked, live recipe and replace one line. */
export function writeRecipeLine(
  context: EntityKernelContext,
  input: { recipeId: RecipeShortcode; lineId: string },
  edit: (line: StoredLine) => LineInput,
) {
  return withTransaction(context.db, async (tx) => {
    await enterRemovalGate(tx);
    const db = databaseForTransaction(tx);
    const [locked] = await tx
      .select({ id: recipe.id })
      .from(recipe)
      .where(and(eq(recipe.shortcode, input.recipeId), notDeleted(recipe)))
      .for("update");
    if (!locked) throw createAppError("RECIPE_NOT_FOUND", "Recipe not found");

    const txContext = { ...context, db };
    const detail = await executeEntityAs(txContext, "get", {
      entity: "recipe",
      id: input.recipeId,
      missing: "error",
    });
    if (!detail.item)
      throw createAppError("RECIPE_NOT_FOUND", "Recipe not found");
    const { section, line } = locateRecipeLine(detail.item, input.lineId);
    const patched = edit(line);
    const ingredients = section.ingredients.map((candidate) =>
      candidate.id === line.id ? patched : recipeLineAsInput(candidate),
    );
    const sections: SectionsUpdate = detail.item.sections.map((candidate) =>
      candidate.id === section.id
        ? { id: candidate.id, ingredients }
        : { id: candidate.id },
    );
    await executeEntity(txContext, {
      action: "update",
      entity: "recipe",
      id: input.recipeId,
      data: { sections },
    });
    return patched;
  });
}

export async function patchRecipeLine(
  context: EntityKernelContext,
  input: { recipeId: RecipeShortcode; lineId: string; patch: RecipeLinePatch },
) {
  const line = await writeRecipeLine(context, input, (current) =>
    applyPatch(recipeLineAsInput(current), input.patch),
  );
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
