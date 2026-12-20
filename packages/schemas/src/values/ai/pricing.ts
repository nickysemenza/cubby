import { z } from "zod";

import {
  type CostTier,
  Models,
  type ModelCost,
  type Model,
  type ProviderMap,
} from "@opencode-ai/models";

import { getErrorMessage } from "../error-utils";
import { mapRecord, recordKeys } from "../record";
import {
  AI_MODELS,
  getChatProvider,
  type AiModelId,
  type AiProvider,
} from "./models";

/**
 * AI model prices, read live from models.dev through its official client.
 * Cubby declares no rates: each declared model is priced by the catalog row
 * under its `catalogProvider` and exact id, and a model the catalog does not
 * price stays unpriced (`null`), never free. Pricing is usage telemetry, so a
 * catalog failure leaves telemetry unpriced. Paid admission quotes separately
 * refuse unknown prices or token bounds rather than authorizing an unknown cost.
 */

/** One declared model's stored vendor and its catalog price, if any. */
interface AiModelPrice {
  provider: AiProvider;
  cost: ModelCost | null;
  limit: Model["limit"] | null;
}

/** Cloudflare Workers AI shared daily free-tier allowance (resets 00:00 UTC). */
export const WORKERS_AI_DAILY_INCLUDED_NEURONS = 10_000;
/** Cloudflare Workers AI paid overage rate ($0.011 per 1,000 neurons). */
export const WORKERS_AI_USD_PER_NEURON = 0.011 / 1_000;

/**
 * Verified Workers AI list rates (USD per 1M tokens) for newly released
 * `@cf/cloudflare/*` models not yet listed in models.dev. Live catalog rows
 * always take precedence when present.
 */
const WORKERS_AI_FALLBACK_COSTS: Partial<Record<AiModelId, ModelCost>> = {
  "@cf/cloudflare/clef-flash": { input: 0.038, output: 0 },
  "@cf/cloudflare/clairic-flash": { input: 0.1, output: 0 },
  "@cf/cloudflare/clairic": { input: 0.24, output: 0 },
};

/** Each declared model's row under its own catalog provider, with verified Workers AI fallbacks. */
export function projectAiModelPricing(providers: ProviderMap) {
  return mapRecord(recordKeys(AI_MODELS), (id): AiModelPrice => {
    const catalogModel = providers[AI_MODELS[id].catalogProvider]?.models[id];
    return {
      provider: AI_MODELS[id].provider,
      cost: catalogModel?.cost ?? WORKERS_AI_FALLBACK_COSTS[id] ?? null,
      limit: catalogModel?.limit ?? null,
    };
  });
}
export type AiModelPricing = Readonly<ReturnType<typeof projectAiModelPricing>>;

function decisionTokenBounds(limit: Model["limit"]) {
  if (
    !Number.isSafeInteger(limit.context) ||
    limit.context < 1 ||
    (limit.input !== undefined &&
      (!Number.isSafeInteger(limit.input) || limit.input < 1)) ||
    !Number.isSafeInteger(limit.output) ||
    limit.output < 0
  )
    return null;
  return {
    input: Math.max(limit.context, limit.input ?? limit.context),
    output: limit.output,
  };
}

function decisionQuoteRates(
  cost: ModelCost,
  inputWindow: number,
  cacheWriteMultiplier: number,
) {
  const tiers = cost.tiers ?? [];
  if (
    tiers.some(
      (rate) =>
        rate.tier.type !== "context" ||
        !Number.isSafeInteger(rate.tier.size) ||
        rate.tier.size < 0,
    )
  )
    return null;
  const rates = [
    cost,
    ...tiers.filter((rate) => rate.tier.size <= inputWindow),
    ...(inputWindow >= 200_000 && cost.context_over_200k
      ? [cost.context_over_200k]
      : []),
  ];
  const rateValues = rates.flatMap((rate) =>
    [
      rate.input,
      rate.output,
      rate.reasoning,
      rate.cache_read,
      rate.cache_write,
      rate.input_audio,
      rate.output_audio,
    ].filter((value) => value !== undefined),
  );
  if (rateValues.some((rate) => !Number.isFinite(rate) || rate < 0))
    return null;
  return {
    input: Math.max(
      ...rates.flatMap((rate) => [
        rate.input * cacheWriteMultiplier,
        rate.cache_read ?? 0,
        rate.cache_write ?? 0,
      ]),
    ),
    output: Math.max(
      ...rates.flatMap((rate) => [rate.output, rate.reasoning ?? 0]),
    ),
  };
}

/**
 * A conservative reservation for the exact declared model and role. Each
 * physical call may bill a full input/context window; byte lengths
 * and expected cache hits are not billing bounds. Explicit zero output rates
 * are valid for input-only decision models.
 */
function quoteAiRequest(
  pricing: AiModelPricing | null,
  request: { provider: string; model: string; questionCount: number },
  role: "decision" | "chat",
) {
  if (
    !pricing ||
    !Object.hasOwn(AI_MODELS, request.model) ||
    !Number.isSafeInteger(request.questionCount) ||
    request.questionCount < 1
  )
    return null;
  // SAFETY: the own-key check names exactly one declared model.
  const model = request.model as AiModelId;
  const declaration = AI_MODELS[model];
  const price = pricing[model];
  if (
    declaration.role !== role ||
    price?.provider !== request.provider ||
    !price.cost ||
    !price.limit
  )
    return null;
  const bounds = decisionTokenBounds(price.limit);
  if (!bounds) return null;
  // A standard Claude request can write a one-hour cache at twice the input
  // rate. The catalog cache_write usually describes the five-minute class.
  const rates = decisionQuoteRates(
    price.cost,
    bounds.input,
    declaration.role === "chat" &&
      getChatProvider(declaration.gatewayProvider).protocol === "messages"
      ? 2
      : 1,
  );
  if (!rates) return null;
  const inputTokens = bounds.input * request.questionCount;
  const outputTokens =
    rates.output === 0 ? 0 : bounds.output * request.questionCount;
  const maxCostUsd =
    (inputTokens * rates.input + outputTokens * rates.output) / 1_000_000;
  if (
    !Number.isSafeInteger(inputTokens) ||
    !Number.isSafeInteger(outputTokens) ||
    !Number.isFinite(maxCostUsd) ||
    maxCostUsd < 0
  )
    return null;
  return {
    provider: price.provider,
    model,
    inputTokens,
    outputTokens,
    maxCostUsd,
  };
}

/** A decision can bill each question independently at full catalog bounds. */
export function quoteAiDecisionRequest(
  pricing: AiModelPricing | null,
  request: Parameters<typeof quoteAiRequest>[1],
) {
  return quoteAiRequest(pricing, request, "decision");
}

/** One physical chat call reserves the full priced input and output bounds. */
export function quoteAiChatRequest(
  pricing: AiModelPricing | null,
  request: Omit<Parameters<typeof quoteAiRequest>[1], "questionCount">,
) {
  return quoteAiRequest(pricing, { ...request, questionCount: 1 }, "chat");
}

export interface AiTokenUsage {
  inputTokens?: number | null;
  outputTokens?: number | null;
  /** Tokens served from the provider's prompt cache, when it reports them. */
  cacheReadTokens?: number | null;
  /** Tokens written into the provider's prompt cache, when it reports them. */
  cacheWriteTokens?: number | null;
}

function tokenCount(value: number | null | undefined): number {
  return value !== null && value !== undefined && Number.isFinite(value)
    ? value
    : 0;
}

/**
 * What one recorded call cost in USD, or `null` when the model is not
 * declared, the recorded provider disagrees with it, no token counts were
 * reported, or the catalog cannot price every reported token class. A prompt
 * past a context tier's size is priced wholly at that tier's rates.
 */
export function estimateAiUsageCost(
  pricing: AiModelPricing | null,
  provider: string,
  model: string,
  usage: AiTokenUsage,
): number | null {
  const price =
    pricing && Object.hasOwn(pricing, model)
      ? // SAFETY: a projection holds exactly the declared model ids, so an
        // own key of `pricing` is an `AiModelId`.
        pricing[model as AiModelId]
      : undefined;
  if (!price?.cost || price.provider !== provider) return null;
  if (usage.inputTokens == null && usage.outputTokens == null) return null;

  const input = tokenCount(usage.inputTokens);
  const output = tokenCount(usage.outputTokens);
  const cacheRead = tokenCount(usage.cacheReadTokens);
  const cacheWrite = tokenCount(usage.cacheWriteTokens);
  const prompt = input + cacheRead + cacheWrite;
  const tier = (price.cost.tiers ?? [])
    .filter(
      (candidate) =>
        candidate.tier.type === "context" && prompt > candidate.tier.size,
    )
    .reduce<CostTier | undefined>(
      (widest, candidate) =>
        widest && widest.tier.size >= candidate.tier.size ? widest : candidate,
      undefined,
    );
  const rates = tier ?? price.cost;
  if (cacheRead > 0 && rates.cache_read === undefined) return null;
  if (cacheWrite > 0 && rates.cache_write === undefined) return null;
  return (
    (input * rates.input +
      output * rates.output +
      cacheRead * (rates.cache_read ?? 0) +
      cacheWrite * (rates.cache_write ?? 0)) /
    1_000_000
  );
}

interface AiModelPricingOptions {
  /** Defaults to the global `fetch`. */
  fetch?: typeof globalThis.fetch;
  /** Diagnostics for a failed catalog read; the read itself resolves `null`. */
  onError: (error: Error) => void;
  timeoutMs?: number;
  /** How long a successful projection is reused. */
  ttlMs?: number;
  /** How long a failure is remembered before the next attempt. */
  failureBackoffMs?: number;
  now?: () => number;
}

export type AiModelPricingSource = "models.dev" | "workers_ai_fallback";

export interface AiModelPricingSnapshot {
  pricing: AiModelPricing | null;
  sources: Readonly<Partial<Record<AiModelId, AiModelPricingSource>>>;
}

/**
 * A cached live pricing source: one bounded catalog request at a time, a
 * successful projection reused for `ttlMs`, and a failure answered as `null`
 * (unknown) without another request for `failureBackoffMs`.
 */
export function createAiModelPricing(options: AiModelPricingOptions) {
  const client = Models.make({ fetch: options.fetch });
  const timeoutMs = options.timeoutMs ?? 5_000;
  const ttlMs = options.ttlMs ?? 60 * 60_000;
  const failureBackoffMs = options.failureBackoffMs ?? 5 * 60_000;
  const now = options.now ?? Date.now;
  let cached: (AiModelPricingSnapshot & { until: number }) | undefined;
  let inFlight: Promise<AiModelPricingSnapshot> | undefined;

  async function load(): Promise<AiModelPricingSnapshot> {
    try {
      // Decision models (Jev, Clef) are a specialized type the default
      // request omits.
      const providers = await client.providers({
        modelTypes: "all",
        signal: AbortSignal.timeout(timeoutMs),
      });
      const pricing = projectAiModelPricing(providers);
      const sources: Partial<Record<AiModelId, AiModelPricingSource>> = {};
      for (const id of recordKeys(AI_MODELS)) {
        if (providers[AI_MODELS[id].catalogProvider]?.models[id]?.cost) {
          sources[id] = "models.dev";
        } else if (WORKERS_AI_FALLBACK_COSTS[id]) {
          sources[id] = "workers_ai_fallback";
        }
      }
      const snapshot: AiModelPricingSnapshot = { pricing, sources };
      cached = { ...snapshot, until: now() + ttlMs };
      return snapshot;
    } catch (error) {
      options.onError(
        error instanceof Error
          ? error
          : new Error(getErrorMessage(error), { cause: error }),
      );
      const snapshot: AiModelPricingSnapshot = { pricing: null, sources: {} };
      cached = { ...snapshot, until: now() + failureBackoffMs };
      return snapshot;
    } finally {
      inFlight = undefined;
    }
  }

  function currentSnapshot(): Promise<AiModelPricingSnapshot> {
    if (cached && now() < cached.until) {
      return Promise.resolve({
        pricing: cached.pricing,
        sources: cached.sources,
      });
    }
    return (inFlight ??= load());
  }

  return {
    /** The current projection, or `null` while the catalog is unavailable. */
    current(): Promise<AiModelPricing | null> {
      return currentSnapshot().then((snapshot) => snapshot.pricing);
    },
    /** The current projection together with per-model rate provenance. */
    currentSnapshot,
  };
}

const aiPricingRatesSchema = z.object({
  input: z.number().nonnegative(),
  output: z.number().nonnegative(),
  cache_read: z.number().nonnegative().optional(),
  cache_write: z.number().nonnegative().optional(),
});
const tokenCountSchema = z.number().int().nonnegative();
export const aiAvoidedUsageSchema = z.object({
  inputTokens: tokenCountSchema.nullable(),
  outputTokens: tokenCountSchema.nullable(),
  cacheReadTokens: tokenCountSchema.nullable().optional(),
  cacheWriteTokens: tokenCountSchema.nullable().optional(),
});
export type AiAvoidedUsage = z.infer<typeof aiAvoidedUsageSchema>;
const costProvenance = z.object({
  source: z.enum([
    "estimate",
    "provider_reported",
    "historical_recorded",
    "reconstructed",
  ]),
  pricingSource: z.enum(["models.dev", "pi_sdk", "caller"]).optional(),
  pricingSnapshot: z
    .object({
      provider: z.string(),
      model: z.string(),
      capturedAt: z.iso.datetime(),
      rates: aiPricingRatesSchema,
    })
    .optional(),
});
export const aiCostEvidenceSchema = z.object({
  standard: costProvenance.nullable(),
  charged: costProvenance.nullable(),
  billingReason: z.enum([
    "standard",
    "plan",
    "subscriber_credit",
    "included",
    "overage",
    "cache",
    "discount",
    "local",
    "unknown",
  ]),
  adjustment: z
    .object({
      chargedAmount: z.number().nonnegative().optional(),
      rates: aiPricingRatesSchema.optional(),
      description: z.string().optional(),
    })
    .optional(),
  original: z
    .object({
      estimatedCost: z.number().nullable(),
      chargedComplete: z.boolean().optional(),
    })
    .optional(),
  reconstruction: z
    .object({
      capturedAt: z.iso.datetime(),
      outcome: z.enum(["priced", "unavailable"]),
    })
    .optional(),
  /**
   * An application-cache replay's standard comparison: the token classes the
   * cached answer originally consumed, priced when the hit was recorded. The
   * row's own token columns stay zero because nothing was sent.
   */
  avoidedUsage: aiAvoidedUsageSchema.optional(),
});
export type AiCostEvidence = z.infer<typeof aiCostEvidenceSchema>;

/**
 * OpenAI's `flex` service tier publishes half of every standard token rate,
 * including cache reads and writes; it is that tier's list price, not a
 * billing discount.
 */
export const FLEX_RATE_MULTIPLIER = 0.5;

/** A standard-tier quote restated at the flex tier's published rates. */
export function atFlexTier<
  T extends { amount: number | null; evidence: AiCostEvidence["standard"] },
>(priced: T): T {
  const snapshot = priced.evidence?.pricingSnapshot;
  if (priced.amount === null || !priced.evidence || !snapshot) return priced;
  const scale = (rate: number | undefined) =>
    rate === undefined ? undefined : rate * FLEX_RATE_MULTIPLIER;
  return {
    ...priced,
    amount: priced.amount * FLEX_RATE_MULTIPLIER,
    evidence: {
      ...priced.evidence,
      pricingSnapshot: {
        ...snapshot,
        rates: {
          input: snapshot.rates.input * FLEX_RATE_MULTIPLIER,
          output: snapshot.rates.output * FLEX_RATE_MULTIPLIER,
          ...(snapshot.rates.cache_read === undefined
            ? {}
            : { cache_read: scale(snapshot.rates.cache_read) }),
          ...(snapshot.rates.cache_write === undefined
            ? {}
            : { cache_write: scale(snapshot.rates.cache_write) }),
        },
      },
    },
  };
}

/** Capture the actual token-class rates once; persisted reads never consult the catalog. */
export function priceAiUsage(
  pricing: AiModelPricing | null,
  provider: string,
  model: string,
  usage: AiTokenUsage,
) {
  const amount = estimateAiUsageCost(pricing, provider, model, usage);
  // SAFETY: pricing is projected over declared model ids; an own key is AiModelId.
  const price =
    pricing && Object.hasOwn(pricing, model)
      ? pricing[model as AiModelId]
      : undefined;
  if (amount === null || !price?.cost) return { amount: null, evidence: null };
  const prompt =
    tokenCount(usage.inputTokens) +
    tokenCount(usage.cacheReadTokens) +
    tokenCount(usage.cacheWriteTokens);
  const rates =
    (price.cost.tiers ?? [])
      .filter(
        (candidate) =>
          candidate.tier.type === "context" && prompt > candidate.tier.size,
      )
      .reduce<CostTier | undefined>(
        (widest, candidate) =>
          widest && widest.tier.size >= candidate.tier.size
            ? widest
            : candidate,
        undefined,
      ) ?? price.cost;
  return {
    amount,
    evidence: {
      source: "estimate" as const,
      pricingSource: "models.dev" as const,
      pricingSnapshot: {
        provider,
        model,
        capturedAt: new Date().toISOString(),
        rates: {
          input: rates.input,
          output: rates.output,
          ...(rates.cache_read === undefined
            ? {}
            : { cache_read: rates.cache_read }),
          ...(rates.cache_write === undefined
            ? {}
            : { cache_write: rates.cache_write }),
        },
      },
    },
  };
}

/** Apply only explicit billing evidence; provider identity never implies a discount. */
export function accountAiUsage(
  standard: { amount: number | null; evidence: AiCostEvidence["standard"] },
  billing: Pick<AiCostEvidence, "billingReason"> &
    Partial<AiCostEvidence> & { chargedCost?: number | null },
  usage: AiTokenUsage,
) {
  const reason = billing.billingReason;
  const free =
    reason === "plan" ||
    reason === "subscriber_credit" ||
    reason === "included" ||
    reason === "cache" ||
    reason === "local";
  const rates = billing.adjustment?.rates;
  const ratesAmount =
    rates &&
    (usage.inputTokens != null || usage.outputTokens != null) &&
    (!usage.cacheReadTokens || rates.cache_read !== undefined) &&
    (!usage.cacheWriteTokens || rates.cache_write !== undefined)
      ? (tokenCount(usage.inputTokens) * rates.input +
          tokenCount(usage.outputTokens) * rates.output +
          tokenCount(usage.cacheReadTokens) * (rates.cache_read ?? 0) +
          tokenCount(usage.cacheWriteTokens) * (rates.cache_write ?? 0)) /
        1_000_000
      : null;
  const explicitAmount = billing.adjustment?.chargedAmount;
  const reportedAmount =
    billing.charged?.source === "provider_reported"
      ? billing.chargedCost
      : undefined;
  const useDiscountRates =
    explicitAmount == null && reportedAmount == null && rates !== undefined;
  const chargedCost = free
    ? 0
    : (explicitAmount ??
      reportedAmount ??
      (rates ? ratesAmount : (billing.chargedCost ?? standard.amount)));
  const adjustedEstimate =
    !free &&
    (useDiscountRates ||
      (explicitAmount != null && explicitAmount !== reportedAmount));
  const charged: AiCostEvidence["charged"] =
    chargedCost === null
      ? null
      : adjustedEstimate
        ? {
            source: "estimate",
            pricingSource: "caller",
            ...(useDiscountRates && rates && standard.evidence?.pricingSnapshot
              ? {
                  pricingSnapshot: {
                    ...standard.evidence.pricingSnapshot,
                    rates,
                  },
                }
              : {}),
          }
        : (billing.charged ?? {
            source: "estimate",
            pricingSource:
              billing.chargedCost != null
                ? "caller"
                : standard.evidence?.pricingSource,
            ...(!free && standard.evidence?.pricingSnapshot
              ? { pricingSnapshot: standard.evidence.pricingSnapshot }
              : {}),
          });
  const costEvidence: AiCostEvidence = {
    standard: standard.evidence,
    charged,
    billingReason: chargedCost === null ? "unknown" : reason,
    ...(billing.adjustment ? { adjustment: billing.adjustment } : {}),
    ...(billing.original ? { original: billing.original } : {}),
    ...(billing.reconstruction
      ? { reconstruction: billing.reconstruction }
      : {}),
    ...(billing.avoidedUsage ? { avoidedUsage: billing.avoidedUsage } : {}),
  };
  return { standardCost: standard.amount, chargedCost, costEvidence };
}
