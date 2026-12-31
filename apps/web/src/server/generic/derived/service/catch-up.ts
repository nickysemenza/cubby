import { scoredEntities } from "@cubby/schemas/data-quality";
import {
  isEmbeddableEntity,
  searchableEntitySchema,
  type SearchableEntity,
} from "@cubby/schemas/search";

import type { Database } from "~/server/db/database";
import { loadDerivedCatchUpDomainHooks } from "~/server/entity-kernel/plugins";
import { QUALITY_BATCH_SIZE } from "~/server/generic/data-quality/repo/derived";
import {
  prepareQualityPublications,
  publishQualitySnapshots,
} from "~/server/generic/data-quality/repo/stored";
import {
  isDerivedSink,
  type DerivedComputes,
} from "~/server/generic/derived/repo/compute";
import {
  captureQualityTargetFence,
  contributingCaptureTables,
  enumerateOutdatedQuality,
  enumerateStaleRecipeTotals,
  enumerateUnindexedSearchEntities,
  publishSnapshotPage,
  readQualityTargetState,
  rebuildDeclarations,
} from "~/server/generic/derived/repo/rebuild";
import {
  catchUpCursor,
  qualityCursor,
  type DerivedCatchUpCursor,
} from "~/server/generic/derived/repo/snapshot-state";
import {
  captureSourceRevisionFence,
  publishFencedProjectionObligation,
  StaleSourceRevision,
  type SourceRevisionFence,
} from "~/server/generic/derived/repo/write-capture";
import {
  prepareSearchDocuments,
  publishPreparedSearchDocuments,
} from "~/server/generic/search/repo/search-document";
import type {
  DirectPageClaim,
  DirectPageResult,
  PageJson,
} from "~/server/workflows/background-tasks/direct-page";
import {
  productionEmbeddingRefreshPort,
  scheduleEmbeddingSync,
  schedulePhotoEmbeddingSync,
} from "~/server/workflows/background-tasks/embedding";

const RECIPE_TOTALS_BATCH_SIZE = 20;
const MEAL_RECIPE_DECISION_TOTALS_BATCH_SIZE = 20;
const SEARCH_CATCH_UP_BATCH_SIZE = 50;
const CATCH_UP_FENCE_YIELD_MS = 2_000;
const QUALITY_CATCH_UP_MAX_FENCE_RETRIES = 2;
const MAX_CATCH_UP_RESTARTS = 1;

function recipeTotalsTables(): string[] {
  const declaration = rebuildDeclarations().find(
    (entry) => entry.compute === "recipe.totals",
  );
  return declaration
    ? contributingCaptureTables(declaration)
    : [
        "EntityExternalId",
        "Ingredient",
        "Product",
        "ProductUnitMapping",
        "Recipe",
        "RecipeSection",
        "RecipeSectionIngredient",
        "RecipeSectionIngredientOption",
      ];
}

/** Source tables contributing to planned meal decision totals (includes all recipe costing inputs). */
export function mealDecisionTotalsTables(): string[] {
  return [...new Set([...recipeTotalsTables(), "MealRecipe"])].sort();
}

function searchTablesForEntities(
  entities: readonly SearchableEntity[],
): string[] {
  const kindSet = new Set(entities);
  const tables = new Set<string>();
  for (const declaration of rebuildDeclarations()) {
    if (
      declaration.rebuildPhase === "search" &&
      kindSet.has(declaration.entity as SearchableEntity)
    ) {
      for (const table of contributingCaptureTables(declaration)) {
        tables.add(table);
      }
    }
  }
  return [...tables].sort();
}

/**
 * Shared terminal check for both nonempty final search pages and empty search
 * completion: re-checks earlier phases at most `MAX_CATCH_UP_RESTARTS` times
 * so late-arriving stale recipe/meal rows are caught while persistently
 * uncomputable rows cannot loop infinitely.
 */
async function finishSearchPhase(
  db: Database,
  cursor: DerivedCatchUpCursor,
  searchDeclarationCount: number,
  processed: number,
): Promise<{ cursor: DerivedCatchUpCursor; done: boolean }> {
  if (cursor.restarts < MAX_CATCH_UP_RESTARTS) {
    const { enumerateStaleMealRecipeDecisionTotals } =
      await loadDerivedCatchUpDomainHooks();
    const [staleRecipes, staleMeals] = await Promise.all([
      enumerateStaleRecipeTotals(db, null, 1),
      enumerateStaleMealRecipeDecisionTotals(db, null, 1),
    ]);
    if (staleRecipes.length > 0 || staleMeals.length > 0) {
      return {
        cursor: {
          phase: "recipe_totals",
          afterRecipeId: null,
          afterMealRecipeId: null,
          kindIndex: 0,
          skippedIds: [],
          dirtySearchRefs: [],
          processed,
          restarts: cursor.restarts + 1,
        },
        done: false,
      };
    }
  }
  return {
    cursor: {
      phase: "search",
      afterRecipeId: null,
      afterMealRecipeId: null,
      kindIndex: searchDeclarationCount,
      skippedIds: [],
      dirtySearchRefs: [],
      processed,
      restarts: cursor.restarts,
    },
    done: true,
  };
}

/**
 * This sweep owns only missing and outdated check publications.
 *
 * Uses per-target entity fencing (target row `xmin` + per-target
 * `DerivedDirtyTarget` versions + `FOR KEY SHARE` liveness verification) rather
 * than global drain `xmin` or whole-table digests across every contributing
 * table, with bounded retries (`QUALITY_CATCH_UP_MAX_FENCE_RETRIES`) so
 * unrelated concurrent writes can never livelock cursor advancement and
 * compacted/deleted `Email` rows can never have a `QualitySnapshot` republished.
 */
export async function catchUpQualityPage(
  db: Database,
  raw: PageJson | null,
  deadline?: number,
): Promise<DirectPageResult> {
  const cursor = qualityCursor(raw);
  const limit = QUALITY_BATCH_SIZE;
  const page = await enumerateOutdatedQuality(
    db,
    cursor.qualityKind ?? scoredEntities[0],
    cursor.afterQualityId,
    limit,
    deadline,
  );
  if (!page)
    return {
      done: true,
      cursor: { phase: "quality", processed: cursor.processed },
    };
  const { kind, ids } = page;
  const full = ids.length === limit;
  const next = full ? kind : scoredEntities[scoredEntities.indexOf(kind) + 1];
  const nextCursor: PageJson = {
    phase: "quality",
    processed: cursor.processed + ids.length,
    ...(next && { qualityKind: next }),
    ...(full && { afterQualityId: ids[ids.length - 1]! }),
  };
  const outcome: Pick<DirectPageResult, "cursor" | "done"> = {
    cursor: nextCursor,
    done: !next,
  };
  if (!ids.length) return outcome;
  const targetFence = await captureQualityTargetFence(db, kind, ids);
  const rows = await prepareQualityPublications(db, kind, ids);
  const result: DirectPageResult = {
    ...outcome,
    async publish(tx) {
      await publishSnapshotPage(tx, async (publishTx) => {
        const current = await readQualityTargetState(
          publishTx,
          kind,
          ids,
          true,
        );
        const broadAdvanced =
          BigInt(current.broadVersion) > BigInt(targetFence.broadVersion);
        const freshIds: string[] = [];
        const staleIds: string[] = [];
        for (const id of ids) {
          const liveXmin = current.entityXmins.get(id);
          // Target was deleted/compacted/tombstoned since prepare: never republish.
          if (liveXmin === undefined) continue;
          const capturedXmin = targetFence.entityXmins.get(id);
          const capturedDirty = targetFence.dirtyVersions.get(id) ?? "0";
          const currentDirty = current.dirtyVersions.get(id) ?? "0";
          if (
            broadAdvanced ||
            capturedXmin === undefined ||
            liveXmin !== capturedXmin ||
            currentDirty !== capturedDirty
          ) {
            staleIds.push(id);
          } else {
            freshIds.push(id);
          }
        }

        if (freshIds.length > 0) {
          const freshSet = new Set(freshIds);
          await publishQualitySnapshots(publishTx, {
            kind,
            ids: freshIds,
            rows: rows.filter((row) => freshSet.has(row.entityId)),
            outdatedOnly: true,
          });
        }

        // Only rewind on zero-progress page contention, strictly bounded by
        // QUALITY_CATCH_UP_MAX_FENCE_RETRIES so hot/concurrent writes never livelock.
        if (
          staleIds.length > 0 &&
          freshIds.length === 0 &&
          cursor.fenceRetries < QUALITY_CATCH_UP_MAX_FENCE_RETRIES
        ) {
          result.cursor = {
            phase: "quality",
            processed: cursor.processed,
            ...(cursor.qualityKind && { qualityKind: cursor.qualityKind }),
            ...(cursor.afterQualityId && {
              afterQualityId: cursor.afterQualityId,
            }),
            fenceRetries: cursor.fenceRetries + 1,
          };
          result.done = false;
          result.availableAt = new Date(Date.now() + CATCH_UP_FENCE_YIELD_MS);
        }
      });
    },
  };
  return result;
}

function fencedCatchUpResult(
  outcome: Pick<DirectPageResult, "cursor" | "done">,
  retryCursor: PageJson,
  revisionFence: SourceRevisionFence,
  publish: (tx: Database) => Promise<void>,
): DirectPageResult {
  const result: DirectPageResult = {
    ...outcome,
    async publish(tx) {
      try {
        await publishSnapshotPage(tx, async (publishTx) => {
          await publishFencedProjectionObligation(
            publishTx,
            revisionFence,
            () => publish(publishTx),
          );
        });
      } catch (error) {
        if (!(error instanceof StaleSourceRevision)) throw error;
        result.cursor = retryCursor;
        result.done = false;
        result.availableAt = new Date(Date.now() + CATCH_UP_FENCE_YIELD_MS);
      }
    },
  };
  return result;
}

/**
 * Immediate catalog-lane catch-up for stale `Recipe.totals`, then stale
 * `MealRecipe.decisionTotals` (which derive from them), and missing
 * `SearchDocument` rows. Runs ahead of the full `derived.snapshot` cycle so
 * newly imported recipes and bulk writes become searchable and costed within
 * seconds instead of waiting behind full quality sweeps.
 */
export async function catchUpDerivedPage(
  db: Database,
  computes: DerivedComputes,
  raw: PageJson | null,
  _claim: DirectPageClaim,
): Promise<DirectPageResult> {
  const cursor = catchUpCursor(raw);

  if (cursor.dirtySearchRefs.length > 0) {
    const batch = cursor.dirtySearchRefs.slice(0, SEARCH_CATCH_UP_BATCH_SIZE);
    const remaining = cursor.dirtySearchRefs.slice(batch.length);
    const revisionFence = await captureSourceRevisionFence(
      db,
      searchTablesForEntities(batch.map((ref) => ref.entityKind)),
      [],
      undefined,
      { trackDrainXmin: true },
    );
    const prepared = await prepareSearchDocuments(db, batch);
    const hasEmbeddable = batch.some((ref) =>
      isEmbeddableEntity(ref.entityKind),
    );
    const hasImage = batch.some((ref) => ref.entityKind === "image");
    const nextCursor: DerivedCatchUpCursor = {
      ...cursor,
      phase: "recipe_totals",
      afterRecipeId: null,
      afterMealRecipeId: null,
      kindIndex: 0,
      skippedIds: [],
      dirtySearchRefs: remaining,
      processed: cursor.processed + prepared.entries.length,
    };
    return fencedCatchUpResult(
      { cursor: nextCursor, done: false },
      cursor,
      revisionFence,
      async (publishTx) => {
        await publishPreparedSearchDocuments(publishTx, prepared);
        if (
          productionEmbeddingRefreshPort.configured() &&
          (prepared.entries.length > 0 || prepared.missing.length > 0)
        ) {
          if (hasEmbeddable) {
            await scheduleEmbeddingSync(publishTx);
          }
          if (hasImage) {
            await schedulePhotoEmbeddingSync(publishTx);
          }
        }
      },
    );
  }

  if (cursor.phase === "recipe_totals") {
    const ids = await enumerateStaleRecipeTotals(
      db,
      cursor.afterRecipeId,
      RECIPE_TOTALS_BATCH_SIZE,
    );
    if (ids.length > 0) {
      const compute = computes["recipe.totals"];
      if (!compute || !isDerivedSink(compute)) {
        throw new Error("Rebuild compute missing or not a sink: recipe.totals");
      }
      const revisionFence = await captureSourceRevisionFence(
        db,
        recipeTotalsTables(),
        [],
        undefined,
        { trackDrainXmin: true },
      );
      const prepared = await compute.prepare(db, ids);
      const moreRecipes = ids.length === RECIPE_TOTALS_BATCH_SIZE;
      const nextCursor: DerivedCatchUpCursor = {
        ...cursor,
        phase: moreRecipes ? "recipe_totals" : "meal_recipe_decision_totals",
        afterRecipeId: moreRecipes ? (ids.at(-1) ?? null) : null,
        afterMealRecipeId: null,
        kindIndex: 0,
        skippedIds: [],
        dirtySearchRefs: [],
        processed: cursor.processed + ids.length,
      };
      return fencedCatchUpResult(
        { cursor: nextCursor, done: false },
        cursor,
        revisionFence,
        async (publishTx) => {
          await compute.publish(publishTx, ids, prepared, 0);
        },
      );
    }
  }

  if (
    cursor.phase === "recipe_totals" ||
    cursor.phase === "meal_recipe_decision_totals"
  ) {
    const afterId =
      cursor.phase === "meal_recipe_decision_totals"
        ? cursor.afterMealRecipeId
        : null;
    const {
      MEAL_RECIPE_DECISION_TOTALS_COMPUTE,
      enumerateStaleMealRecipeDecisionTotals,
    } = await loadDerivedCatchUpDomainHooks();
    const ids = await enumerateStaleMealRecipeDecisionTotals(
      db,
      afterId,
      MEAL_RECIPE_DECISION_TOTALS_BATCH_SIZE,
    );
    if (ids.length > 0) {
      const compute = computes[MEAL_RECIPE_DECISION_TOTALS_COMPUTE];
      if (!compute || !isDerivedSink(compute)) {
        throw new Error(
          `Catch-up compute missing or not a sink: ${MEAL_RECIPE_DECISION_TOTALS_COMPUTE}`,
        );
      }
      const revisionFence = await captureSourceRevisionFence(
        db,
        mealDecisionTotalsTables(),
        [],
        undefined,
        { trackDrainXmin: true },
      );
      const prepared = await compute.prepare(db, ids);
      const more = ids.length === MEAL_RECIPE_DECISION_TOTALS_BATCH_SIZE;
      const nextCursor: DerivedCatchUpCursor = {
        ...cursor,
        phase: more ? "meal_recipe_decision_totals" : "search",
        afterRecipeId: null,
        afterMealRecipeId: more ? (ids.at(-1) ?? null) : null,
        kindIndex: 0,
        skippedIds: [],
        dirtySearchRefs: [],
        processed: cursor.processed + ids.length,
      };
      return fencedCatchUpResult(
        { cursor: nextCursor, done: false },
        cursor,
        revisionFence,
        async (publishTx) => {
          await compute.publish(publishTx, ids, prepared, 0);
        },
      );
    }
  }

  const searchDeclarations = rebuildDeclarations().filter(
    (entry) => entry.rebuildPhase === "search",
  );
  let kindIndex = cursor.phase === "search" ? cursor.kindIndex : 0;
  let skippedIds = cursor.phase === "search" ? cursor.skippedIds : [];

  while (kindIndex < searchDeclarations.length) {
    const declaration = searchDeclarations[kindIndex]!;
    const entity = searchableEntitySchema.parse(declaration.entity);
    const ids = await enumerateUnindexedSearchEntities(
      db,
      entity,
      declaration.table,
      skippedIds,
      SEARCH_CATCH_UP_BATCH_SIZE,
    );
    if (ids.length === 0) {
      kindIndex += 1;
      skippedIds = [];
      continue;
    }

    const revisionFence = await captureSourceRevisionFence(
      db,
      contributingCaptureTables(declaration),
      [],
      undefined,
      { trackDrainXmin: true },
    );
    const prepared = await prepareSearchDocuments(
      db,
      ids.map((entityId) => ({ entityKind: entity, entityId })),
    );
    const nextSkipped = [
      ...skippedIds,
      ...prepared.missing.map((ref) => ref.entityId),
    ];
    const moreInKind =
      ids.length === SEARCH_CATCH_UP_BATCH_SIZE && prepared.entries.length > 0;
    const nextKindIndex = moreInKind ? kindIndex : kindIndex + 1;
    const searchDone = nextKindIndex >= searchDeclarations.length;
    const nextProcessed = cursor.processed + prepared.entries.length;
    const terminal = searchDone
      ? await finishSearchPhase(
          db,
          cursor,
          searchDeclarations.length,
          nextProcessed,
        )
      : null;
    const nextCursor: DerivedCatchUpCursor = terminal
      ? terminal.cursor
      : {
          ...cursor,
          phase: "search",
          afterRecipeId: null,
          afterMealRecipeId: null,
          kindIndex: nextKindIndex,
          skippedIds: moreInKind ? nextSkipped : [],
          dirtySearchRefs: [],
          processed: nextProcessed,
        };

    return fencedCatchUpResult(
      { cursor: nextCursor, done: terminal ? terminal.done : false },
      {
        ...cursor,
        phase: "search",
        afterRecipeId: null,
        afterMealRecipeId: null,
        kindIndex,
        skippedIds,
        dirtySearchRefs: [],
      },
      revisionFence,
      async (publishTx) => {
        await publishPreparedSearchDocuments(publishTx, prepared);
        if (
          productionEmbeddingRefreshPort.configured() &&
          (prepared.entries.length > 0 || prepared.missing.length > 0)
        ) {
          if (isEmbeddableEntity(entity)) {
            await scheduleEmbeddingSync(publishTx);
          }
          if (entity === "image") {
            await schedulePhotoEmbeddingSync(publishTx);
          }
        }
      },
    );
  }

  return finishSearchPhase(
    db,
    cursor,
    searchDeclarations.length,
    cursor.processed,
  );
}
