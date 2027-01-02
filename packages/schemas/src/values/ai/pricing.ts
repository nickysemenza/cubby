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
  getAiModelConfig,
  getChatProvider,
  type AiModelId,
  type AiProvider,
} from "./models";

/**
 * AI model prices, read live from models.dev through its official client.
 * Match the exact provider and model. A missing price stays unknown unless
 * a verified provider list rate is available. Pricing is usage telemetry, so a
 * catalog failure leaves telemetry unpriced. Paid admission quotes separately
 * refuse unknown prices or token bounds rather than authorizing an unknown cost.
 */

/** One declared model's stored vendor and its catalog price, if any. */
interface AiModelPrice {
  provider: AiProvider;
  cost: ModelCost | null;
  fallback?: "provider_list";
  limit: Model["limit"] | null;
}

/** Cloudflare Workers AI shared daily free-tier allowance (resets 00:00 UTC). */
export const WORKERS_AI_DAILY_INCLUDED_NEURONS = 10_000;
/** Cloudflare Workers AI paid overage rate ($0.011 per 1,000 neurons). */
export const WORKERS_AI_USD_PER_NEURON = 0.011 / 1_000;

/** Each declared model's row under its own catalog provider, with verified provider fallbacks. */
export function projectAiModelPricing(providers: ProviderMap) {
  return mapRecord(recordKeys(AI_MODELS), (id): AiModelPrice => {
    const model = getAiModelConfig(id);
    const catalogModel = providers[model.catalogProvider]?.models[id];
    return {
      provider: model.provider,
      cost: catalogModel?.cost ?? model.listCost ?? null,
      ...(!catalogModel?.cost && model.listCost
        ? { fallback: "provider_list" as const }
        : {}),
      limit: catalogModel?.limit ?? null,
    };
  });
}
export type AiModelPricing = Readonly<ReturnType<typeof projectAiModelPricing>>;

const AI_MODEL_PRICING_SNAPSHOT_VERSION = 1 as const;
const LEGACY_CONTEXT_THRESHOLD = 200_000;
/**
 * How long a projected out-of-band snapshot stays usable across cold Worker
 * isolates (spans overnight quiet hours and transient catalog hiccups while
 * still expiring if background refresh stops for a full day).
 */
export const DEFAULT_AI_MODEL_PRICING_SNAPSHOT_MAX_AGE_MS = 24 * 60 * 60_000;

interface AiModelFingerprintEntry {
  provider: string;
  catalogProvider: string;
  listCost?: { readonly input: number; readonly output: number };
}

/**
 * Deterministic fingerprint of the declared `AI_MODELS` projection inputs.
 * Any added, removed, or reconfigured model produces a new hash so stale
 * out-of-band snapshots invalidate immediately on deploy.
 */
export function aiModelPricingSetHash(
  models: Readonly<Record<string, AiModelFingerprintEntry>> = AI_MODELS,
): string {
  const canonical = JSON.stringify([
    `v${AI_MODEL_PRICING_SNAPSHOT_VERSION}`,
    ...Object.keys(models)
      .toSorted()
      .map((id) => {
        const entry = models[id]!;
        return [
          id,
          entry.provider,
          entry.catalogProvider,
          entry.listCost ? [entry.listCost.input, entry.listCost.output] : null,
        ];
      }),
  ]);
  // 64-bit FNV-1a (synchronous, zero-dependency, identical across Node and Workers).
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let index = 0; index < canonical.length; index++) {
    hash ^= BigInt(canonical.charCodeAt(index));
    hash = (hash * prime) & mask;
  }
  return hash.toString(16).padStart(16, "0");
}

/** Fingerprint for the currently declared `AI_MODELS` set. */
export const AI_MODEL_PRICING_SET_HASH = aiModelPricingSetHash(AI_MODELS);

const modelCostBaseSchema = z.object({
  input: z.number().finite(),
  output: z.number().finite(),
  reasoning: z.number().finite().optional(),
  cache_read: z.number().finite().optional(),
  cache_write: z.number().finite().optional(),
  input_audio: z.number().finite().optional(),
  output_audio: z.number().finite().optional(),
});

const costTierSchema = modelCostBaseSchema.extend({
  tier: z.object({
    type: z.literal("context"),
    size: z.number().finite(),
  }),
});

const modelCostSchema = modelCostBaseSchema.extend({
  context_over_200k: modelCostBaseSchema.optional(),
  tiers: z.array(costTierSchema).optional(),
});

const modelLimitSchema = z.object({
  context: z.number().finite(),
  input: z.number().finite().optional(),
  output: z.number().finite(),
});

const aiModelPriceRowSchema = z.object({
  provider: z.string(),
  cost: modelCostSchema.nullable(),
  fallback: z.literal("provider_list").optional(),
  limit: modelLimitSchema.nullable(),
});

const aiModelPricingSnapshotSchema = z.object({
  version: z.literal(AI_MODEL_PRICING_SNAPSHOT_VERSION),
  modelSetHash: z.string().min(1),
  fetchedAt: z.number().finite(),
  pricing: z.record(z.string(), aiModelPriceRowSchema),
});

/** Small (<5 KB) projected catalog snapshot shared across cold isolates. */
export interface AiModelPricingSnapshot {
  version: typeof AI_MODEL_PRICING_SNAPSHOT_VERSION;
  modelSetHash: string;
  fetchedAt: number;
  pricing: AiModelPricing;
}

export function createAiModelPricingSnapshot(
  pricing: AiModelPricing,
  options?: { fetchedAt?: number; modelSetHash?: string },
): AiModelPricingSnapshot {
  return {
    version: AI_MODEL_PRICING_SNAPSHOT_VERSION,
    modelSetHash: options?.modelSetHash ?? AI_MODEL_PRICING_SET_HASH,
    fetchedAt: options?.fetchedAt ?? Date.now(),
    pricing,
  };
}

/**
 * Validates a serialized or parsed out-of-band pricing snapshot, verifying its
 * schema, declared `modelSetHash`, optional max age, and exact per-model shape
 * (preserving both `cost` and `limit`). Returns `null` on any mismatch.
 */
export function parseAiModelPricingSnapshot(
  raw: unknown,
  options?: {
    expectedModelSetHash?: string;
    maxAgeMs?: number;
    now?: number;
  },
): AiModelPricingSnapshot | null {
  let candidate = raw;
  if (typeof raw === "string") {
    try {
      candidate = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  const parsed = aiModelPricingSnapshotSchema.safeParse(candidate);
  if (!parsed.success) return null;
  const expectedHash =
    options?.expectedModelSetHash ?? AI_MODEL_PRICING_SET_HASH;
  if (parsed.data.modelSetHash !== expectedHash) return null;
  if (options?.maxAgeMs !== undefined) {
    const now = options.now ?? Date.now();
    const ageMs = now - parsed.data.fetchedAt;
    if (ageMs < 0 || ageMs > options.maxAgeMs) return null;
  }

  const declaredIds = recordKeys(AI_MODELS);
  for (const id of declaredIds) {
    if (!Object.hasOwn(parsed.data.pricing, id)) return null;
    const row = parsed.data.pricing[id];
    if (!row || row.provider !== AI_MODELS[id].provider) return null;
  }

  const pricing = mapRecord(declaredIds, (id): AiModelPrice => {
    const row = parsed.data.pricing[id]!;
    return {
      provider: AI_MODELS[id].provider,
      cost: row.cost,
      ...(row.fallback ? { fallback: row.fallback } : {}),
      limit: row.limit,
    };
  });

  return {
    version: parsed.data.version,
    modelSetHash: parsed.data.modelSetHash,
    fetchedAt: parsed.data.fetchedAt,
    pricing,
  };
}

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
  const legacyRate =
    tiers.length === 0 && inputWindow >= LEGACY_CONTEXT_THRESHOLD
      ? cost.context_over_200k
      : undefined;
  const rates = [
    cost,
    ...tiers.filter((rate) => rate.tier.size <= inputWindow),
    ...(legacyRate ? [legacyRate] : []),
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
  return calculateAiUsagePrice(pricing, provider, model, usage)?.amount ?? null;
}

function tokenCostAtRates(
  rates: z.infer<typeof aiPricingRatesSchema>,
  input: number,
  output: number,
  cacheRead: number,
  cacheWrite: number,
): number {
  return (
    (input * rates.input +
      output * rates.output +
      cacheRead * (rates.cache_read ?? 0) +
      cacheWrite * (rates.cache_write ?? 0)) /
    1_000_000
  );
}

function calculateAiUsagePrice(
  pricing: AiModelPricing | null,
  provider: string,
  model: string,
  usage: AiTokenUsage,
) {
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
  const tiers = (price.cost.tiers ?? []).filter(
    (candidate) => candidate.tier.type === "context",
  );
  const tier = tiers.reduce<CostTier | undefined>((widest, candidate) => {
    const size = candidate.tier.size;
    return prompt > size && (!widest || size > widest.tier.size)
      ? candidate
      : widest;
  }, undefined);
  // The legacy slot can repeat an explicit rate with a different threshold.
  const rates =
    tier ??
    (tiers.length === 0 && prompt > LEGACY_CONTEXT_THRESHOLD
      ? price.cost.context_over_200k
      : undefined) ??
    price.cost;
  if (cacheRead > 0 && rates.cache_read === undefined) return null;
  if (cacheWrite > 0 && rates.cache_write === undefined) return null;
  const amount = tokenCostAtRates(rates, input, output, cacheRead, cacheWrite);
  return {
    amount,
    rates,
    pricingSource: price.fallback ?? ("models.dev" as const),
  };
}

/** Out-of-band storage for projected `<5 KB` pricing snapshots shared across cold isolates. */
export interface AiModelPricingSnapshotStore {
  /** Read a projected snapshot matching `modelSetHash`, or `null` on miss/expiry. */
  read(modelSetHash: string): Promise<AiModelPricingSnapshot | null>;
  /** Persist a newly projected snapshot after a successful catalog fetch. */
  write(snapshot: AiModelPricingSnapshot): Promise<void>;
}

interface AiModelPricingOptions {
  /** Defaults to the global `fetch`. */
  fetch?: typeof globalThis.fetch;
  /** Diagnostics for a failed catalog read; the read itself resolves `null`. */
  onError: (error: Error) => void;
  /** Diagnostics for non-fatal snapshot store read/write failures. */
  onStoreError?: (error: Error) => void;
  timeoutMs?: number;
  /** How long a successful projection is reused in isolate memory. */
  ttlMs?: number;
  /** How long a failure is remembered before the next attempt. */
  failureBackoffMs?: number;
  /** Maximum age of an out-of-band snapshot before a cold refresh is required. */
  snapshotMaxAgeMs?: number;
  /** Declared model-set fingerprint; defaults to {@link AI_MODEL_PRICING_SET_HASH}. */
  modelSetHash?: string;
  /** Optional out-of-band snapshot store checked on cold start before fetching models.dev. */
  snapshotStore?: AiModelPricingSnapshotStore;
  now?: () => number;
}

/**
 * A cached live pricing source: warm isolates answer from memory, cold
 * isolates read a small projected snapshot from `snapshotStore` when available,
 * and catalog reads stay single-flight with failure backoff returning `null`
 * (unknown). Out-of-band callers can invoke `refresh()` to update the stored
 * snapshot without waiting for an isolate miss.
 */
export function createAiModelPricing(options: AiModelPricingOptions) {
  const client = Models.make({ fetch: options.fetch });
  const timeoutMs = options.timeoutMs ?? 5_000;
  const ttlMs = options.ttlMs ?? 60 * 60_000;
  const failureBackoffMs = options.failureBackoffMs ?? 5 * 60_000;
  const snapshotMaxAgeMs =
    options.snapshotMaxAgeMs ?? DEFAULT_AI_MODEL_PRICING_SNAPSHOT_MAX_AGE_MS;
  const modelSetHash = options.modelSetHash ?? AI_MODEL_PRICING_SET_HASH;
  const snapshotStore = options.snapshotStore;
  const now = options.now ?? (() => Date.now());
  let cached: { pricing: AiModelPricing | null; until: number } | undefined;
  let inFlightLoad: ReturnType<typeof load> | undefined;
  let inFlightRefresh: Promise<AiModelPricing | null> | undefined;

  const toError = (error: unknown) =>
    error instanceof Error
      ? error
      : new Error(getErrorMessage(error), { cause: error });

  async function readStoredSnapshot(): Promise<{
    snapshot: AiModelPricingSnapshot;
    ageMs: number;
  } | null> {
    if (!snapshotStore) return null;
    try {
      const stored = await snapshotStore.read(modelSetHash);
      if (!stored || stored.modelSetHash !== modelSetHash) return null;
      const ageMs = now() - stored.fetchedAt;
      if (ageMs < 0 || ageMs > snapshotMaxAgeMs) return null;
      return { snapshot: stored, ageMs };
    } catch (error) {
      options.onStoreError?.(toError(error));
      return null;
    }
  }

  async function fetchAndStore(
    fetchTimeoutMs: number,
  ): Promise<AiModelPricing> {
    // Decision models (Jev, Clef) are a specialized type the default
    // request omits.
    const providers = await client.providers({
      modelTypes: "all",
      signal: AbortSignal.timeout(fetchTimeoutMs),
    });
    const pricing = projectAiModelPricing(providers);
    const fetchedAt = now();
    if (snapshotStore) {
      const snapshot = createAiModelPricingSnapshot(pricing, {
        fetchedAt,
        modelSetHash,
      });
      try {
        await snapshotStore.write(snapshot);
      } catch (error) {
        options.onStoreError?.(toError(error));
      }
    }
    cached = { pricing, until: fetchedAt + ttlMs };
    return pricing;
  }

  function cacheStoredSnapshot(
    stored: NonNullable<Awaited<ReturnType<typeof readStoredSnapshot>>>,
  ) {
    const remainingMs = Math.min(
      ttlMs,
      Math.max(0, snapshotMaxAgeMs - stored.ageMs),
    );
    const { pricing } = stored.snapshot;
    cached = { pricing, until: now() + remainingMs };
    return pricing;
  }

  async function load() {
    try {
      const stored = await readStoredSnapshot();
      if (stored) {
        return { pricing: cacheStoredSnapshot(stored), fetched: false };
      }
      return { pricing: await fetchAndStore(timeoutMs), fetched: true };
    } catch (error) {
      options.onError(toError(error));
      cached = { pricing: null, until: now() + failureBackoffMs };
      return { pricing: null, fetched: false };
    } finally {
      inFlightLoad = undefined;
    }
  }

  async function runRefresh(refreshOptions?: {
    timeoutMs?: number;
    minAgeMs?: number;
  }): Promise<AiModelPricing | null> {
    try {
      // Let a concurrent cold load finish before reading or updating the cache.
      // A live fetch satisfies the refresh. A store hit or load failure still
      // leaves the refresh's own age and timeout options in effect.
      if (inFlightLoad) {
        const loaded = await inFlightLoad;
        if (loaded.fetched) return loaded.pricing;
      }
      const minAgeMs = refreshOptions?.minAgeMs ?? 0;
      if (minAgeMs > 0) {
        const stored = await readStoredSnapshot();
        if (stored && stored.ageMs < minAgeMs) {
          return cacheStoredSnapshot(stored);
        }
      }
      return await fetchAndStore(refreshOptions?.timeoutMs ?? timeoutMs);
    } catch (error) {
      options.onError(toError(error));
      if (!cached || cached.pricing === null || now() >= cached.until) {
        cached = { pricing: null, until: now() + failureBackoffMs };
      }
      return null;
    } finally {
      inFlightRefresh = undefined;
    }
  }

  return {
    /** The current projection, or `null` while the catalog is unavailable. */
    current(): Promise<AiModelPricing | null> {
      if (
        cached &&
        now() < cached.until &&
        (cached.pricing !== null || !inFlightRefresh)
      )
        return Promise.resolve(cached.pricing);
      if (inFlightRefresh) return inFlightRefresh;
      return (inFlightLoad ??= load()).then((loaded) => loaded.pricing);
    },
    /**
     * Out-of-band catalog refresh: fetches models.dev, updates the stored
     * projected snapshot and isolate cache, and preserves any existing stored
     * snapshot if the catalog is unreachable.
     */
    refresh(refreshOptions?: {
      timeoutMs?: number;
      minAgeMs?: number;
    }): Promise<AiModelPricing | null> {
      return (inFlightRefresh ??= runRefresh(refreshOptions));
    },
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
  pricingSource: z
    .enum(["models.dev", "pi_sdk", "provider_list", "caller"])
    .optional(),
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
  const calculated = calculateAiUsagePrice(pricing, provider, model, usage);
  if (!calculated) return { amount: null, evidence: null };
  const { amount, rates, pricingSource } = calculated;
  return {
    amount,
    evidence: {
      source: "estimate" as const,
      pricingSource,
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

const FREE_BILLING_REASONS = new Set<AiCostEvidence["billingReason"]>([
  "plan",
  "subscriber_credit",
  "included",
  "cache",
  "local",
]);

function computeDiscountRatesAmount(
  rates: NonNullable<AiCostEvidence["adjustment"]>["rates"],
  usage: AiTokenUsage,
): number | null {
  if (!rates) return null;
  if (usage.inputTokens == null && usage.outputTokens == null) return null;
  if (usage.cacheReadTokens && rates.cache_read === undefined) return null;
  if (usage.cacheWriteTokens && rates.cache_write === undefined) return null;
  return tokenCostAtRates(
    rates,
    tokenCount(usage.inputTokens),
    tokenCount(usage.outputTokens),
    tokenCount(usage.cacheReadTokens),
    tokenCount(usage.cacheWriteTokens),
  );
}

function buildChargedEvidence({
  chargedCost,
  free,
  adjustedEstimate,
  useDiscountRates,
  rates,
  standardEvidence,
  billing,
}: {
  chargedCost: number | null;
  free: boolean;
  adjustedEstimate: boolean;
  useDiscountRates: boolean;
  rates: NonNullable<AiCostEvidence["adjustment"]>["rates"];
  standardEvidence: AiCostEvidence["standard"];
  billing: Partial<AiCostEvidence> & { chargedCost?: number | null };
}): AiCostEvidence["charged"] {
  if (chargedCost === null) return null;
  if (adjustedEstimate) {
    return {
      source: "estimate",
      pricingSource: "caller",
      ...(useDiscountRates && rates && standardEvidence?.pricingSnapshot
        ? {
            pricingSnapshot: {
              ...standardEvidence.pricingSnapshot,
              rates,
            },
          }
        : {}),
    };
  }
  if (free) {
    return {
      source: "estimate",
      pricingSource: "caller",
    };
  }
  if (billing.charged) return billing.charged;
  return {
    source: "estimate",
    pricingSource:
      billing.chargedCost != null ? "caller" : standardEvidence?.pricingSource,
    ...(standardEvidence?.pricingSnapshot
      ? { pricingSnapshot: standardEvidence.pricingSnapshot }
      : {}),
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
  const free = FREE_BILLING_REASONS.has(reason);
  const rates = billing.adjustment?.rates;
  const ratesAmount = computeDiscountRatesAmount(rates, usage);
  const explicitAmount = billing.adjustment?.chargedAmount;
  const reportedAmount =
    billing.charged?.source === "provider_reported"
      ? billing.chargedCost
      : undefined;
  const useDiscountRates =
    explicitAmount == null && reportedAmount == null && rates !== undefined;
  const fallbackAmount = rates
    ? ratesAmount
    : (billing.chargedCost ?? standard.amount);
  const chargedCost = free
    ? 0
    : (explicitAmount ?? reportedAmount ?? fallbackAmount);
  const adjustedEstimate =
    !free &&
    (useDiscountRates ||
      (explicitAmount != null && explicitAmount !== reportedAmount));
  const charged = buildChargedEvidence({
    chargedCost,
    free,
    adjustedEstimate,
    useDiscountRates,
    rates,
    standardEvidence: standard.evidence,
    billing,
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
