/**
 * Every stored derived value's compute adapter, by the `compute` id its
 * declaration names (ADR 0021). The drain looks adapters up here only.
 */
import { parseEntityId, type ProductId } from "@cubby/schemas/identifiers";
import {
  type SearchableEntity,
  searchableEntities,
  isEmbeddableEntity,
} from "@cubby/schemas/search";
import { sql } from "drizzle-orm";
import { z } from "zod";

import { expenseDerivedComputes } from "~/domains/expense/server/repo/derived";
import { ingredientReadSnapshotSink } from "~/domains/ingredient/server/repo/read-snapshot";
import { inventoryDerivedComputes } from "~/domains/inventory/server/repo/derived";
import { locationDerivedComputes } from "~/domains/location/server/repo/derived";
import {
  MEAL_RECIPE_DECISION_TOTALS_COMPUTE,
  commitMealRecipeDecisionTotals,
  enumerateStaleMealRecipeDecisionTotals,
  prepareMealRecipeDecisionTotals,
} from "~/domains/meal/server/repo/decision-totals";
import { dueProductConversions } from "~/domains/product/server/repo/conversion-coverage";
import { productDerivedComputes } from "~/domains/product/server/repo/derived";
import { productListFactsSink } from "~/domains/product/server/repo/list-facts";
import {
  computeProductReadFacts,
  productFoodCompute,
} from "~/domains/product/server/repo/read-facts";
import { projectDerivedComputes } from "~/domains/project/server/repo/derived";
import { purchaseReadSnapshotSink } from "~/domains/purchase/server/repo/purchase-read-snapshot";
import { RecipeCostingService } from "~/domains/recipe/server/repo/recipe-costing";
import { commitRecipeTotals } from "~/domains/recipe/server/repo/totals";
import { shipmentDerivedComputes } from "~/domains/shipment/server/repo/event-summary";
import { shipmentSellerSink } from "~/domains/shipment/server/repo/shipment-vendor";
import { requestUsdaRelease } from "~/domains/usda-release/server/service/client";
import { vendorReadSnapshotSink } from "~/domains/vendor/server/repo/read-snapshot";
import { USDAClient } from "~/server/clients/usda";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { qualityDerivedComputes } from "~/server/generic/data-quality/repo/derived";
import {
  type DerivedAdapter,
  type DerivedComputes,
  derivedSink,
} from "~/server/generic/derived/repo/compute";
import { requestDerivedCatchUp } from "~/server/generic/derived/repo/rebuild";
import { prepareProductConversionCoverage } from "~/server/generic/problems/service/problems.service";
import {
  prepareSearchDocuments,
  publishPreparedSearchDocuments,
} from "~/server/generic/search/repo/search-document";
import type {
  DirectPageResult,
  PageJson,
} from "~/server/workflows/background-tasks/direct-page";
import {
  scheduleEmbeddingSync,
  schedulePhotoEmbeddingSync,
  productionEmbeddingRefreshPort,
} from "~/server/workflows/background-tasks/embedding";

/**
 * What an embedding sync reads from these records' search documents: each
 * live document's embedding text hash (and, for photos, its source hash).
 */
const embeddingState = async (
  db: Database,
  entity: SearchableEntity,
  ids: readonly string[],
): Promise<string> => {
  const { rows } = await getDb(db).execute<{ state: string | null }>(sql`
    SELECT string_agg(
      d."entityId"::text || ':' || coalesce(d."embeddingTextHash", '') || ':' ||
        ${entity === "image" ? sql`d."sourceHash"` : sql`''`},
      ',' ORDER BY d."entityId") AS state
    FROM "SearchDocument" d
    WHERE d."entityKind" = ${entity}
      AND d."entityId" = ANY(${uuidArrayParam(ids)})
      AND ${notDeleted("d")}`);
  return rows[0]?.state ?? "";
};

/**
 * A record's search document: rebuilt from current sources and, for semantic
 * entities, schedules `embedding_sync` once publication changed what it embeds.
 */
const searchSink = (entity: SearchableEntity) =>
  derivedSink({
    preparationBatchSize: 200,
    prepare: (db, ids) =>
      prepareSearchDocuments(
        db,
        ids.map((entityId) => ({ entityKind: entity, entityId })),
      ),
    publish: async (tx, ids, prepared) => {
      const keep = new Set(ids);
      const current = {
        entries: prepared.entries.filter((entry) =>
          keep.has(entry.source.entityId),
        ),
        missing: prepared.missing.filter((ref) => keep.has(ref.entityId)),
      };
      const scheduling =
        productionEmbeddingRefreshPort.configured() &&
        isEmbeddableEntity(entity) &&
        (current.entries.length > 0 || current.missing.length > 0);
      const before = scheduling ? await embeddingState(tx, entity, ids) : "";
      await publishPreparedSearchDocuments(tx, current);
      // An unchanged re-publication (every snapshot cycle) leaves nothing new
      // to embed, so it schedules no sync job.
      if (scheduling && (await embeddingState(tx, entity, ids)) !== before) {
        if (isEmbeddableEntity(entity)) {
          await scheduleEmbeddingSync(tx);
        }
        if (entity === "image") {
          await schedulePhotoEmbeddingSync(tx);
        }
      }
    },
  });

/** Recipe cost and nutrition totals, prepared with USDA outside publication. */
const recipeTotalsSink = derivedSink({
  prepare: async (db, ids) => {
    // Per-record preparation repeats the same closure hundreds of times and
    // can outlive the page's lease before any work is published.
    const service = new RecipeCostingService(db, {
      findFoodsBatch: (lookups) =>
        new USDAClient(requestUsdaRelease()).findFoodsBatch(lookups),
    });
    const totals: Awaited<ReturnType<typeof service.computeStoredTotals>> =
      new Map();
    // Bound the ingredient graph retained at once; a page can contain 500 marks.
    for (let start = 0; start < ids.length; start += 20)
      for (const [id, value] of await service.computeStoredTotals(
        ids.slice(start, start + 20).map((id) => parseEntityId("recipe", id)),
      ))
        totals.set(id, value);
    return totals;
  },
  publish: async (tx, ids, totals) => {
    const updates = ids.flatMap((id) => {
      const value = totals.get(id);
      return value ? [{ id: parseEntityId("recipe", id), totals: value }] : [];
    });
    if (updates.length === 0) return;
    await commitRecipeTotals(tx, { updates, freshOnlyIds: [] });
    // Planned decision totals derive from these and drain only in catch-up.
    if ((await enumerateStaleMealRecipeDecisionTotals(tx, null, 1)).length > 0)
      await requestDerivedCatchUp(tx);
  },
});

/**
 * Decision-adjusted totals of planned recipes (`MealRecipe.decisionTotals`),
 * drained by the catch-up after `recipe.totals` since they derive from it.
 */
const mealRecipeDecisionTotalsSink = derivedSink({
  preparationBatchSize: 20,
  prepare: (db, ids) =>
    prepareMealRecipeDecisionTotals(
      db,
      new RecipeCostingService(db, {
        findFoodsBatch: (lookups) =>
          new USDAClient(requestUsdaRelease()).findFoodsBatch(lookups),
      }),
      ids,
    ),
  publish: async (tx, ids, prepared) => {
    const keep = new Set(ids);
    await commitMealRecipeDecisionTotals(
      tx,
      prepared.filter((entry) => keep.has(entry.id)),
    );
  },
});

const CONVERSION_PAGE_SIZE = 100;
const conversionCursor = z.strictObject({
  afterId: z.uuid().optional(),
  processed: z.int().nonnegative().default(0),
});
export async function renewConversionPage(
  db: Database,
  raw: PageJson | null,
): Promise<DirectPageResult> {
  const cursor = conversionCursor.parse(raw ?? {});
  const startedAt = new Date();
  const ids = await dueProductConversions(
    db,
    cursor.afterId,
    CONVERSION_PAGE_SIZE,
  );
  if (!ids.length) return { done: true, cursor: null };
  const prepared = await prepareProductConversionCoverage(
    db,
    ids,
    new USDAClient(requestUsdaRelease()),
  );
  return {
    done: ids.length < CONVERSION_PAGE_SIZE,
    cursor: {
      afterId: ids[ids.length - 1]!,
      processed: cursor.processed + ids.length,
    },
    async publish(tx) {
      await prepared.publish(tx, ids, startedAt);
    },
  };
}

const conversionCoverageSink = derivedSink({
  preparationBatchSize: CONVERSION_PAGE_SIZE,
  prepare: (db, ids) =>
    prepareProductConversionCoverage(
      db,
      // SAFETY: the drain passes ids of `product.conversionCoverage` marks only.
      ids as ProductId[],
      new USDAClient(requestUsdaRelease()),
    ),
  publish: async (tx, ids, prepared) => {
    await prepared.publish(tx, ids);
  },
});

const searchComputes: Record<string, DerivedAdapter> = Object.fromEntries(
  searchableEntities.map((entity) => [`search.${entity}`, searchSink(entity)]),
);

export const derivedComputes: DerivedComputes = {
  ...productDerivedComputes,
  "product.readFacts": Object.assign(computeProductReadFacts, {
    preparationBatchSize: 100,
  }),
  "product.listFacts": productListFactsSink,
  "ingredient.readSnapshot": ingredientReadSnapshotSink,
  "vendor.readSnapshot": vendorReadSnapshotSink,
  "product.food": Object.assign(
    productFoodCompute({
      findFoodsBatch: (lookups) =>
        new USDAClient(requestUsdaRelease()).findFoodsBatch(lookups),
    }),
    { preparationBatchSize: 100 },
  ),
  ...inventoryDerivedComputes({
    findFoodsBatch: (lookups) =>
      new USDAClient(requestUsdaRelease()).findFoodsBatch(lookups),
  }),
  ...expenseDerivedComputes,
  ...locationDerivedComputes,
  ...projectDerivedComputes,
  ...shipmentDerivedComputes,
  "shipment.seller": shipmentSellerSink,
  ...qualityDerivedComputes,
  ...searchComputes,
  "recipe.totals": recipeTotalsSink,
  "purchase.readSnapshot": purchaseReadSnapshotSink,
  [MEAL_RECIPE_DECISION_TOTALS_COMPUTE]: mealRecipeDecisionTotalsSink,
  "product.conversionCoverage": conversionCoverageSink,
};
