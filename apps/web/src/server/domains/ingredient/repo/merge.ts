import type { ActorContext } from "@cubby/schemas/context";
/**
 * Ingredient merge: near-duplicate candidate detection (trigram self-join) and
 * the merge operation that folds aliases + re-points usages/products onto a
 * surviving target before hard-deleting the absorbed rows.
 */
import type { RecipeId } from "@cubby/schemas/identifiers";
import {
  type IngredientId,
  type IngredientShortcode,
  parseShortcodeFor,
} from "@cubby/schemas/identifiers";
import { type MergeSummaryOut } from "@cubby/schemas/ingredient";
import { and, asc, eq, inArray } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import { uniq } from "es-toolkit";

import type { Database } from "~/server/db";
import { DECLARED_EDGE_MERGE_POLICIES } from "~/server/db/generated/declared-edges.gen";
import { getDb, withTransaction } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { relationalSql } from "~/server/db/helpers/relational-sql";
import { getRelationalDb } from "~/server/db/relational";
import {
  ingredient,
  product,
  recipe,
  recipeSection,
  recipeSectionIngredient,
  recipeSectionIngredientOption,
} from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";
import {
  finalizeMerge,
  resolveMergeTargets,
} from "~/server/generic/merge/repo/core";
import { applyMergePolicy } from "~/server/generic/removal/repo/dispositions";
import { enterRemovalGate } from "~/server/generic/removal/repo/kernel-writes";

type IngredientSurvivorChanges = {
  mergedFrom: { from: null; to: string[] };
};

/**
 * The serialized {@link MergeSummaryOut} (aliasesAdded / recipesMoved /
 * productsMoved / deletedIds) plus the internal `affectedRecipeIds` the caller
 * marks stale + dispatches for recompute (never serialized — superset of the
 * moved set, see the read in `resolve`).
 */
export type MergeSummary = MergeSummaryOut & {
  affectedRecipeIds: RecipeId[];
  deletedEntityIds: IngredientId[];
};

/**
 * Distinct recipe ids that use any of the given ingredients (directly on a
 * section line, as an alternative option on a section line, or as a recipe's
 * `defaultSubstituteIngredientId`). Read with the same `tx`/db client the
 * caller is on so a dry-run and the transactional path share one query shape.
 */
const recipeIdsUsingIngredients = async (
  conn: Pick<ReturnType<typeof getDb>, "selectDistinct" | "select">,
  ingredientIds: IngredientId[],
): Promise<RecipeId[]> => {
  if (ingredientIds.length === 0) return [];
  const derivedRows = await conn
    .select({ id: ingredient.id })
    .from(ingredient)
    .where(
      and(
        inArray(ingredient.derivedFromIngredientId, ingredientIds),
        notDeleted(ingredient),
      ),
    );
  const expandedIngredientIds = uniq([
    ...ingredientIds,
    ...derivedRows.map((row) => row.id),
  ]);
  const [directRows, optionRows, defaultSubRows] = await Promise.all([
    conn
      .selectDistinct({ recipeId: recipeSection.recipeId })
      .from(recipeSectionIngredient)
      .innerJoin(
        recipeSection,
        eq(recipeSectionIngredient.recipeSectionId, recipeSection.id),
      )
      .where(
        inArray(recipeSectionIngredient.ingredientId, expandedIngredientIds),
      ),
    conn
      .selectDistinct({ recipeId: recipeSection.recipeId })
      .from(recipeSectionIngredientOption)
      .innerJoin(
        recipeSectionIngredient,
        eq(
          recipeSectionIngredientOption.recipeSectionIngredientId,
          recipeSectionIngredient.id,
        ),
      )
      .innerJoin(
        recipeSection,
        eq(recipeSectionIngredient.recipeSectionId, recipeSection.id),
      )
      .where(
        inArray(
          recipeSectionIngredientOption.ingredientId,
          expandedIngredientIds,
        ),
      ),
    conn
      .selectDistinct({ recipeId: recipe.id })
      .from(recipe)
      .where(
        inArray(recipe.defaultSubstituteIngredientId, expandedIngredientIds),
      ),
  ]);
  return uniq([
    ...directRows.map((r) => r.recipeId),
    ...optionRows.map((r) => r.recipeId),
    ...defaultSubRows.map((r) => r.recipeId),
  ]);
};

/**
 * Merge `mergeIds` into `keepId`: fold their names/aliases into the survivor,
 * then re-point their recipe lines + products onto it before hard-deleting
 * them. The absorbed recipes' totals are marked stale
 * (`totalsComputedAt = null`) **inside the transaction** so they are never
 * silently wrong; the caller dispatches the (potentially heavy) recompute off
 * the request path.
 *
 * Takes the same `{keepId, mergeIds}` SHORTCODE pair as the other three merges
 * and resolves it through the shared {@link resolveMergeTargets}. It used to
 * take branded uuids resolved by its router, which made it the one merge whose
 * public contract a generic caller could not reuse.
 *
 * Fails loudly — and writes nothing — when:
 * - `keepId` is itself in `mergeIds` (`MERGE_SELF_REFERENCE`, raised by
 *   `resolveMergeTargets` — the same refusal every merge and every merge
 *   preview now makes), or
 * - any id doesn't resolve to a live ingredient (the old code silently no-op'd
 *   on a typo'd/deleted id, returning "success" while changing nothing).
 */
export const mergeIngredients = async (
  db: Database,
  input: { keepId: string; mergeIds: readonly string[] },
  actor: ActorContext,
): Promise<MergeSummary> => {
  const { keepId: target, loserIds: uniqueAliases } = await resolveMergeTargets(
    db,
    { entity: "ingredient", keepId: input.keepId, mergeIds: input.mergeIds },
  );

  // Validate + resolve against the given client; returns the survivor + the
  // freshly-computed alias set + the absorbed recipes. Shared by both paths so
  // the dry-run and the real merge can't diverge on what counts as valid.
  const resolve = async (
    conn: ReturnType<typeof getDb>,
  ): Promise<{
    newAliases: string[];
    aliasesAdded: string[];
    deletedIds: IngredientShortcode[];
    deletedEntityIds: IngredientId[];
    /** Recipes whose lines move off an alias onto the target (the summary count). */
    movedRecipeIds: RecipeId[];
    /**
     * Every recipe whose totals can change — alias-using AND already-target-using
     * (moving the aliases' products onto the target shifts the target's cost). The
     * recompute / stale-marking set; superset of movedRecipeIds.
     */
    affectedRecipeIds: RecipeId[];
    productsMoved: number;
  }> => {
    const targetRec = await getRelationalDb(conn).query.ingredient.findFirst({
      // notDeleted: a soft-deleted target would otherwise pass validation and
      // recipe lines would re-point onto a row hidden from every normal query.
      where: {
        RAW: (table: PgTable) =>
          relationalSql(
            table,
            and(eq(ingredient.id, target), notDeleted(ingredient)),
          ),
      },
    });
    if (!targetRec) {
      throw createAppError(
        "INGREDIENT_NOT_FOUND",
        `Target ingredient ${target} not found`,
      );
    }

    const aliasRecs = await getRelationalDb(conn).query.ingredient.findMany({
      where: {
        RAW: (table: PgTable) =>
          relationalSql(
            table,
            and(inArray(ingredient.id, uniqueAliases), notDeleted(ingredient)),
          ),
      },
    });
    // Fail loud on a no-op: any id that didn't resolve to a live ingredient is a
    // typo or already-deleted row, NOT a silent success.
    if (aliasRecs.length !== uniqueAliases.length) {
      const found = new Set(aliasRecs.map((a) => a.id));
      const missing = uniqueAliases.filter((id) => !found.has(id));
      throw createAppError(
        "INGREDIENT_NOT_FOUND",
        `Alias ingredient(s) not found or already deleted: ${missing.join(", ")}`,
      );
    }

    const newAliases = uniq([
      ...targetRec.aliases,
      ...aliasRecs.map((a) => a.name),
      ...aliasRecs.flatMap((a) => a.aliases ?? []),
    ]);
    const existing = new Set(targetRec.aliases);
    // Read both sets BEFORE the re-point: lines using an alias are the ones that
    // move; recipes already using the target also need recompute because the
    // moved products change the target's cost. `[...aliases, target]` is exactly
    // the post-merge target-using set the old `recomputeForIngredient(target)`
    // covered.
    const movedRecipeIds = await recipeIdsUsingIngredients(conn, uniqueAliases);
    const affectedRecipeIds = await recipeIdsUsingIngredients(conn, [
      ...uniqueAliases,
      target,
    ]);
    const movedProducts = await conn
      .select({ id: product.id })
      .from(product)
      .where(inArray(product.ingredientId, uniqueAliases));
    return {
      newAliases,
      aliasesAdded: newAliases.filter((a) => !existing.has(a)),
      deletedIds: aliasRecs.map((a) =>
        parseShortcodeFor("ingredient", a.shortcode),
      ),
      deletedEntityIds: aliasRecs.map((a) => a.id),
      movedRecipeIds,
      affectedRecipeIds,
      productsMoved: movedProducts.length,
    };
  };

  return await withTransaction(db, async (tx) => {
    await enterRemovalGate(tx);
    const r = await resolve(tx);

    // fold the absorbed names/aliases into the survivor
    await tx
      .update(ingredient)
      .set({
        aliases: r.newAliases,
      })
      .where(eq(ingredient.id, target));

    // Re-point every declared edge onto the target: each is a real FK that
    // would abort the HARD delete below, tombstones included.
    await applyMergePolicy(tx, {
      entity: "ingredient",
      policy: DECLARED_EDGE_MERGE_POLICIES.ingredient,
      keepId: target,
      loserIds: uniqueAliases,
      liveOnly: false,
      overrides: {
        "Ingredient.derivedFromIngredientId": async (mergeTx, loserIds) => {
          // If the survivor itself derived from a loser, clear its derivation
          // so repointing never creates a self-reference.
          await mergeTx
            .update(ingredient)
            .set({
              derivedFromIngredientId: null,
              yieldFactor: null,
              nutritionMode: null,
            })
            .where(
              and(
                eq(ingredient.id, target),
                inArray(ingredient.derivedFromIngredientId, [...loserIds]),
              ),
            );
          // Any remaining children (including tombstones) pointing at a loser
          // repoint onto the survivor unless the survivor itself is derived
          // (depth-1 invariant: refuse merging a source with live derived
          // children into an already-derived ingredient).
          const [survivorRow] = await mergeTx
            .select({
              derivedFromIngredientId: ingredient.derivedFromIngredientId,
            })
            .from(ingredient)
            .where(eq(ingredient.id, target))
            .limit(1);
          const dependentRows = await mergeTx
            .select({ id: ingredient.id, deletedAt: ingredient.deletedAt })
            .from(ingredient)
            .where(inArray(ingredient.derivedFromIngredientId, [...loserIds]));
          if (dependentRows.length === 0) return;
          if (survivorRow?.derivedFromIngredientId != null) {
            const hasLiveDependent = dependentRows.some(
              (row) => row.deletedAt === null,
            );
            if (hasLiveDependent) {
              throw createAppError(
                "CONSTRAINT_VIOLATION",
                "Cannot merge a source ingredient with live derived ingredients into another derived ingredient (max depth 1).",
              );
            }
            await mergeTx
              .update(ingredient)
              .set({
                derivedFromIngredientId: null,
                yieldFactor: null,
                nutritionMode: null,
              })
              .where(
                inArray(ingredient.derivedFromIngredientId, [...loserIds]),
              );
            return;
          }
          await mergeTx
            .update(ingredient)
            .set({ derivedFromIngredientId: target })
            .where(inArray(ingredient.derivedFromIngredientId, [...loserIds]));
        },
        "RecipeSectionIngredientOption.ingredientId": async (
          mergeTx,
          loserIds,
        ) => {
          const allMergedIds = [target, ...loserIds];
          // Lines that already have the survivor (or a loser being repointed to
          // it) as either the primary line target or an existing live option
          // cannot keep another live option pointing to the survivor.
          const [existingOptionLines, primaryTargetLines] = await Promise.all([
            mergeTx
              .select({
                lineId: recipeSectionIngredientOption.recipeSectionIngredientId,
              })
              .from(recipeSectionIngredientOption)
              .where(
                and(
                  eq(recipeSectionIngredientOption.ingredientId, target),
                  notDeleted(recipeSectionIngredientOption),
                ),
              ),
            mergeTx
              .select({ lineId: recipeSectionIngredient.id })
              .from(recipeSectionIngredient)
              .where(
                and(
                  inArray(recipeSectionIngredient.ingredientId, allMergedIds),
                  notDeleted(recipeSectionIngredient),
                ),
              ),
          ]);
          const occupiedLines = new Set<string>([
            ...existingOptionLines.map((row) => row.lineId),
            ...primaryTargetLines.map((row) => row.lineId),
          ]);

          const liveLoserOptions = await mergeTx
            .select({
              id: recipeSectionIngredientOption.id,
              lineId: recipeSectionIngredientOption.recipeSectionIngredientId,
            })
            .from(recipeSectionIngredientOption)
            .where(
              and(
                inArray(recipeSectionIngredientOption.ingredientId, [
                  ...loserIds,
                ]),
                notDeleted(recipeSectionIngredientOption),
              ),
            )
            .orderBy(
              asc(recipeSectionIngredientOption.sortOrder),
              asc(recipeSectionIngredientOption.createdAt),
              asc(recipeSectionIngredientOption.id),
            );

          const collidingIds: string[] = [];
          for (const opt of liveLoserOptions) {
            if (occupiedLines.has(opt.lineId)) {
              collidingIds.push(opt.id);
            } else {
              occupiedLines.add(opt.lineId);
            }
          }
          if (collidingIds.length > 0) {
            await mergeTx
              .delete(recipeSectionIngredientOption)
              .where(inArray(recipeSectionIngredientOption.id, collidingIds));
          }

          await mergeTx
            .update(recipeSectionIngredientOption)
            .set({ ingredientId: target })
            .where(
              inArray(recipeSectionIngredientOption.ingredientId, [
                ...loserIds,
              ]),
            );
        },
      },
    });

    // Delete the absorbed ingredients AND cascade their search embeddings, as
    // one call — see `finalizeMerge`'s doc for why those can't be separated.
    // This is the repo's one HARD-delete merge; the hard-deleted rows still get
    // SOFT-deleted embeddings, same as a collapsed inventory source row.
    const survivorChanges: IngredientSurvivorChanges = {
      mergedFrom: { from: null, to: uniqueAliases },
    };
    const { removed } = await finalizeMerge(tx, {
      entity: "ingredient",
      table: ingredient,
      keepId: target,
      loserIds: uniqueAliases,
      removal: "hard",
      actor,
      survivorChanges,
    });

    // Correctness floor: flag the absorbed recipes stale atomically with the
    // merge, so they read as pending — countable on Settings → Maintenance
    // (countStaleRecipeTotals) and healable by recompute-all — even if the
    // dispatched recompute never lands.
    if (r.affectedRecipeIds.length > 0) {
      await tx
        .update(recipe)
        .set({ totalsComputedAt: null })
        .where(inArray(recipe.id, r.affectedRecipeIds));
    }

    return {
      aliasesAdded: r.aliasesAdded,
      recipesMoved: r.movedRecipeIds.length,
      productsMoved: r.productsMoved,
      merged: removed,
      deletedIds: r.deletedIds,
      deletedEntityIds: r.deletedEntityIds,
      affectedRecipeIds: r.affectedRecipeIds,
    };
  });
};
