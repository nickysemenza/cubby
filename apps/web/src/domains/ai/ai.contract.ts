import {
  aiBackfillLocationDescriptionsEventSchema,
  aiCacheMetadataSchema,
  aiLadderOverviewInput,
  aiLadderOverviewOut,
  aiLocationIdInput,
  aiModelPricingInput,
  aiModelPricingOut,
  aiRunUsageBenchmarksInput,
  aiRunUsageBenchmarksOut,
  aiUsageFilterOptionsOut,
  aiUsageRecentInput,
  aiUsageRecentOut,
  aiUsageSummaryInput,
  aiUsageSummaryOut,
  approveDetectedInventoryItemInput,
  approveDetectedInventoryItemOut,
  detectedInventorySchema,
  detectInventoryItemsInput,
  externalIdKindSuggestionInput,
  financeCategoryApplyInput,
  financeCategoryApplyOut,
  fieldSuggestionsInput,
  fieldSuggestionsOut,
  decisionCatalogOut,
  decisionCoverageOut,
  dbMetricsBucketSchema,
  dbMetricsRowSchema,
  executionMetrics,
  locationDescriptionSchema,
  mealFoodEstimateInput,
  mealFoodEstimateOut,
  productIdentificationInput,
  productIdentificationSchema,
  suggestExternalIdKindOut,
  usdaFoodSuggestionInput,
  usdaFoodSuggestionOut,
} from "@cubby/schemas/ai";
import {
  aiFundingStatus,
  fundingRefusalSource,
} from "@cubby/schemas/mail-import-settings";
import {
  AI_FUNDING_SOURCES,
  FUNDING_SOURCE_IDS,
} from "@cubby/schemas/values/ai/funding";
import { z as zod } from "zod";

import {
  defineContract,
  mutation,
  query,
  subscription,
} from "~/contracts/define";

/**
 * The description and the detection carry their provenance to the client so
 * the surfaces can label it: which model read the photos, when, and whether
 * this was a fresh read or a replay of a stored analysis.
 *
 * Composed here rather than in `@cubby/schemas` because that package holds
 * shared field maps rather than zod combinators, and because provenance is a
 * presentation concern of these two read paths, not part of what the model is
 * asked to produce (`locationDescriptionSchema` is also the AiAnalysis row
 * schema — widening it there would change what gets persisted).
 */
const locationDescriptionWithProvenance = locationDescriptionSchema.extend({
  cache: aiCacheMetadataSchema,
  analyzedAt: zod.coerce.date(),
  /** What the location said before this run: the left side of the review. */
  previousDescription: zod.string().nullable(),
});

const detectedInventoryWithProvenance = detectedInventorySchema.extend({
  analyzedAt: zod.coerce.date(),
});

export const aiContract = defineContract(
  "ai",
  {
    describeLocation: mutation({
      native: { method: "describeLocation" },
      note: "Interactive camera/UI vision helper for the location photo flow; agents do not call it",
      input: aiLocationIdInput,
      output: locationDescriptionWithProvenance,
      invalidates: ["location"],
    }),
    detectInventoryItems: mutation({
      native: { method: "detectInventoryItems" },
      note: "Interactive camera/UI vision helper for the inventory photo flow; agents do not call it",
      input: detectInventoryItemsInput,
      output: detectedInventoryWithProvenance,
      invalidates: ["inventory"],
    }),
    approveDetectedInventoryItem: mutation({
      native: { method: "approveDetectedInventoryItem" },
      exposure: "capability",
      description:
        "Stock one item detected in a location photo, reusing productId or creating its Product.",
      input: approveDetectedInventoryItemInput,
      output: approveDetectedInventoryItemOut,
      invalidates: ["inventory"],
    }),
    identifyProduct: mutation({
      native: { method: "identifyProduct" },
      note: "Interactive camera/UI vision helper for product photo identification; agents use product_enrichment instead",
      input: productIdentificationInput,
      output: productIdentificationSchema,
      invalidates: [],
    }),
    estimateMealFood: mutation({
      native: { method: "estimateMealFood" },
      note: "Interactive photo/voice/text food estimate helper for member logging; never exposed as an agent tool and writes no meal records",
      input: mealFoodEstimateInput,
      output: mealFoodEstimateOut,
      invalidates: [],
    }),
    suggestUsdaFood: mutation({
      note: "Agents rank with product_enrichment_read.suggest_for_product",
      input: usdaFoodSuggestionInput,
      output: usdaFoodSuggestionOut,
      invalidates: [],
    }),
    // AI and externally hydrated food reads own authoritative database helpers.
    applyFinanceCategorySuggestion: mutation({
      exposure: "capability",
      description:
        "Apply one reviewed finance category suggestion with its fingerprint; refuses when the target changed since review.",
      input: financeCategoryApplyInput,
      output: financeCategoryApplyOut,
      invalidates: [
        "financialTransaction",
        "purchase",
        "expense",
        "vendor",
        "product",
      ],
    }),
    suggestFields: query({
      exposure: "capability",
      description:
        "Model Answers for field questions about a record or draft (`targets`, `basis`); a spending field also returns financeReview, whose fingerprint ai.apply_finance_category_suggestion takes. Mint one runKey uuid per session and reuse it for entity.record_suggestion_miss. Optional decisionModel pins any declared selectable decision provider from the input schema (Workers AI decision or Clairic enum extraction, OpenAI Decisions, or Gemini Decisions) for review-only replay; omitted uses the default routing.",
      modelBacked: true,
      input: fieldSuggestionsInput,
      output: fieldSuggestionsOut,
    }),

    executionMetrics: query({
      exposure: "capability",
      description:
        "Read background execution metrics: per-pass page counts, p50/p95 duration and errors, wake sources (queue, continuation, cron), and the hourly database timeline.",
      input: zod.undefined(),
      output: executionMetrics,
    }),
    dbMetrics: query({
      exposure: "capability",
      description:
        "Read database request metrics by route, workload and release: invocations, error and HTTP 429/503 response counts, plus independent p50/p95 duration, query count and query/acquire/queue wall time. rows is null when the metrics source is unavailable.",
      input: zod.undefined(),
      output: zod.object({
        rows: zod.array(dbMetricsRowSchema).nullable(),
        /** Sparse UTC hours. Null when the hourly query is unavailable. */
        buckets: zod.array(dbMetricsBucketSchema).nullable(),
        releasesAvailable: zod.boolean().optional(),
        observedAt: zod.iso.datetime().optional(),
        windowStart: zod.iso.datetime().optional(),
        windowEnd: zod.iso.datetime().optional(),
      }),
    }),
    decisionCatalog: query({
      note: "The /ai Decisions tab; agents replay decisions through suggest_fields",
      input: zod.undefined(),
      output: decisionCatalogOut,
    }),
    decisionCoverage: query({
      note: "Infra Decisions field coverage across live records",
      input: zod.undefined(),
      output: decisionCoverageOut,
    }),
    suggestExternalIdKind: query({
      input: externalIdKindSuggestionInput,
      output: suggestExternalIdKindOut,
    }),
    usageFilterOptions: query({
      exposure: "capability",
      note: "AI spend telemetry",
      description:
        "Read the available filters for AI usage telemetry. Use these values to narrow usage_recent or usage_summary.",
      input: zod.undefined(),
      output: aiUsageFilterOptionsOut,
      cache: { tags: [["ai", "usage"]] },
    }),
    usageRecent: query({
      exposure: "capability",
      note: "AI spend telemetry",
      description:
        "Read recent AI usage records for the requested filters. This is telemetry, not a source of authoritative household decisions.",
      input: aiUsageRecentInput,
      output: aiUsageRecentOut,
      // Nested `filters` has no GET query projection.
      cache: { tags: [["ai", "usage"]] },
    }),
    usageSummary: query({
      exposure: "capability",
      note: "AI spend telemetry",
      description:
        "Summarize AI usage and cost over the requested time window by day, feature, provider, model, operation and transport, with standard cost split by token class from each call's stored rates. groupBy=by_job also splits by job and is too large for long windows. Use usage_recent to inspect individual calls.",
      input: aiUsageSummaryInput,
      output: aiUsageSummaryOut,
      cache: { tags: [["ai", "usage"]] },
    }),
    modelPricing: query({
      exposure: "capability",
      note: "Infra Models tab pricing catalog",
      description:
        "Read standard USD token rates from Cubby's model registry and runtime pricing sources (pi-ai SDK catalog for chat and OpenAI Decisions, live models.dev catalog with verified provider list rates for other active models). Missing rates are null, never zero; explicit zero output rates indicate input-only models.",
      input: aiModelPricingInput,
      output: aiModelPricingOut,
      cache: { tags: [["ai", "pricing"]] },
    }),
    runUsageBenchmarks: query({
      note: "Per-run-purpose Frontier token averages for Infra Models cost extrapolation",
      input: aiRunUsageBenchmarksInput,
      output: aiRunUsageBenchmarksOut,
      cache: { tags: [["ai", "usage"]] },
    }),
    ladderOverview: query({
      exposure: "capability",
      note: "Unified Infra AI Ladders & Spend console",
      description:
        "Read live AI funding availability, Workers AI daily free-neuron usage, model pricing rates, run benchmarks, daily usage summary rows, and raw-observation failure/p95 health per routing ladder rung.",
      input: aiLadderOverviewInput,
      output: aiLadderOverviewOut,
      cache: {
        tags: [["ai", "usage"], ["ai", "pricing"], ["run"]],
        profile: "live-status",
      },
    }),
  },
  { exposure: "view" },
);

export const aiStreamsContract = defineContract("ai", {
  backfillLocationDescriptions: subscription({
    input: zod.undefined(),
    event: aiBackfillLocationDescriptionsEventSchema,
  }),
});

/** Household-wide frontier AI funding (ADR 0045), shared by every feature. */
export const aiFundingContract = defineContract(
  "aiFunding",
  {
    status: query({
      description: `Frontier AI funding in order: ${FUNDING_SOURCE_IDS.map((id) => `${id} (${AI_FUNDING_SOURCES[id].label})`).join(", ")}. Each source reports standard API cost and availability for the current six-hour window. A refusal includes the raw reason and next retry, when known. Cubby advances only on a refusal. Use ai_funding.reset_funding_refusal to clear a recorded refusal.`,
      input: zod.strictObject({}),
      output: aiFundingStatus,
      // Spend and refusals move with model calls; Run writes refresh it.
      cache: { tags: [["run"]], profile: "live-status" },
    }),
    redispatchFundingPausedImports: mutation({
      description:
        "Resume eligible funding-paused import Runs when an AI funding source is available. Returns the number resumed.",
      input: zod.strictObject({}),
      output: zod.object({ resumed: zod.number().int().nonnegative() }),
      invalidates: ["runOnly"],
    }),
    resetFundingRefusal: mutation({
      description:
        "Clear a recorded funding refusal so Cubby tries that source on its next eligible call. Omit source to clear all recorded refusals. Funding-paused work retries now. A provider that still refuses records a new refusal. Returns ai_funding_read.status.",
      input: zod.strictObject({ source: fundingRefusalSource.optional() }),
      output: aiFundingStatus,
      invalidates: ["runOnly"],
    }),
  },
  { exposure: "capability" },
);
