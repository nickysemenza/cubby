import { scoredEntities } from "@cubby/schemas/data-quality";
import {
  isEmbeddableEntity,
  searchableEntitySchema,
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
  enumerateOutdatedQuality,
  enumerateStaleRecipeTotals,
  enumerateUnindexedSearchEntities,
  rebuildDeclarations,
} from "~/server/generic/derived/repo/rebuild";
import {
  catchUpCursor,
  qualityCursor,
  type DerivedCatchUpCursor,
} from "~/server/generic/derived/repo/snapshot-state";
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

/** This sweep owns only the missing and outdated check publications. */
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
  const result: DirectPageResult = {
    cursor: {
      phase: "quality",
      processed: cursor.processed + ids.length,
      ...(next && { qualityKind: next }),
      ...(full && { afterQualityId: ids[ids.length - 1]! }),
    },
    done: !next,
  };
  if (!ids.length) return result;
  const rows = await prepareQualityPublications(db, kind, ids);
  return {
    ...result,
    async publish(tx) {
      await publishQualitySnapshots(tx, {
        kind,
        ids,
        rows,
        outdatedOnly: true,
      });
    },
  };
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
    return {
      cursor: nextCursor,
      done: false,
      async publish(tx) {
        await publishPreparedSearchDocuments(tx, prepared);
        if (
          productionEmbeddingRefreshPort.configured() &&
          (prepared.entries.length > 0 || prepared.missing.length > 0)
        ) {
          if (hasEmbeddable) {
            await scheduleEmbeddingSync(tx);
          }
          if (hasImage) {
            await schedulePhotoEmbeddingSync(tx);
          }
        }
      },
    };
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
      return {
        cursor: nextCursor,
        done: false,
        async publish(tx) {
          await compute.publish(tx, ids, prepared, 0);
        },
      };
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
      return {
        cursor: nextCursor,
        done: false,
        async publish(tx) {
          await compute.publish(tx, ids, prepared, 0);
        },
      };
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
    const nextCursor: DerivedCatchUpCursor = {
      ...cursor,
      phase: "search",
      afterRecipeId: null,
      afterMealRecipeId: null,
      kindIndex: nextKindIndex,
      skippedIds: moreInKind ? nextSkipped : [],
      dirtySearchRefs: [],
      processed: cursor.processed + prepared.entries.length,
    };

    return {
      cursor: nextCursor,
      done: searchDone,
      async publish(tx) {
        await publishPreparedSearchDocuments(tx, prepared);
        if (
          productionEmbeddingRefreshPort.configured() &&
          (prepared.entries.length > 0 || prepared.missing.length > 0)
        ) {
          if (isEmbeddableEntity(entity)) {
            await scheduleEmbeddingSync(tx);
          }
          if (entity === "image") {
            await schedulePhotoEmbeddingSync(tx);
          }
        }
      },
    };
  }

  return {
    cursor: {
      phase: "search",
      afterRecipeId: null,
      afterMealRecipeId: null,
      kindIndex: searchDeclarations.length,
      skippedIds: [],
      dirtySearchRefs: [],
      processed: cursor.processed,
    },
    done: true,
  };
}
