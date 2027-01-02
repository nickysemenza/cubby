import {
  detectedInventorySchema,
  detectedProductMatchSchema,
} from "@cubby/schemas/ai";
import type { FieldSuggestionsInput } from "@cubby/schemas/ai";
import { AI_USAGE_RAW_RETENTION_DAYS } from "@cubby/schemas/ai-cost";

import { aiContract, aiStreamsContract } from "~/domains/ai/ai.contract";
import { applyFinanceCategorySuggestion } from "~/domains/financial-transaction/server/repo/finance-suggestion-context";
import { findLocationsNeedingAiDescription } from "~/domains/location/server/repo/crud";
import {
  loadRatingCategories,
  ratingCategory,
} from "~/domains/ranking/server/repo/product-ratings";
import { decisionCatalogRows } from "~/server/ai/decision-catalog";
import {
  approveDetectedInventoryItem,
  describeLocation,
  detectInventoryItems,
  enqueueLocationDescriptionBackfill,
} from "~/server/ai/enrichment/location-vision";
import { suggestUsdaFood } from "~/server/ai/enrichment/usda-match";
import { estimateMealFood } from "~/server/ai/estimate-meal-food";
import { withAiInputs } from "~/server/ai/evaluation-inputs";
import { suggestExternalIdKind } from "~/server/ai/external-id-kind";
import { readDecisionCoverage } from "~/server/ai/fields/repo/decision-coverage";
import { readDecisionRedundancy } from "~/server/ai/fields/repo/decision-redundancy";
import { suggestFields } from "~/server/ai/fields/suggest";
import {
  readAiFundingStatus,
  readWorkersAiDailyNeurons,
} from "~/server/ai/funding";
import { readFundingWaits } from "~/server/ai/funding-wait";
import { listAiModelPricing } from "~/server/ai/model-pricing";
import { aiCallOwner } from "~/server/ai/policy/call-owner";
import { PRODUCT_IDENTIFICATION_FEATURE } from "~/server/ai/policy/features";
import {
  buildHouseholdDayBuckets,
  listAiUsageFilterOptions,
  listRecentAiUsage,
  summarizeAiLadderHealth,
  summarizeAiUsage,
  summarizeRunUsageBenchmarks,
} from "~/server/ai/repo/ai-usage";
import { runStructuredFeature } from "~/server/ai/run-feature";
import type { Database } from "~/server/db";
import { publicFieldEnvelopeBatch } from "~/server/generic/derived/repo/public-read";
import { readDerivedRecomputeStatus } from "~/server/generic/derived/service/recompute-status";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { streamCoordinator } from "~/server/lib/bulk-stream";
import { readDbMetrics } from "~/server/observability/db-metrics";
import { readExecutionMetrics } from "~/server/observability/execution-metrics";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";
import type { AuthenticatedOperationContext } from "~/server/operation-runtime/operation.server";
import { implementSubscriptionDomain } from "~/server/operation-runtime/subscription-domain.server";

export function backfillLocationDescriptionsWorkflow(
  db: Database,
  signal?: AbortSignal,
) {
  return streamCoordinator({
    signal,
    select: () => findLocationsNeedingAiDescription(db),
    total: (locationIds) => locationIds.length,
    commit: async (locationIds) => ({
      enqueued: await enqueueLocationDescriptionBackfill(locationIds),
      total: locationIds.length,
    }),
    completionProgress: (_, result) => ({
      done: result.enqueued,
      total: result.total,
    }),
  });
}

/** AI reads are authoritative: suggestions must see the row just written. */
export const inferFieldSuggestions = async (
  context: Pick<AuthenticatedOperationContext, "db" | "actorContext">,
  input: FieldSuggestionsInput,
  ports?: Parameters<typeof suggestFields>[3],
) => {
  const owner = aiCallOwner(context.actorContext);
  const recordId = input.entityId
    ? await resolveOrThrow(context.db, input.entity, input.entityId)
    : null;
  const captured = await withAiInputs(false, () =>
    suggestFields(context.db, owner, input, {
      ...ports,
      ...(recordId ? { recordId } : {}),
      ...(input.decisionModel ? { decisionModel: input.decisionModel } : {}),
      ...(input.precedents === false ? { precedents: false } : {}),
    }),
  );
  const output = captured.result;

  return output;
};

export const aiHandlers = implementOperationDomain(aiContract, {
  executionMetrics: async (context) => {
    const [{ derivedDrains, ...metrics }, funding] = await Promise.all([
      readExecutionMetrics(),
      readFundingWaits(context.db),
    ]);
    return {
      ...metrics,
      fundingPausedRuns: funding.runs,
      derivedRecompute: await readDerivedRecomputeStatus(
        context.db,
        derivedDrains,
      ),
    };
  },
  dbMetrics: () => readDbMetrics(),
  describeLocation: async (context, input) => {
    return describeLocation(
      context.db,
      await resolveOrThrow(context.db, "location", input.locationId),
      aiCallOwner(context.actorContext),
    );
  },
  detectInventoryItems: async (context, input) => {
    const detected = await detectInventoryItems(
      context.db,
      await resolveOrThrow(context.db, "location", input.locationId),
      aiCallOwner(context.actorContext),
      input.imageIds,
    );
    const matches = await publicFieldEnvelopeBatch({
      db: context.db,
      reads: detected.items.flatMap((item) =>
        item.matchedProduct
          ? [
              {
                entity: "product",
                schema: detectedProductMatchSchema,
                row: item.matchedProduct,
              },
            ]
          : [],
      ),
    });
    return {
      ...detectedInventorySchema.parse({
        ...detected,
        items: detected.items.map((item) => ({
          ...item,
          matchedProduct: item.matchedProduct ? matches.shift() : null,
        })),
      }),
      analyzedAt: detected.analyzedAt,
    };
  },
  approveDetectedInventoryItem: async (context, input) =>
    approveDetectedInventoryItem(
      context.db,
      {
        ...input,
        locationId: await resolveOrThrow(
          context.db,
          "location",
          input.locationId,
        ),
      },
      context.actorContext,
    ),
  identifyProduct: async (context, input) => {
    const fields = input.categoryId
      ? (
          await ratingCategory(
            context.db,
            await loadRatingCategories(context.db),
            input.categoryId,
          )
        ).profile.fields
      : [];
    const read = await runStructuredFeature(
      PRODUCT_IDENTIFICATION_FEATURE,
      PRODUCT_IDENTIFICATION_FEATURE.request(input.imageUrls, fields),
      {
        db: context.db,
        ...aiCallOwner(context.actorContext),
        operation: "identifyProduct",
        cacheStatus: "none",
      },
    );
    const known = new Set(fields.map(({ key }) => key));
    return {
      ...read,
      attributes: read.attributes.filter(
        ({ key, value }) => known.has(key) && value.trim() !== "",
      ),
    };
  },
  estimateMealFood: async (context, input) =>
    estimateMealFood(input, {
      db: context.db,
      ...aiCallOwner(context.actorContext),
    }),
  suggestUsdaFood: async (context, input) =>
    suggestUsdaFood(context.usdaService, context.db, input.ingredientName, {
      owner: aiCallOwner(context.actorContext),
    }),
  applyFinanceCategorySuggestion: (context, input) =>
    applyFinanceCategorySuggestion(context, input),
  decisionCatalog: async () => decisionCatalogRows(),
  decisionCoverage: async (context) => {
    const [coverage, redundant] = await Promise.all([
      readDecisionCoverage(context.db),
      readDecisionRedundancy(context.db),
    ]);
    return coverage.map((row) => ({
      ...row,
      redundant: redundant[row.key] ?? null,
    }));
  },
  // Both presentations share the page run grouping and authoritative inference.
  suggestFields: (context, input) => inferFieldSuggestions(context, input),
  suggestExternalIdKind: async (context, input) =>
    suggestExternalIdKind(input, {
      db: context.db,
      ...aiCallOwner(context.actorContext),
      operation: "suggestExternalIdKind",
      cacheStatus: "none",
    }),
  usageFilterOptions: (context) => listAiUsageFilterOptions(context.db),
  usageRecent: async (context, input) => ({
    items: await listRecentAiUsage(context.db, input),
  }),
  usageSummary: async (context, input) => ({
    items: await summarizeAiUsage(context.db, input.days, input.groupBy),
  }),
  modelPricing: () => listAiModelPricing(),
  runUsageBenchmarks: async (context, input) => ({
    items: await summarizeRunUsageBenchmarks(context.db, input.days),
  }),
  ladderOverview: async (context, input) => {
    const now = new Date();
    const [funding, workersAi, pricing, benchmarks, summary, health] =
      await Promise.all([
        readAiFundingStatus(context.db, { now }),
        readWorkersAiDailyNeurons(now),
        listAiModelPricing(),
        summarizeRunUsageBenchmarks(context.db, input.days),
        summarizeAiUsage(context.db, input.days, "by_feature"),
        summarizeAiLadderHealth(context.db, input.days, now),
      ]);
    const observedDays = [
      ...summary.map((row) => row.day),
      ...health.flatMap((row) => Object.keys(row.dailyFailedCalls)),
    ];
    return {
      days: input.days,
      rawRetentionDays: AI_USAGE_RAW_RETENTION_DAYS,
      buckets: buildHouseholdDayBuckets(input.days, observedDays, now),
      funding,
      workersAi,
      pricing,
      benchmarks,
      summary,
      health,
    };
  },
});

export const aiStreamHandlers = implementSubscriptionDomain(aiStreamsContract, {
  backfillLocationDescriptions: (context, _input, signal) =>
    backfillLocationDescriptionsWorkflow(context.db, signal),
});
