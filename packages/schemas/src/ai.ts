import { sha256HexSchema } from "./identifier-fields";
import { runPurpose } from "./activity-fields";
import { batchProgressEvent } from "./batch";
import { suggestionChildHandle } from "./suggestion-reference";
import {
  aiCacheStatus,
  aiCallCostFields,
  aiCostSummaryFields,
  aiTokenUsageFields,
  aiUsageCacheStatus,
  aiUsageStatus,
  nullableAiTokenUsageFields,
} from "./ai-cost";
import { HIGH_CONFIDENCE_PROBABILITY, suggestionAnswer } from "./ai-evaluation";
import { vendorSpendingProfile } from "./spending-classification";
import type {
  FinanceReviewEntity,
  FinanceReviewField,
} from "./field-suggestion-policy";
import {
  chatTierSchema,
  supportedDecisionModelSchema,
} from "@cubby/schemas/values/ai/models";
import { enumRoles } from "@cubby/schemas/values/enum-palette";
import { withNativeMeta } from "@cubby/schemas/values/native-schema-meta";
import { z } from "zod";
import { dateTime } from "./codec";
import { productPackageFormSchema } from "./product-fields";

import {
  productFieldEnvelopeFields,
  productPublicReadFields,
} from "./generated/entity-field-envelope-fields.product.gen";
import { fieldEnvelope, withFieldEnvelopes } from "./field-envelope";
import { mutationSideEffectsSchema } from "./mutation-side-effects";
import { shortcodeEntities } from "./generated/entity-roster.gen";
import {
  runShortcode,
  imageShortcode,
  inventoryShortcode,
  locationShortcode,
  productCategoryShortcode,
  productShortcode,
  spendingCategoryShortcode,
} from "./identifiers";
import { productCategory } from "./product-fields";
import {
  rawProductCategorySummary,
  rawPurchasedCategorySummary,
} from "./product-category-fields";
import { aiUsageTransport, type AiUsageTransport } from "./telemetry";
import { aiFundingStatus } from "./mail-import-settings";
import { usdaFoodListRow } from "./usda";

export const optionalAiUnavailableSchema = z.object({
  status: z.literal("unavailable"),
  reason: z.enum(["quota", "rate_limited", "upstream_error"]),
  detail: z.string(),
});
export type OptionalAiUnavailable = z.infer<typeof optionalAiUnavailableSchema>;

export const confidence = z.enum(["high", "medium", "low"]);

export type Confidence = z.infer<typeof confidence>;

const MEDIUM_CONFIDENCE_PROBABILITY = 0.6;

/** Buckets a decision model's calibrated probability into the public
 * `confidence`; the server's decisions and every client label share it. */
export function decisionConfidence(probability: number): Confidence {
  if (probability >= HIGH_CONFIDENCE_PROBABILITY) return "high";
  if (probability >= MEDIUM_CONFIDENCE_PROBABILITY) return "medium";
  return "low";
}

/** Every suggestion surface states confidence one way: "92% · high". A
 * chat-tier answer carries no calibrated probability and shows its bucket. */
export function formatConfidence(
  probability: number | null,
  bucket: Confidence = "low",
): string {
  if (probability === null) return bucket;
  const percent = probability * 100;
  const nearest = Math.round(percent);
  const displayed =
    probability === nearest / 100 ? nearest : Math.floor(percent);
  return `${displayed}% · ${decisionConfidence(probability)}`;
}

// One shared result shape for the generic "AI selection" helper
// (`server/ai/selection.ts`): given a subject and a rendered shortlist, the
// model names the chosen candidate's id (or null when none fits) plus its
// confidence and reasoning. Every `runAiSelection` consumer (location
// suggestion, USDA match, ingredient merge) shares this one schema instead of
// each declaring its own near-identical shape.
export const aiSelectionResultSchema = z.object({
  selectedId: z.string().nullable(),
  confidence: confidence,
  reasoning: z.string(),
});
export type AiSelectionResult = z.infer<typeof aiSelectionResultSchema>;

export const aiLocationIdInput = z.object({
  locationId: locationShortcode,
});

const MAX_DETECTION_IMAGE_IDS = 5;

export const detectInventoryItemsInput = aiLocationIdInput.extend({
  /** Analyze only these attached images (a native photo just committed); omitted means the location's first images. */
  imageIds: z
    .array(imageShortcode)
    .min(1)
    .max(MAX_DETECTION_IMAGE_IDS)
    .optional(),
});

export const locationDescriptionSchema = z.object({
  description: z.string(),
  confidence: confidence,
});
export type LocationDescription = z.infer<typeof locationDescriptionSchema>;

export type AiCacheStatus = z.infer<typeof aiCacheStatus>;

export const aiCacheMetadataSchema = z.object({
  status: aiCacheStatus,
  feature: z.string(),
  model: z.string(),
  promptVersion: z.string(),
  inputFingerprint: z.string(),
});
export type AiCacheMetadata = z.infer<typeof aiCacheMetadataSchema>;

const detectedInventoryItemFields = {
  name: z.string(),
  manufacturer: z.string(),
  // Anthropic structured output rejects JSON Schema's `exclusiveMinimum`, which
  // Zod emits for `.positive()`. Keep this as a plain number for provider schema
  // compatibility; the approval path clamps invalid model output before writing
  // inventory.
  estimatedQuantity: z.number(),
  unit: z.string(),
  confidence: confidence,
  evidence: z.string(),
  isMisc: z.boolean(),
};

const detectedInventoryItemSchema = z
  .object(detectedInventoryItemFields)
  .meta({ id: "DetectedInventoryItem" });
export type DetectedInventoryItem = z.infer<typeof detectedInventoryItemSchema>;

const MAX_DETECTED_INVENTORY_ITEMS = 20;

const rawDetectedProductMatchSchema = z.object({
  id: productShortcode,
  name: z.string(),
  brandName: z.string().nullable(),
  category: rawProductCategorySummary.omit({ feature: true }).nullable(),
});
export const detectedProductMatchSchema = withFieldEnvelopes(
  rawDetectedProductMatchSchema.extend({
    category: productCategory.nullable(),
  }),
  { brandName: productFieldEnvelopeFields.brandName },
  productPublicReadFields,
);

const detectedItemSchema = z
  .object({
    ...detectedInventoryItemFields,
    matchedProduct: detectedProductMatchSchema.nullable(),
  })
  .meta({ id: "DetectedItem" });
const rawDetectedItemSchema = detectedItemSchema.extend({
  matchedProduct: rawDetectedProductMatchSchema.nullable(),
});
export type RawDetectedItem = z.infer<typeof rawDetectedItemSchema>;

export const detectedInventoryAiResultSchema = z.object({
  items: z.array(detectedInventoryItemSchema).max(MAX_DETECTED_INVENTORY_ITEMS),
  summary: z.string(),
});
export type DetectedInventoryAiResult = z.infer<
  typeof detectedInventoryAiResultSchema
>;

export const detectedInventorySchema = z.object({
  items: z.array(detectedItemSchema),
  summary: z.string(),
  cache: aiCacheMetadataSchema,
  semanticUnavailable: optionalAiUnavailableSchema.optional(),
});
const rawDetectedInventorySchema = detectedInventorySchema.extend({
  items: z.array(rawDetectedItemSchema),
});
export type RawDetectedInventory = z.infer<typeof rawDetectedInventorySchema>;

export const approveDetectedInventoryItemInput = z.object({
  locationId: locationShortcode,
  item: detectedInventoryItemSchema,
  productId: productShortcode.nullable().optional(),
});

export const approveDetectedInventoryItemOut = z.object({
  inventoryId: inventoryShortcode,
  productId: productShortcode,
  productName: z.string(),
  createdProduct: z.boolean(),
  sideEffects: mutationSideEffectsSchema,
});

export type ApproveDetectedInventoryItemInput = z.infer<
  typeof approveDetectedInventoryItemInput
>;
export type ApproveDetectedInventoryItemOut = z.infer<
  typeof approveDetectedInventoryItemOut
>;

export const productIdentificationSchema = z.object({
  name: z.string(),
  manufacturer: z.string(),
  model: z.string().nullable(),
  packageForm: productPackageFormSchema.nullable(),
  /** Net contents or size as printed, or null when it isn't legible. */
  size: z.string().nullable(),
  /** The category's rating fields that are printed on the item. */
  attributes: z.array(z.object({ key: z.string(), value: z.string() })),
  confidence,
  reasoning: z.string(),
});
export type ProductIdentification = z.infer<typeof productIdentificationSchema>;

export const productIdentificationInput = z.object({
  imageUrls: z.array(z.string().url()).min(1).max(5),
  /** Also read this category's rating fields. */
  categoryId: productCategoryShortcode.optional(),
});

const MAX_MEAL_FOOD_DESCRIPTION_CHARS = 2_000;
/** 10 MiB JPEG as base64, with headroom for an optional data URL prefix and line breaks. */
const MAX_MEAL_FOOD_JPEG_BASE64_CHARS = 14_000_000;

export const mealFoodEstimateInput = z
  .object({
    description: z
      .string()
      .trim()
      .max(MAX_MEAL_FOOD_DESCRIPTION_CHARS)
      .optional(),
    jpegBase64: z.string().max(MAX_MEAL_FOOD_JPEG_BASE64_CHARS).optional(),
  })
  .refine(
    (input) => Boolean(input.description) || Boolean(input.jpegBase64?.trim()),
    {
      message: "Provide a food description, a JPEG photo, or both.",
    },
  )
  .meta({
    mockValue: {
      description: "Synthetic bowl of oatmeal with sliced banana",
    },
  });
export type MealFoodEstimateInput = z.infer<typeof mealFoodEstimateInput>;

export const mealFoodEstimateOut = z.object({
  name: z.string().trim().min(1),
  kcal: z.number().finite().nonnegative(),
  protein: z.number().finite().nonnegative(),
  carbs: z.number().finite().nonnegative(),
  fat: z.number().finite().nonnegative(),
  assumptions: z.string().trim(),
});
export type MealFoodEstimateOut = z.infer<typeof mealFoodEstimateOut>;

export const usdaFoodSuggestionInput = z.object({
  ingredientName: z.string().min(1),
});

export const usdaFoodSuggestionOut = z.object({
  food: usdaFoodListRow.nullable(),
  confidence,
  reasoning: z.string(),
});

export const aiBackfillLocationDescriptionsEventSchema = z.discriminatedUnion(
  "type",
  [
    batchProgressEvent,
    z.object({
      type: z.literal("done"),
      result: z.object({
        enqueued: z.number().int().nonnegative(),
        total: z.number().int().nonnegative(),
      }),
    }),
  ],
);

export { aiUsageStatus, type AiUsageTransport };

/** Filters narrow the whole history before `limit` takes the newest rows. */
const aiUsageRecentFilters = z.object({
  transport: aiUsageTransport.optional(),
  status: aiUsageStatus.optional(),
  /** Exact matches. */
  provider: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
  feature: z.string().min(1).optional(),
  /** Attributed AI routing ladder rung key (e.g. `chat:plan`, `text_decision:<model>`). */
  rung: z.string().min(1).max(200).optional(),
  /** Case-insensitive substring of feature, model, or operation. */
  query: z.string().trim().min(1).optional(),
});
export type AiUsageRecentFilters = z.infer<typeof aiUsageRecentFilters>;

export const aiUsageRecentInput = z.object({
  limit: z.number().int().min(1).max(200).default(50),
  filters: aiUsageRecentFilters.optional(),
});
export type AiUsageRecentInput = z.infer<typeof aiUsageRecentInput>;

// Grouping dimensions shared by per-row usage entries and rolled-up summaries.
const aiUsageGroupFields = {
  feature: z.string(),
  provider: z.string(),
  model: z.string(),
  operation: z.string(),
  jobKind: z.string().nullable(),
  jobId: z.string().nullable(),
  cacheStatus: aiUsageCacheStatus.nullable(),
  applicationCacheStatus: aiUsageCacheStatus.nullable(),
  transport: aiUsageTransport,
};

const aiUsageEntrySchema = z.object({
  id: z.string(),
  ...aiUsageGroupFields,
  ...nullableAiTokenUsageFields,
  attempt: z.number().int().nonnegative(),
  status: aiUsageStatus,
  gatewayLogId: z.string().nullable(),
  ...aiCallCostFields,
  durationMs: z.number().int(),
  entityKind: z.string().nullable(),
  entityId: z.string().nullable(),
  createdAt: dateTime,
});

export const aiUsageFilterOptionsOut = z.object({
  provider: z.array(z.string()),
  model: z.array(z.string()),
  feature: z.array(z.string()),
});

/** An object, not a bare array: MCP structured results must be objects. */
export const aiUsageRecentOut = z.object({
  items: z.array(aiUsageEntrySchema),
});
export type AiUsageEntry = z.infer<typeof aiUsageEntrySchema>;

/** `run.aiUsage` — one Run's AI calls, newest first, cursor-paginated. */
export const aiRunUsageInput = z.object({
  includeTimeline: z.boolean().optional(),
  runId: runShortcode,
  cursor: z.string().min(1).optional(),
  limit: z.number().int().min(1).max(100).default(25),
});

export const aiRunUsageOut = z.object({
  /** Sum over every priced call in the run, not just this page. */
  ...aiCostSummaryFields,
  records: z.array(
    aiUsageEntrySchema.pick({
      id: true,
      createdAt: true,
      feature: true,
      operation: true,
      provider: true,
      model: true,
      attempt: true,
      inputTokens: true,
      outputTokens: true,
      cacheReadTokens: true,
      cacheWriteTokens: true,
      durationMs: true,
      status: true,
      gatewayLogId: true,
      cacheStatus: true,
      applicationCacheStatus: true,
      transport: true,
      standardCost: true,
      chargedCost: true,
      costEvidence: true,
    }),
  ),
  /** Chronological increments across the entire Run, independent of record pagination.
   * Each sample ends at its last recorded call. */
  timeline: z
    .array(
      z.object({
        atMs: z.number(),
        calls: z.number().int().positive(),
        ...nullableAiTokenUsageFields,
        chargedCost: aiCostSummaryFields.chargedCost,
        chargedUnpricedCount: aiCostSummaryFields.chargedUnpricedCount,
      }),
    )
    .max(256)
    .optional(),
  /** Token totals over every call in the run, per feature and model. */
  tokensByModel: z.array(
    z.object({
      chargedCost: aiCostSummaryFields.chargedCost,
      chargedUnpricedCount: aiCostSummaryFields.chargedUnpricedCount,
      feature: z.string(),
      provider: z.string(),
      model: z.string(),
      ...aiTokenUsageFields,
    }),
  ),
  nextCursor: z.string().nullable(),
});
export type AiRunUsage = z.infer<typeof aiRunUsageOut>;

export const aiUsageSummaryInput = z.object({
  days: z.number().int().min(1).max(90).default(7),
  /**
   * `by_feature` groups by day, feature, provider, model, operation and
   * transport; `by_job` also splits by `jobKind`/`jobId`, which multiplies
   * rows by the number of jobs and is too large for long windows.
   */
  groupBy: z.enum(["by_feature", "by_job"]).default("by_feature"),
});

const aiUsageSummaryRowSchema = z.object({
  day: z.string(),
  ...aiUsageGroupFields,
  inputTokens: z.number().int(),
  outputTokens: z.number().int(),
  cacheReadTokens: z.number().int(),
  cacheWriteTokens: z.number().int(),
  ...aiCostSummaryFields,
  failedWithoutUsageCount: z.number().int().nonnegative(),
  /**
   * `standardCost` by token class, each row's tokens times the rates stored
   * in its own pricing snapshot (never the current catalog). Rows without a
   * snapshot are not split: their `standardCost` is `unsplitCost`.
   */
  standardCostSplit: z.object({
    input: z.number(),
    cacheWrite: z.number(),
    cacheRead: z.number(),
    output: z.number(),
    unsplitCost: z.number(),
    unsplitCount: z.number().int().nonnegative(),
  }),
  /** Standard minus charged cost, split by why the charge was lower. */
  savingsByReason: z.object({
    plan: z.number(),
    subscriberCredit: z.number(),
    cache: z.number(),
    discount: z.number(),
  }),
  durationMs: z.number().int(),
});

/** An object, not a bare array: MCP structured results must be objects. */
export const aiUsageSummaryOut = z.object({
  items: z.array(aiUsageSummaryRowSchema),
});
export type AiUsageSummaryRow = z.infer<typeof aiUsageSummaryRowSchema>;

export const aiModelPricingInput = z.strictObject({});

const aiModelPricingTierSchema = z.object({
  /** Prompt token threshold above which these rates apply. */
  inputTokensAbove: z.number().int().nonnegative(),
  inputPerMillion: z.number().nonnegative(),
  outputPerMillion: z.number().nonnegative(),
  cacheReadPerMillion: z.number().nonnegative().nullable(),
  cacheWritePerMillion: z.number().nonnegative().nullable(),
});

const aiModelPricingItemSchema = z.object({
  /** Cubby registry / `AiUsage.model` identifier. */
  model: z.string(),
  /** Billing vendor (`AiUsage.provider`). */
  provider: z.string(),
  /** Registry role: chat (frontier), decision, extraction, embedding, or reranker. */
  role: z.enum(["chat", "decision", "extraction", "embedding", "reranker"]),
  /** Standard USD rate per 1M input tokens, or null when unavailable. */
  inputPerMillion: z.number().nonnegative().nullable(),
  /** Standard USD rate per 1M output tokens, or null when unavailable (0 is explicit input-only pricing). */
  outputPerMillion: z.number().nonnegative().nullable(),
  cacheReadPerMillion: z.number().nonnegative().nullable(),
  cacheWritePerMillion: z.number().nonnegative().nullable(),
  /** Context-size pricing tiers (e.g. >272k or >100k prompt tokens). */
  tiers: z.array(aiModelPricingTierSchema),
  /** Where the returned rates came from; null when unpriced. */
  pricingSource: z.enum(["pi_sdk", "models.dev", "provider_list"]).nullable(),
  /** Chat tiers mapped to this model (e.g. fast, standard, quality). */
  chatTiers: z.array(chatTierSchema),
  /** Decision/extraction models that accept images; null for non-decision/extraction roles. */
  vision: z.boolean().nullable(),
  /** Workers AI neuron consumption per 1M input tokens, when applicable. */
  neuronsPerMillionInputTokens: z.number().nonnegative().nullable(),
});

/** An object, not a bare array: MCP structured results must be objects. */
export const aiModelPricingOut = z.object({
  items: z.array(aiModelPricingItemSchema),
  /** False when the live models.dev catalog read returned null (unavailable). */
  catalogAvailable: z.boolean(),
});
export type AiModelPricingItem = z.infer<typeof aiModelPricingItemSchema>;
export type AiModelPricingOut = z.infer<typeof aiModelPricingOut>;

export const aiRunUsageBenchmarksInput = z.object({
  days: z.number().int().min(1).max(90).default(7),
});

const aiRunUsageBenchmarkRowSchema = z.object({
  purpose: runPurpose,
  runs: z.number().int().positive(),
  calls: z.number().int().positive(),
  ...aiTokenUsageFields,
});

export const aiRunUsageBenchmarksOut = z.object({
  items: z.array(aiRunUsageBenchmarkRowSchema),
});
export type AiRunUsageBenchmarkRow = z.infer<
  typeof aiRunUsageBenchmarkRowSchema
>;

export const aiLadderOverviewInput = z.object({
  days: z.number().int().min(1).max(90).default(7),
});

const aiLadderRungHealthSchema = z.object({
  ladderId: z.string(),
  rungId: z.string(),
  /** Raw `AiUsage` observations inside the window (retention-bounded). */
  observedCalls: z.number().int().nonnegative(),
  failedCalls: z.number().int().nonnegative(),
  /** Exact 95th-percentile latency across raw observations, or null when none. */
  p95DurationMs: z.number().nonnegative().nullable(),
  /** Raw failed calls keyed by household day (`YYYY-MM-DD`). */
  dailyFailedCalls: z.record(z.string(), z.number().int().nonnegative()),
});

export const aiLadderOverviewOut = z.object({
  days: z.number().int().min(1).max(90),
  /** Raw `AiUsage` retention horizon backing `health` (failure counts and p95 latency). */
  rawRetentionDays: z.number().int().positive(),
  /** Ordered ascending household days (`YYYY-MM-DD`) in the selected window. */
  buckets: z.array(z.string()),
  funding: aiFundingStatus,
  workersAi: z.object({
    day: z.string(),
    neuronsUsed: z.number().nonnegative().nullable(),
    dailyIncludedNeurons: z.number().positive(),
    usdPerNeuron: z.number().nonnegative(),
  }),
  pricing: aiModelPricingOut,
  benchmarks: z.array(aiRunUsageBenchmarkRowSchema),
  summary: z.array(aiUsageSummaryRowSchema),
  health: z.array(aiLadderRungHealthSchema),
});
export type AiLadderRungHealth = z.infer<typeof aiLadderRungHealthSchema>;
export type AiLadderOverview = z.infer<typeof aiLadderOverviewOut>;

const suggestionPurchaseEvidenceSchema = z
  .object({
    principalLineCount: z.number().int(),
    distinctPurchaseCount: z.number().int(),
    unknownCategoryLineCount: z.number().int(),
    truncated: z.boolean(),
    categories: z.array(rawPurchasedCategorySummary),
  })
  .meta({ id: "SuggestionPurchaseEvidence" });
/** A literal wire tuple that must list every member of `U`, so declarations cannot drift from it. */
const wireValues =
  <U extends string>() =>
  <const T extends readonly U[]>(
    values: T & ([U] extends [T[number]] ? unknown : never),
  ) =>
    values;
/**
 * Wire order is fixed here; field declarations own membership. FinancialTransaction
 * reads its saved review but declares no reviewed field, so it never applies here.
 */
const financeReviewEntityValues = wireValues<
  FinanceReviewEntity | "financialTransaction"
>()(["financialTransaction", "purchase", "expense", "vendor"]);
const financeReviewFieldValues = wireValues<FinanceReviewField>()([
  "spendingCategoryId",
  "defaultSpendingCategoryId",
  "spendingProfile",
]);
export const financeCategoryReviewSchema = withNativeMeta(
  z.object({
    evidence: suggestionPurchaseEvidenceSchema.optional(),
    entity: z.enum(financeReviewEntityValues),
    entityId: z.string().min(1),
    fingerprint: sha256HexSchema,
    field: z.enum(financeReviewFieldValues).optional(),
  }),
  { nativeRecord: true },
);
export const financeCategoryApplyInput = withNativeMeta(
  financeCategoryReviewSchema.omit({ evidence: true }).extend({
    spendingCategoryId: spendingCategoryShortcode.optional(),
    defaultSpendingCategoryId: spendingCategoryShortcode.optional(),
    spendingProfile: vendorSpendingProfile.optional(),
  }),
  { nativeRecord: true },
);
export const financeCategoryApplyOut = withNativeMeta(
  financeCategoryApplyInput.omit({ fingerprint: true }).extend({
    sideEffects: mutationSideEffectsSchema,
  }),
  { nativeRecord: true },
);
export type FinanceCategoryApplyInput = z.infer<
  typeof financeCategoryApplyInput
>;

export const fieldSuggestionsInput = z.object({
  entityId: z.string().min(1).optional(),
  /** Saved finance and vendor context; it schedules nothing. */
  savedRecord: z.boolean().optional(),
  /** False replays a saved record's question without household precedents. */
  precedents: z.boolean().optional(),
  /** Both modes evaluate fields independently. Suggested skips resolved fields. */
  basisMode: z.enum(["provided", "suggested"]),
  entity: z.enum(shortcodeEntities),
  targets: z.array(z.string().min(1)).min(1),
  basis: z.record(z.string(), z.string().nullable()),
  /** Accepted and ignored: installed apps still send it. */
  runKey: z.string().uuid().optional(),
  /** Pins any selectable decision model for review-only replay; omitted uses
   * the default routing. */
  decisionModel: supportedDecisionModelSchema.optional(),
  /**
   * Opaque saved-input revision from a settled read that reopened this
   * question. The server ignores it; it keeps a browser cache entry for the
   * question's older inputs from answering the reopened one.
   */
  inputRevision: z.string().optional(),
});
export type FieldSuggestionsInput = z.infer<typeof fieldSuggestionsInput>;

/** Stored Suggestion statuses. */
export const suggestionStatus = z.enum([
  "pending",
  "applied",
  "rejected",
  "superseded",
]);

/**
 * `ai.decisionCatalog`: one row per manifest suggest field plus every
 * non-field decision feature. `prompt` is rendered by the code the live call
 * runs (subject renderer + choice envelope) over a synthetic subject, so it
 * cannot drift from what the model sees; a live roster's choices come from
 * household records and are shown by Try instead.
 */
const decisionCatalogRowSchema = z.object({
  /** `entity.field` for a suggest field, the feature id otherwise. */
  key: z.string(),
  entity: z.enum(shortcodeEntities).nullable(),
  field: z.string().nullable(),
  label: z.string(),
  description: z.string().nullable(),
  feature: z.string(),
  model: z.string(),
  promptVersion: z.string(),
  mode: z.enum(["fill", "prune", "choice"]),
  choiceKind: z.enum(["enum", "reference", "text", "prune", "choice"]),
  basis: z.array(
    z.object({
      key: z.string(),
      label: z.string(),
      icon: z.string().min(1).optional(),
    }),
  ),
  options: z.array(
    z.object({
      value: z.string(),
      label: z.string(),
      description: z.string().nullable(),
      glyph: z.string().min(1).optional(),
      color: z.string().optional(),
      role: z.enum(enumRoles).optional(),
    }),
  ),
  /** Reference and text targets choose from a live household roster. */
  roster: z
    .object({
      entity: z.string().nullable(),
      maxCandidates: z.number().int().positive(),
    })
    .nullable(),
  rules: z.string(),
  /** Who decides a confident answer: Cubby, the queue, or the picker. */
  apply: z.enum(["auto", "review", "offer"]),
  /** Cubby fills it when empty but never replaces its own earlier value. */
  fillOnly: z.boolean().optional(),
  /** A stored placeholder Cubby treats as empty, such as an enum's undecided default. */
  undecided: z.string().optional(),
  /** When the model chooses `none`, fall back to the highest-ranked real choice as a low-confidence guess. */
  bestGuess: z.literal(true).optional(),
  prompt: z.object({ subject: z.string(), input: z.json() }),
});
const suggestionSourceAccuracySchema = z.object({
  reviewed: z.number().int().nonnegative(),
  kept: z.number().int().nonnegative(),
});
export type SuggestionSourceAccuracy = z.infer<
  typeof suggestionSourceAccuracySchema
>;

/** Saved answer coverage is a separate read so opening a decision never waits for totals. */
export const decisionCoverageOut = z.array(
  z.object({
    key: z.string(),
    total: z.number().int().nonnegative(),
    suggested: z.number().int().nonnegative(),
    accepted: z.number().int().nonnegative().nullable(),
    redundant: z.number().int().nonnegative().nullable(),
    stale: z.number().int().nonnegative().nullable(),
    tbd: z.number().int().nonnegative(),
    abstained: z.number().int().nonnegative(),
    accuracy: z
      .object({
        ai: suggestionSourceAccuracySchema,
        history: suggestionSourceAccuracySchema,
      })
      .nullable(),
  }),
);
export type DecisionCoverage = z.infer<typeof decisionCoverageOut>[number];

export const decisionCatalogOut = z.array(decisionCatalogRowSchema);
export type DecisionCatalogRow = z.infer<typeof decisionCatalogRowSchema>;
/**
 * A runner-up from the decision model's calibrated distribution over every choice, so a
 * picker can pin the top few candidates instead of only the winner. Empty on
 * the roster-overflow path (a chat-tier pick has no distribution).
 */
const fieldSuggestionAlternativeSchema = z
  .object({
    value: z.string(),
    label: z.string(),
    detail: z.string().nullable().default(null),
    probability: z.number().min(0).max(1),
  })
  .meta({ id: "FieldSuggestionAlternative" });
export type FieldSuggestionAlternative = z.infer<
  typeof fieldSuggestionAlternativeSchema
>;

/**
 * One entry a `remove` suggestion proposes dropping from a text-array target.
 */
const fieldSuggestionRemovalSchema = z
  .object({
    value: z.string(),
    probability: z.number().min(0).max(1),
    /** Why it is redundant, e.g. "restates manufacturer". */
    reason: z.string(),
  })
  .meta({ id: "FieldSuggestionRemoval" });
export type FieldSuggestionRemoval = z.infer<
  typeof fieldSuggestionRemovalSchema
>;

/**
 * One target's answer: `value` is the raw field value (a shortcode for a
 * reference target, the enum member for an enum target, the chosen string
 * for a text-roster target), `label` is display text, and `detail` is
 * secondary context (e.g. a location's ancestor path) when the spec has one.
 * `null` means no suggestion could be made — see `outcomes` for why.
 */
const fieldSuggestionSchema = z
  .object({
    suggestionId: suggestionChildHandle.optional(),
    financeReview: financeCategoryReviewSchema.optional(),
    value: z.string().nullable(),
    label: z.string().nullable(),
    detail: z.string().nullable(),
    confidence,
    /** Calibrated decision-model probability; null for chat-overflow or absent suggestions. */
    probability: z.number().min(0).max(1).nullable().default(null),
    reasoning: z.string(),
    alternatives: z.array(fieldSuggestionAlternativeSchema).default([]),
    /**
     * `set` writes `value` to the target; `remove` subtracts `removals[].value`
     * from a text-array target (a `mode: "prune"` suggest field). For `remove`,
     * `value` is the sorted removed entries joined by ", " so review surfaces
     * can dedupe and diff it like any other suggestion, `label` is the human
     * proposal, and `probability` is the weakest included removal.
     */
    operation: z.enum(["set", "remove"]).default("set"),
    removals: z.array(fieldSuggestionRemovalSchema).default([]),
  })
  .meta({ id: "FieldSuggestion" });
export type FieldSuggestion = z.infer<typeof fieldSuggestionSchema>;

const fieldSuggestionOutcomeReviewFields = {
  semanticUnavailable: optionalAiUnavailableSchema.optional(),
  reviewStatus: z.literal("rejected").optional(),
};

/**
 * What happened to one requested target, whether or not `suggestions[target]`
 * carries a proposal. `skipped` means the decision tier was never asked:
 * `evidence_limit` (linked records exceed the evidence budget),
 * `no_signal` (an unusable basis), `no_candidates` (an empty roster), or
 * `resolved` (inheritance already answers the field — see
 * `fieldResolutions`). `evaluated` means it answered: `pick` chose a
 * candidate (the proposal is in `suggestions`), `guess` chose `none` and the
 * field's best-guess policy kept the highest-ranked real candidate at its own
 * true probability with low confidence (never auto-applied), and `none`
 * declined every candidate (a fill target), withheld a pick under suggestion
 * policy, or kept every entry (a prune target). `failed` means the question has
 * no usable answer: `invalid_choice` (the model picked outside the offered
 * roster twice). It carries no proposal.
 */
const fieldSuggestionOutcomeSchema = z
  .discriminatedUnion("kind", [
    z.object({
      kind: z.literal("skipped"),
      ...fieldSuggestionOutcomeReviewFields,
      reason: z.enum([
        "no_signal",
        "no_candidates",
        "resolved",
        "evidence_limit",
      ]),
    }),
    z.object({
      kind: z.literal("failed"),
      ...fieldSuggestionOutcomeReviewFields,
      reason: z.literal("invalid_choice"),
    }),
    z.object({
      kind: z.literal("evaluated"),
      ...fieldSuggestionOutcomeReviewFields,
      suggestionId: suggestionChildHandle.optional(),
      answer: suggestionAnswer,
      confidence,
      /** Calibrated probability of `answer` — the winner's for a pick, the
       * top real alternative's for a guess, or `none`'s for a decline. Null on
       * the roster-overflow chat tier or a policy decline without a calibrated
       * probability. */
      probability: z.number().min(0).max(1).nullable(),
      /** Ranked runners-up; for a decline, the closest calls. */
      alternatives: z.array(fieldSuggestionAlternativeSchema).default([]),
    }),
  ])
  .meta({ id: "FieldSuggestionOutcome" });
export type FieldSuggestionOutcome = z.infer<
  typeof fieldSuggestionOutcomeSchema
>;

export const evidenceLimitMessage =
  "Suggestion skipped because the linked records exceed the evidence limit.";

/** Input for classifying one external identifier's `kind` from its shape and source. */
export const externalIdKindSuggestionInput = z.object({
  source: z.string().trim().min(1),
  identifier: z.string().trim().min(2),
  url: z.string().nullable().default(null),
  productName: z.string().nullable().default(null),
  brandName: z.string().nullable().default(null),
  /** Accepted and ignored: installed apps still send it. */
  runKey: z.string().uuid().optional(),
});
/** A `FieldSuggestion` over the six non-legacy `ExternalIdKind` values, so
 * the existing hint UI (`FieldSuggestionHint`) consumes it unchanged. `null`
 * only when the identifier carries no usable signal at all. */
export const suggestExternalIdKindOut = fieldSuggestionSchema.nullable();

export type ExternalIdKindSuggestionInput = z.infer<
  typeof externalIdKindSuggestionInput
>;

export const fieldSuggestionsOut = z.object({
  /** Swift drops dictionary entries whose suggestion is null. */
  suggestions: z.record(z.string(), fieldSuggestionSchema.nullable()),
  /** Authoritative inheritance state for this exact draft snapshot. */
  fields: z.record(z.string(), fieldEnvelope(z.json(), z.json())).optional(),
  /** Requested targets the server allowed the decision model to evaluate. */
  eligibleTargets: z.array(z.string()).optional(),
  /** One entry per requested target; why `suggestions[target]` is or isn't a
   * proposal. */
  outcomes: z.record(z.string(), fieldSuggestionOutcomeSchema).optional(),
});
export type FieldSuggestionsOut = z.infer<typeof fieldSuggestionsOut>;

/** JSON-safe provider runtime details, independent of any feature result schema. */
export type AiAnalysisRuntime = Record<
  string,
  z.infer<ReturnType<typeof z.json>>
>;

/** The last day's derived drain batches, from telemetry. */
export const derivedDrainStats = z.object({
  batches: z.number().int().nonnegative(),
  rows: z.number().int().nonnegative(),
  /** How long a batch's oldest write waited until its refresh published. */
  lagMsP50: z.number().nonnegative(),
  lagMsP95: z.number().nonnegative(),
  lagMsMax: z.number().nonnegative(),
  failures: z.number().int().nonnegative(),
});
export type DerivedDrainStats = z.infer<typeof derivedDrainStats>;

/**
 * Derived recompute now: captured writes and sweep requests still waiting,
 * whether a drain is running, the last day's drain lag, and the health those
 * imply. Values read stale while anything they read waits here.
 */
const derivedRecomputeStatus = z.object({
  health: z.enum(["ok", "warning", "error"]),
  summary: z.string(),
  draining: z.boolean(),
  pending: z.array(
    z.object({
      table: z.string(),
      rows: z.number().int().nonnegative(),
      oldestAgeMs: z.number().nonnegative(),
    }),
  ),
  sweeps: z.array(
    z.object({
      target: z.string(),
      requests: z.number().int().nonnegative(),
      oldestAgeMs: z.number().nonnegative(),
      /** The chain sweeping this target now, null when none holds its slot. */
      chain: z
        .object({
          pages: z.number().int().nonnegative(),
          processed: z.number().int().nonnegative().nullable(),
          runningMs: z.number().nonnegative(),
        })
        .nullable(),
    }),
  ),
  drains: derivedDrainStats.nullable(),
});
export type DerivedRecomputeStatus = z.infer<typeof derivedRecomputeStatus>;

export const executionMetrics = z.object({
  passes: z.array(
    z.object({
      name: z.string(),
      pages: z.number(),
      durationMsP50: z.number(),
      durationMsP95: z.number(),
      errors: z.number(),
      quietNoProgressClaims: z.number().int().nonnegative().default(0),
    }),
  ),
  wakes: z.array(
    z.object({
      source: z.enum(["queue", "continuation", "cron"]),
      count: z.number(),
      cronFallbackCount: z.number(),
    }),
  ),
  /** Database invocations with an observed acquisition approximate Neon wakes. */
  neonTimeline: z.array(
    z.object({
      hour: z.iso.datetime(),
      pacificHour: z.number(),
      wakeCount: z.number(),
      maxAcquireMs: z.number(),
      quietRoutineWakes: z.number(),
      quietNoProgressClaims: z.number().int().nonnegative().default(0),
    }),
  ),
  laneContention: z.array(
    z.object({
      lane: z.enum(["money", "catalog", "mail", "media"]),
      count: z.number(),
    }),
  ),
  asks: z.array(
    z.object({
      feature: z.string(),
      tier: z.string(),
      rung: z.string(),
      calls: z.number(),
      rateLimited: z.number(),
    }),
  ),
  /** Database-acquiring invocations during the last day's Pacific quiet hours. */
  quietWakes: z
    .array(
      z.object({
        route: z.string(),
        workload: z.string(),
        operations: z.string(),
        invocations: z.number(),
        queries: z.number(),
        acquires: z.number(),
        maxAcquireMs: z.number(),
        routine: z.boolean(),
      }),
    )
    .default([]),
  /** The last day's queue and cron database load by workload and route. */
  queueWorkloads: z
    .array(
      z.object({
        workload: z.string(),
        route: z.string(),
        invocations: z.number(),
        queries: z.number(),
        acquires: z.number(),
        totalQueryMs: z.number(),
      }),
    )
    .default([]),
  /** The last day's queue database load by background job: a breakdown of the queue rows in `queueWorkloads`. */
  jobWorkloads: z
    .array(
      z.object({
        job: z.string(),
        runs: z.number(),
        queries: z.number(),
        totalQueryMs: z.number(),
      }),
    )
    .default([]),
  /** Each statement flagged in the last day, at its heaviest reading. Counters run since Postgres last restarted. */
  expensiveQueries: z
    .array(
      z.object({
        queryId: z.string(),
        role: z.string(),
        query: z.string(),
        calls: z.number(),
        pagesPerCall: z.number(),
        totalPages: z.number(),
        share: z.number(),
        meanMs: z.number(),
        lastFlaggedAt: z.iso.datetime(),
      }),
    )
    .default([]),
  fundingPausedRuns: z.number().int().nonnegative(),
  derivedRecompute: derivedRecomputeStatus,
});
export type ExecutionMetrics = z.infer<typeof executionMetrics>;

const dbMetricsQuantilesSchema = z.object({
  invocations: z.number(),
  durationMsP50: z.number(),
  durationMsP95: z.number(),
  queryCountP50: z.number(),
  queryCountP95: z.number(),
  queryActiveWallMsP50: z.number(),
  queryActiveWallMsP95: z.number(),
  acquireActiveWallMsP50: z.number(),
  acquireActiveWallMsP95: z.number(),
  clientQueueActiveWallMsP50: z.number(),
  clientQueueActiveWallMsP95: z.number(),
  errorCount: z.number().nonnegative().optional(),
  refusalCount: z.number().nonnegative().optional(),
  acquireCountP95: z.number().nonnegative().optional(),
  queryMaxDurationMsP95: z.number().nonnegative().optional(),
});

/** Hourly, sample-weighted metrics from invocations that recorded DB telemetry. */
export const dbMetricsBucketSchema = z.object({
  bucketStart: z.iso.datetime(),
  invocations: z.number().int().nonnegative(),
  durationMsP50: z.number().nonnegative(),
  durationMsP95: z.number().nonnegative(),
  durationMsP99: z.number().nonnegative(),
  queryActiveWallMsP50: z.number().nonnegative(),
  queryActiveWallMsP95: z.number().nonnegative(),
  queryActiveWallMsP99: z.number().nonnegative(),
  errorCount: z.number().int().nonnegative(),
  rateLimitedCount: z.number().int().nonnegative(),
});

export const dbMetricsReleaseRowSchema = dbMetricsQuantilesSchema.extend({
  release: z.string(),
});

export const dbMetricsRowSchema = dbMetricsQuantilesSchema.extend({
  route: z.string(),
  workload: z.string(),
  release: z.string(),
  releaseCount: z.number().int().nonnegative().optional(),
  releases: z.array(dbMetricsReleaseRowSchema).optional(),
});
