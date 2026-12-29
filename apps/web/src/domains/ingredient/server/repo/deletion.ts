import type { ActorContext } from "@cubby/schemas/context";
/**
 * Ingredient soft-delete with dependency guards.
 * The declared policy refuses live products and meal food entries and clears
 * plant links; only recipe usage needs its own three-level liveness guard.
 */
import type { IngredientId } from "@cubby/schemas/identifiers";
import { and, eq, inArray } from "drizzle-orm";

import type { Database, DrizzleTransaction } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { assertNoDependents } from "~/server/db/helpers/query";
import {
  ingredient,
  recipe,
  recipeSection,
  recipeSectionIngredient,
  recipeSectionIngredientOption,
} from "~/server/db/schema";
import { deleteByPolicy } from "~/server/generic/removal/repo/dispositions";

/**
 * Live recipe-line usages of the given ingredients — joined through section
 * and recipe so a usage whose parent recipe/section is soft-deleted doesn't
 * count. Must filter all three join levels (usage → section → recipe) so an
 * ingredient whose only usages live in soft-deleted recipes doesn't block
 * deletion — this matches `liveRecipeCountForIngredientSql`'s liveness
 * semantics, so the guard and the displayed recipe count never disagree.
 *
 * An orphaned usage row under a deleted recipe therefore never blocks.
 */
const findLiveRecipeUsagesOfIngredients = (
  db: Database | DrizzleTransaction,
  ids: IngredientId[],
) =>
  unwrapDb(db)
    .select({ ingredientId: recipeSectionIngredient.ingredientId })
    .from(recipeSectionIngredient)
    .innerJoin(
      recipeSection,
      and(
        eq(recipeSection.id, recipeSectionIngredient.recipeSectionId),
        notDeleted(recipeSection),
      ),
    )
    .innerJoin(
      recipe,
      and(eq(recipe.id, recipeSection.recipeId), notDeleted(recipe)),
    )
    .where(
      and(
        inArray(recipeSectionIngredient.ingredientId, ids),
        notDeleted(recipeSectionIngredient),
      ),
    );

const refuseRecipeReferences = (
  tx: DrizzleTransaction,
  references: { ingredientId: IngredientId | null }[],
) =>
  assertNoDependents({
    offendingParentIds: references.flatMap(({ ingredientId }) =>
      ingredientId ? [ingredientId] : [],
    ),
    fetchNames: (failedIds: IngredientId[]) =>
      tx
        .select({ name: ingredient.name })
        .from(ingredient)
        .where(inArray(ingredient.id, failedIds)),
    reason: "INGREDIENT_HAS_RECIPES",
    message: (count, names) =>
      `Cannot delete ${count} ingredient(s): ${names} are used in recipes.`,
  });

export const refuseLiveRecipeUsage = async (
  tx: DrizzleTransaction,
  ids: IngredientId[],
) =>
  refuseRecipeReferences(tx, await findLiveRecipeUsagesOfIngredients(tx, ids));

export const refuseLiveRecipeOptionUsage = async (
  tx: DrizzleTransaction,
  ids: IngredientId[],
) =>
  refuseRecipeReferences(
    tx,
    await tx
      .select({ ingredientId: recipeSectionIngredientOption.ingredientId })
      .from(recipeSectionIngredientOption)
      .innerJoin(
        recipeSectionIngredient,
        and(
          eq(
            recipeSectionIngredient.id,
            recipeSectionIngredientOption.recipeSectionIngredientId,
          ),
          notDeleted(recipeSectionIngredient),
        ),
      )
      .innerJoin(
        recipeSection,
        and(
          eq(recipeSection.id, recipeSectionIngredient.recipeSectionId),
          notDeleted(recipeSection),
        ),
      )
      .innerJoin(
        recipe,
        and(eq(recipe.id, recipeSection.recipeId), notDeleted(recipe)),
      )
      .where(
        and(
          inArray(recipeSectionIngredientOption.ingredientId, ids),
          notDeleted(recipeSectionIngredientOption),
        ),
      ),
  );

/** Ingredient deletes take uuids: the adapter and the problems sweep hold them. */
export const deleteIngredients = (
  db: Database,
  ids: IngredientId[],
  actor: ActorContext,
) =>
  deleteByPolicy(db, {
    entity: "ingredient",
    ids,
    actor,
  });
