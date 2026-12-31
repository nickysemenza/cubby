import type {
  AiLadderOverview,
  AiLadderRungHealth,
  AiModelPricingItem,
  AiRunUsageBenchmarkRow,
  AiUsageEntry,
  AiUsageRecentFilters,
  AiUsageSummaryRow,
} from "@cubby/schemas/ai";
import type {
  AiFundingStatus,
  FundingAvailability,
} from "@cubby/schemas/mail-import-settings";
import type { RunPurpose } from "@cubby/schemas/run-fields";
import type { FundingSourceId } from "@cubby/schemas/values/ai/funding";
import {
  AI_LADDERS,
  attributeUsageToLadderRung,
  type AiBillingChannel,
  type AiLadderId,
  type AiLadderRung,
} from "@cubby/schemas/values/ai/ladders";
import { mapRecord, recordKeys } from "@cubby/schemas/values/record";
import { groupBy } from "es-toolkit";

import {
  formatAiCost,
  formatAiCostSubtotal,
  formatCurrency,
} from "~/lib/number-format";

export type PivotGroupMode = "ladder" | "provider" | "channel";
export type SparkMeasure = "calls" | "cost" | "errors";

export const BILLING_CHANNEL_LABELS: Record<
  AiBillingChannel | "historical",
  string
> = {
  credit: "Subscriber credit",
  plan: "ChatGPT plan",
  workers_ai_postpaid: "Workers AI postpaid",
  byok_postpaid: "BYOK postpaid",
  historical: "Historical / Retired",
};

const PROVIDER_LABELS: Record<string, string> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  "google-ai-studio": "Google AI Studio",
  cloudflare: "Cloudflare Workers AI",
  typesafe: "TypeSafe",
};

export function providerDisplayName(provider: string): string {
  return PROVIDER_LABELS[provider] ?? provider;
}

export interface TokenProfile {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export interface DecisionBaseline {
  calls: number;
  operation?: string;
  avgInputTokens: number;
  avgOutputTokens: number;
  avgCacheReadTokens: number;
  avgCacheWriteTokens: number;
  avgPromptPerCall: number;
}

export type UsageTotals = Pick<
  AiUsageSummaryRow,
  | "inputTokens"
  | "outputTokens"
  | "cacheReadTokens"
  | "cacheWriteTokens"
  | "chargedCost"
  | "standardCost"
  | "chargedUnpricedCount"
  | "standardUnpricedCount"
  | "failedWithoutUsageCount"
  | "savings"
  | "savingsByReason"
  | "comparedCalls"
  | "durationMs"
> & { calls: number };

const SAVINGS_REASONS = [
  "plan",
  "subscriberCredit",
  "cache",
  "discount",
] as const;

function sumUsageRows(rows: readonly AiUsageSummaryRow[]): UsageTotals {
  return rows.reduce<UsageTotals>(
    (totals, row) => ({
      calls: totals.calls + row.count,
      inputTokens: totals.inputTokens + row.inputTokens,
      outputTokens: totals.outputTokens + row.outputTokens,
      cacheReadTokens: totals.cacheReadTokens + row.cacheReadTokens,
      cacheWriteTokens: totals.cacheWriteTokens + row.cacheWriteTokens,
      chargedCost: totals.chargedCost + row.chargedCost,
      standardCost: totals.standardCost + row.standardCost,
      chargedUnpricedCount:
        totals.chargedUnpricedCount + row.chargedUnpricedCount,
      standardUnpricedCount:
        totals.standardUnpricedCount + row.standardUnpricedCount,
      failedWithoutUsageCount:
        totals.failedWithoutUsageCount + row.failedWithoutUsageCount,
      savings: totals.savings + row.savings,
      savingsByReason: mapRecord(
        SAVINGS_REASONS,
        (reason) =>
          totals.savingsByReason[reason] + row.savingsByReason[reason],
      ),
      comparedCalls: totals.comparedCalls + row.comparedCalls,
      durationMs: totals.durationMs + row.durationMs,
    }),
    {
      calls: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      chargedCost: 0,
      standardCost: 0,
      chargedUnpricedCount: 0,
      standardUnpricedCount: 0,
      failedWithoutUsageCount: 0,
      savings: 0,
      savingsByReason: { plan: 0, subscriberCredit: 0, cache: 0, discount: 0 },
      comparedCalls: 0,
      durationMs: 0,
    },
  );
}

const modelKey = (row: { provider: string; model: string }) =>
  JSON.stringify([row.provider, row.model]);

/**
 * Extrapolates standard USD cost for a measured token profile against a target
 * model's published rates. Selects context pricing tiers by per-call prompt
 * size, and bills cache-write tokens at the input rate whenever a model lacks
 * a separate positive cache-write rate (e.g. Gemini implicit caching).
 */
export function extrapolateModelCost(
  rate: AiModelPricingItem,
  profile: TokenProfile,
  avgPromptPerCall: number,
): number | null {
  if (rate.inputPerMillion == null || rate.outputPerMillion == null) {
    return null;
  }
  const tier = rate.tiers
    .filter((candidate) => avgPromptPerCall > candidate.inputTokensAbove)
    .reduce<AiModelPricingItem["tiers"][number] | undefined>(
      (widest, candidate) =>
        widest && widest.inputTokensAbove >= candidate.inputTokensAbove
          ? widest
          : candidate,
      undefined,
    );
  const inputRate = tier?.inputPerMillion ?? rate.inputPerMillion;
  const outputRate = tier?.outputPerMillion ?? rate.outputPerMillion;
  const cacheReadRate =
    (tier ? tier.cacheReadPerMillion : rate.cacheReadPerMillion) ?? inputRate;
  const rawCacheWriteRate = tier
    ? tier.cacheWritePerMillion
    : rate.cacheWritePerMillion;
  const cacheWriteRate =
    rawCacheWriteRate != null && rawCacheWriteRate > 0
      ? rawCacheWriteRate
      : inputRate;
  return (
    (profile.inputTokens * inputRate +
      profile.outputTokens * outputRate +
      profile.cacheReadTokens * cacheReadRate +
      profile.cacheWriteTokens * cacheWriteRate) /
    1_000_000
  );
}

/**
 * Average token shape of a decision call in the window. Narrows to `operation`
 * when that operation has measured decision-model calls; otherwise uses all
 * decision-model calls in the window.
 */
export function decisionBaseline(
  rates: readonly AiModelPricingItem[],
  usage: readonly AiUsageSummaryRow[],
  operation?: string,
): DecisionBaseline | null {
  const decisionModels = new Set(
    rates.filter((rate) => rate.role === "decision").map(modelKey),
  );
  const allRows = usage.filter((row) => decisionModels.has(modelKey(row)));
  const opRows = operation
    ? allRows.filter((row) => row.operation === operation)
    : [];
  const opTotals = sumUsageRows(opRows);
  const opCalls = opTotals.calls - opTotals.failedWithoutUsageCount;
  const useOp = Boolean(operation && opCalls > 0);
  const totals = useOp ? opTotals : sumUsageRows(allRows);
  const calls = useOp ? opCalls : totals.calls - totals.failedWithoutUsageCount;
  if (calls <= 0) return null;
  return {
    calls,
    ...(useOp && operation ? { operation } : {}),
    avgInputTokens: totals.inputTokens / calls,
    avgOutputTokens: totals.outputTokens / calls,
    avgCacheReadTokens: totals.cacheReadTokens / calls,
    avgCacheWriteTokens: totals.cacheWriteTokens / calls,
    avgPromptPerCall:
      (totals.inputTokens + totals.cacheReadTokens + totals.cacheWriteTokens) /
      calls,
  };
}

export function modelCosts(
  rates: readonly AiModelPricingItem[],
  usage: readonly AiUsageSummaryRow[],
  operation?: string,
  runBenchmarks: readonly AiRunUsageBenchmarkRow[] = [],
  decisions = decisionBaseline(rates, usage, operation),
) {
  const groups = groupBy(
    usage.filter((row) => !operation || row.operation === operation),
    modelKey,
  );
  return rates.map((rate) => {
    const rows = groups[modelKey(rate)] ?? [];
    const totals = sumUsageRows(rows);
    const calls = totals.calls - totals.failedWithoutUsageCount;
    const standardKnown = rows.every(
      (row) => row.standardComplete !== false && !row.standardUnpricedCount,
    );
    const chargedKnown = rows.every(
      (row) => row.chargedComplete !== false && !row.chargedUnpricedCount,
    );
    const estPer1kDecisions =
      decisions && (rate.role === "decision" || rate.role === "chat")
        ? extrapolateModelCost(
            rate,
            {
              inputTokens: decisions.avgInputTokens * 1000,
              outputTokens: decisions.avgOutputTokens * 1000,
              cacheReadTokens: decisions.avgCacheReadTokens * 1000,
              cacheWriteTokens: decisions.avgCacheWriteTokens * 1000,
            },
            decisions.avgPromptPerCall,
          )
        : null;
    const estByRunPurpose: Partial<Record<RunPurpose, number | null>> = {};
    if (rate.role === "chat") {
      for (const bench of runBenchmarks) {
        const avgPromptPerCall =
          (bench.inputTokens + bench.cacheReadTokens + bench.cacheWriteTokens) /
          bench.calls;
        estByRunPurpose[bench.purpose] = extrapolateModelCost(
          rate,
          {
            inputTokens: bench.inputTokens / bench.runs,
            outputTokens: bench.outputTokens / bench.runs,
            cacheReadTokens: bench.cacheReadTokens / bench.runs,
            cacheWriteTokens: bench.cacheWriteTokens / bench.runs,
          },
          avgPromptPerCall,
        );
      }
    }
    return {
      ...rate,
      calls,
      standard:
        calls && standardKnown ? (totals.standardCost * 1000) / calls : null,
      charged:
        calls && chargedKnown ? (totals.chargedCost * 1000) / calls : null,
      estPer1kDecisions,
      estByRunPurpose,
      total: calls
        ? formatAiCostSubtotal(
            totals.chargedCost,
            totals.chargedUnpricedCount,
            calls,
            chargedKnown,
          )
        : null,
    };
  });
}

type LiveRungStatus =
  | {
      readonly kind: "funded";
      readonly sourceId: FundingSourceId;
      readonly usable: boolean;
      readonly blocker: FundingAvailability["blocker"];
      readonly until: string | null;
      readonly reason: string | null;
      readonly windowSpentUsd: number;
    }
  | {
      readonly kind: "postpaid";
      readonly billingChannel: "workers_ai_postpaid" | "byok_postpaid";
    }
  | { readonly kind: "historical" };

export interface LadderPivotLeafRow {
  readonly id: string;
  readonly ladderId: AiLadderId | "historical";
  readonly ladderLabel: string;
  readonly position: number | null;
  readonly label: string;
  readonly provider: string;
  readonly primaryModel: string;
  readonly models: readonly string[];
  readonly billingChannel: AiBillingChannel | "historical";
  readonly fundingSourceId?: FundingSourceId;
  readonly includedCap: boolean;
  readonly isHistorical: boolean;
  readonly liveStatus: LiveRungStatus;
  readonly totals: UsageTotals;
  readonly observedCalls: number;
  readonly failedCalls: number;
  readonly errorRate: number | null;
  readonly p95DurationMs: number | null;
  readonly dailyCalls: readonly number[];
  /** Null on days where every price-eligible call is unpriced so cost sparks never invent `$0.00`. */
  readonly dailyCost: readonly (number | null)[];
  /** Null for buckets outside the raw `AiUsage` retention window so charts never invent zero errors. */
  readonly dailyErrors: readonly (number | null)[];
  readonly primaryPricing: AiModelPricingItem | null;
  readonly modelPricings: readonly AiModelPricingItem[];
}

export interface LadderPivotGroup {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
  readonly isHistorical: boolean;
  readonly children: readonly LadderPivotLeafRow[];
  readonly totals: UsageTotals;
  readonly observedCalls: number;
  readonly failedCalls: number;
  readonly errorRate: number | null;
  /** Only set when exactly one child has raw observations; never averaged across rungs. */
  readonly p95DurationMs: number | null;
  readonly dailyCalls: readonly number[];
  /** Null on days where every price-eligible call is unpriced so cost sparks never invent `$0.00`. */
  readonly dailyCost: readonly (number | null)[];
  /** Null for buckets outside the raw `AiUsage` retention window so charts never invent zero errors. */
  readonly dailyErrors: readonly (number | null)[];
}

export interface LadderPivotModel {
  readonly groups: readonly LadderPivotGroup[];
  readonly allLeaves: readonly LadderPivotLeafRow[];
  readonly grandTotals: UsageTotals;
  readonly totalObservedCalls: number;
  readonly totalFailedCalls: number;
  readonly overallErrorRate: number | null;
  readonly dailyCalls: readonly number[];
  /** Null on days where every price-eligible call is unpriced so cost sparks never invent `$0.00`. */
  readonly dailyCost: readonly (number | null)[];
  /** Null for buckets outside the raw `AiUsage` retention window so charts never invent zero errors. */
  readonly dailyErrors: readonly (number | null)[];
}

function resolveLiveStatus(
  rung: AiLadderRung,
  funding: AiFundingStatus,
): LiveRungStatus {
  if (rung.fundingSourceId) {
    const entry = funding[rung.fundingSourceId];
    return {
      kind: "funded",
      sourceId: rung.fundingSourceId,
      usable: entry.availability.usable,
      blocker: entry.availability.blocker,
      until: entry.availability.until,
      reason: entry.availability.usable ? null : entry.reason,
      windowSpentUsd: entry.spentUsd,
    };
  }
  return {
    kind: "postpaid",
    billingChannel:
      rung.billingChannel === "byok_postpaid"
        ? "byok_postpaid"
        : "workers_ai_postpaid",
  };
}

function sumSeries(
  seriesList: readonly (readonly number[])[],
  length: number,
): number[] {
  const out = Array.from({ length }, () => 0);
  for (const series of seriesList) {
    for (let i = 0; i < length; i++) {
      out[i] = (out[i] ?? 0) + (series[i] ?? 0);
    }
  }
  return out;
}

function computeDailyCostSeries(
  rows: readonly AiUsageSummaryRow[],
  bucketIndex: ReadonlyMap<string, number>,
  bucketCount: number,
): (number | null)[] {
  const cost = Array.from({ length: bucketCount }, () => 0);
  const eligible = Array.from({ length: bucketCount }, () => 0);
  const unpriced = Array.from({ length: bucketCount }, () => 0);
  for (const row of rows) {
    const idx = bucketIndex.get(row.day);
    if (idx === undefined) continue;
    cost[idx] = (cost[idx] ?? 0) + row.chargedCost;
    eligible[idx] =
      (eligible[idx] ?? 0) + (row.count - row.failedWithoutUsageCount);
    unpriced[idx] = (unpriced[idx] ?? 0) + row.chargedUnpricedCount;
  }
  return cost.map((dayCost, idx) => {
    const dayEligible = eligible[idx] ?? 0;
    const dayUnpriced = unpriced[idx] ?? 0;
    if (dayCost === 0 && dayEligible > 0 && dayUnpriced >= dayEligible) {
      return null;
    }
    return dayCost;
  });
}

function sumNullableSeries(
  seriesList: readonly (readonly (number | null)[])[],
  length: number,
): (number | null)[] {
  const out: (number | null)[] = Array.from({ length }, () => null);
  for (const series of seriesList) {
    for (let i = 0; i < length; i++) {
      const value = series[i];
      if (value === null || value === undefined) continue;
      out[i] = (out[i] ?? 0) + value;
    }
  }
  return out;
}

function sumUsageTotals(items: readonly UsageTotals[]): UsageTotals {
  return items.reduce<UsageTotals>(
    (acc, cur) => ({
      calls: acc.calls + cur.calls,
      inputTokens: acc.inputTokens + cur.inputTokens,
      outputTokens: acc.outputTokens + cur.outputTokens,
      cacheReadTokens: acc.cacheReadTokens + cur.cacheReadTokens,
      cacheWriteTokens: acc.cacheWriteTokens + cur.cacheWriteTokens,
      chargedCost: acc.chargedCost + cur.chargedCost,
      standardCost: acc.standardCost + cur.standardCost,
      chargedUnpricedCount: acc.chargedUnpricedCount + cur.chargedUnpricedCount,
      standardUnpricedCount:
        acc.standardUnpricedCount + cur.standardUnpricedCount,
      failedWithoutUsageCount:
        acc.failedWithoutUsageCount + cur.failedWithoutUsageCount,
      savings: acc.savings + cur.savings,
      savingsByReason: mapRecord(
        SAVINGS_REASONS,
        (reason) => acc.savingsByReason[reason] + cur.savingsByReason[reason],
      ),
      comparedCalls: acc.comparedCalls + cur.comparedCalls,
      durationMs: acc.durationMs + cur.durationMs,
    }),
    {
      calls: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      chargedCost: 0,
      standardCost: 0,
      chargedUnpricedCount: 0,
      standardUnpricedCount: 0,
      failedWithoutUsageCount: 0,
      savings: 0,
      savingsByReason: { plan: 0, subscriberCredit: 0, cache: 0, discount: 0 },
      comparedCalls: 0,
      durationMs: 0,
    },
  );
}

function buildGroup(
  id: string,
  label: string,
  children: readonly LadderPivotLeafRow[],
  groupRows: readonly AiUsageSummaryRow[],
  bucketIndex: ReadonlyMap<string, number>,
  bucketCount: number,
  options?: { description?: string; isHistorical?: boolean },
): LadderPivotGroup {
  const totals = sumUsageTotals(children.map((child) => child.totals));
  const observedCalls = children.reduce(
    (sum, child) => sum + child.observedCalls,
    0,
  );
  const failedCalls = children.reduce(
    (sum, child) => sum + child.failedCalls,
    0,
  );
  const childrenWithP95 = children.filter(
    (child) => child.p95DurationMs !== null,
  );
  return {
    id,
    label,
    description: options?.description,
    isHistorical: options?.isHistorical ?? false,
    children,
    totals,
    observedCalls,
    failedCalls,
    errorRate: observedCalls > 0 ? failedCalls / observedCalls : null,
    p95DurationMs:
      childrenWithP95.length === 1
        ? (childrenWithP95[0]?.p95DurationMs ?? null)
        : null,
    dailyCalls: sumSeries(
      children.map((child) => child.dailyCalls),
      bucketCount,
    ),
    dailyCost: computeDailyCostSeries(groupRows, bucketIndex, bucketCount),
    dailyErrors: sumNullableSeries(
      children.map((child) => child.dailyErrors),
      bucketCount,
    ),
  };
}

/**
 * Partition `overview.summary` and `overview.health` into a zero-double-count
 * pivot table grouped by `mode` (`ladder`, `provider`, or `channel`).
 * Every recorded call lands in exactly one leaf rung (or `historical`), so
 * group subtotals always sum to the exact Grand Total.
 */
export function buildLadderPivot(
  overview: AiLadderOverview,
  mode: PivotGroupMode,
): LadderPivotModel {
  const buckets = overview.buckets;
  const bucketIndex = new Map(buckets.map((day, idx) => [day, idx]));
  const bucketCount = buckets.length;

  const summaryByRung = new Map<string, AiUsageSummaryRow[]>();
  const historicalMeta = new Map<string, { provider: string; model: string }>();

  for (const row of overview.summary) {
    const attribution = attributeUsageToLadderRung(row);
    const list = summaryByRung.get(attribution.rungId);
    if (list) list.push(row);
    else summaryByRung.set(attribution.rungId, [row]);
    if (attribution.ladderId === "historical") {
      historicalMeta.set(attribution.rungId, {
        provider: row.provider,
        model: row.model,
      });
    }
  }

  const healthByRung = new Map<string, AiLadderRungHealth>();
  for (const row of overview.health) {
    healthByRung.set(row.rungId, row);
    if (row.ladderId === "historical" && !historicalMeta.has(row.rungId)) {
      const rest = row.rungId.slice("historical:".length);
      const sep = rest.indexOf(":");
      const provider = sep >= 0 ? rest.slice(0, sep) : "unknown";
      const model = sep >= 0 ? rest.slice(sep + 1) : rest;
      historicalMeta.set(row.rungId, { provider, model });
    }
  }

  const pricingByModel = new Map<string, AiModelPricingItem>();
  for (const item of overview.pricing.items) {
    pricingByModel.set(item.model, item);
  }

  const rawRetentionStartIdx = Math.max(
    0,
    bucketCount - overview.rawRetentionDays,
  );

  const makeLeafFromRows = (
    base: Omit<
      LadderPivotLeafRow,
      | "totals"
      | "observedCalls"
      | "failedCalls"
      | "errorRate"
      | "p95DurationMs"
      | "dailyCalls"
      | "dailyCost"
      | "dailyErrors"
    >,
  ): LadderPivotLeafRow => {
    const rows = summaryByRung.get(base.id) ?? [];
    const totals = sumUsageRows(rows);
    const health = healthByRung.get(base.id);
    const observedCalls = health?.observedCalls ?? 0;
    const failedCalls = health?.failedCalls ?? 0;
    const dailyCalls = Array.from({ length: bucketCount }, () => 0);
    const dailyErrors: (number | null)[] = Array.from(
      { length: bucketCount },
      (_, i) => (i < rawRetentionStartIdx ? null : 0),
    );
    for (const row of rows) {
      const idx = bucketIndex.get(row.day);
      if (idx === undefined) continue;
      dailyCalls[idx] = (dailyCalls[idx] ?? 0) + row.count;
    }
    const dailyCost = computeDailyCostSeries(rows, bucketIndex, bucketCount);
    if (health) {
      for (const [day, count] of Object.entries(health.dailyFailedCalls)) {
        const idx = bucketIndex.get(day);
        if (idx === undefined) continue;
        dailyErrors[idx] = (dailyErrors[idx] ?? 0) + count;
      }
    }
    return {
      ...base,
      totals,
      observedCalls,
      failedCalls,
      errorRate: observedCalls > 0 ? failedCalls / observedCalls : null,
      p95DurationMs: health?.p95DurationMs ?? null,
      dailyCalls,
      dailyCost,
      dailyErrors,
    };
  };

  const activeLeaves: LadderPivotLeafRow[] = [];
  for (const ladder of AI_LADDERS) {
    for (const rung of ladder.rungs) {
      const modelPricings = rung.models
        .map((model) => pricingByModel.get(model))
        .filter((item): item is AiModelPricingItem => item !== undefined);
      const primaryPricing = pricingByModel.get(rung.primaryModel) ?? null;
      activeLeaves.push(
        makeLeafFromRows({
          id: rung.id,
          ladderId: ladder.id,
          ladderLabel: ladder.label,
          position: rung.position,
          label: rung.label,
          provider: rung.provider,
          primaryModel: rung.primaryModel,
          models: rung.models,
          billingChannel: rung.billingChannel,
          fundingSourceId: rung.fundingSourceId,
          includedCap: rung.includedCap === true,
          isHistorical: false,
          liveStatus: resolveLiveStatus(rung, overview.funding),
          primaryPricing,
          modelPricings,
        }),
      );
    }
  }

  const historicalLeaves: LadderPivotLeafRow[] = [...historicalMeta.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([rungId, meta]) => {
      const pricing = pricingByModel.get(meta.model) ?? null;
      return makeLeafFromRows({
        id: rungId,
        ladderId: "historical",
        ladderLabel: "Historical / Retired",
        position: null,
        label: meta.model,
        provider: meta.provider,
        primaryModel: meta.model,
        models: [meta.model],
        billingChannel: "historical",
        includedCap: false,
        isHistorical: true,
        liveStatus: { kind: "historical" },
        primaryPricing: pricing,
        modelPricings: pricing ? [pricing] : [],
      });
    });

  const allLeaves = [...activeLeaves, ...historicalLeaves];
  const groups: LadderPivotGroup[] = [];

  const rowsForChildren = (children: readonly LadderPivotLeafRow[]) =>
    children.flatMap((child) => summaryByRung.get(child.id) ?? []);

  if (mode === "ladder") {
    for (const ladder of AI_LADDERS) {
      const children = activeLeaves.filter(
        (leaf) => leaf.ladderId === ladder.id,
      );
      groups.push(
        buildGroup(
          ladder.id,
          ladder.label,
          children,
          rowsForChildren(children),
          bucketIndex,
          bucketCount,
          {
            description: ladder.description,
          },
        ),
      );
    }
    if (historicalLeaves.length > 0) {
      groups.push(
        buildGroup(
          "historical",
          "Historical / Retired",
          historicalLeaves,
          rowsForChildren(historicalLeaves),
          bucketIndex,
          bucketCount,
          {
            description: "Retired or unmapped models with usage in this window",
            isHistorical: true,
          },
        ),
      );
    }
  } else if (mode === "provider") {
    const providerOrder = [
      ...new Set(activeLeaves.map((leaf) => leaf.provider)),
    ];
    for (const provider of providerOrder) {
      const children = activeLeaves.filter(
        (leaf) => leaf.provider === provider,
      );
      groups.push(
        buildGroup(
          `provider:${provider}`,
          providerDisplayName(provider),
          children,
          rowsForChildren(children),
          bucketIndex,
          bucketCount,
        ),
      );
    }
    if (historicalLeaves.length > 0) {
      groups.push(
        buildGroup(
          "historical",
          "Historical / Retired",
          historicalLeaves,
          rowsForChildren(historicalLeaves),
          bucketIndex,
          bucketCount,
          {
            description: "Retired or unmapped models with usage in this window",
            isHistorical: true,
          },
        ),
      );
    }
  } else {
    const channelOrder: readonly AiBillingChannel[] = [
      "credit",
      "plan",
      "workers_ai_postpaid",
      "byok_postpaid",
    ];
    for (const channel of channelOrder) {
      const children = activeLeaves.filter(
        (leaf) => leaf.billingChannel === channel,
      );
      if (children.length === 0) continue;
      groups.push(
        buildGroup(
          `channel:${channel}`,
          BILLING_CHANNEL_LABELS[channel],
          children,
          rowsForChildren(children),
          bucketIndex,
          bucketCount,
        ),
      );
    }
    if (historicalLeaves.length > 0) {
      groups.push(
        buildGroup(
          "historical",
          "Historical / Retired",
          historicalLeaves,
          rowsForChildren(historicalLeaves),
          bucketIndex,
          bucketCount,
          {
            description: "Retired or unmapped models with usage in this window",
            isHistorical: true,
          },
        ),
      );
    }
  }

  const grandTotals = sumUsageTotals(groups.map((group) => group.totals));
  const totalObservedCalls = groups.reduce(
    (sum, group) => sum + group.observedCalls,
    0,
  );
  const totalFailedCalls = groups.reduce(
    (sum, group) => sum + group.failedCalls,
    0,
  );

  return {
    groups,
    allLeaves,
    grandTotals,
    totalObservedCalls,
    totalFailedCalls,
    overallErrorRate:
      totalObservedCalls > 0 ? totalFailedCalls / totalObservedCalls : null,
    dailyCalls: sumSeries(
      groups.map((group) => group.dailyCalls),
      bucketCount,
    ),
    dailyCost: computeDailyCostSeries(
      overview.summary,
      bucketIndex,
      bucketCount,
    ),
    dailyErrors: sumNullableSeries(
      groups.map((group) => group.dailyErrors),
      bucketCount,
    ),
  };
}

/** Format a subtotal while honoring unpriced coverage so unpriced usage never renders as `$0.00`. */
export function formatCoveredCostCell(
  cost: number,
  unpricedCount: number,
  totals: Pick<UsageTotals, "calls" | "failedWithoutUsageCount">,
): { display: string; title: string; fullyUnpriced: boolean } {
  const pricedEligible = totals.calls - totals.failedWithoutUsageCount;
  const title = formatAiCostSubtotal(cost, unpricedCount, pricedEligible);
  if (
    cost === 0 &&
    unpricedCount > 0 &&
    pricedEligible > 0 &&
    unpricedCount >= pricedEligible
  ) {
    return { display: "unpriced", title, fullyUnpriced: true };
  }
  const rounded = formatCurrency(cost, 2, { fixedCents: true });
  return {
    display: unpricedCount > 0 ? `${rounded}*` : rounded,
    title,
    fullyUnpriced: false,
  };
}

/** Server-side filter for `ai.usageRecent` narrowed to one selected ladder rung before SQL LIMIT. */
export function buildRungRecentFilter(
  leaf: LadderPivotLeafRow,
): AiUsageRecentFilters {
  return { rung: leaf.id };
}

/**
 * Convert recent calls into strictly ascending Unix-second points for `<LivelineCard>`.
 * Duplicate timestamps in the same second keep their chronological order by
 * nudging ties +1s so Liveline never receives out-of-order points.
 */
export function buildLivelineLatencyPoints(
  entries: readonly AiUsageEntry[],
): { time: number; value: number }[] {
  const ordered = [...entries].sort(
    (a, b) => a.createdAt.getTime() - b.createdAt.getTime(),
  );
  const points: { time: number; value: number }[] = [];
  let lastTime = -Infinity;
  for (const entry of ordered) {
    const rawSec = Math.floor(entry.createdAt.getTime() / 1000);
    const time = rawSec <= lastTime ? lastTime + 1 : rawSec;
    lastTime = time;
    points.push({ time, value: Math.max(0, entry.durationMs) });
  }
  return points;
}

/** Compact USD/1M rate label for dense tables (`$1`, `$0.10`, `$0.042`, `$0.0017`, `$0`, `unpriced`). */
export function formatCompactRate(value: number | null): string {
  if (value === null) return "unpriced";
  if (value === 0) return "$0";
  if (value >= 1) {
    return Number.isInteger(value)
      ? formatCurrency(value, 0)
      : formatCurrency(value, 2, { fixedCents: true });
  }
  if (value >= 0.01) {
    return formatCurrency(value, 3).replace(/(\.\d{2})0$/, "$1");
  }
  return formatCurrency(value, 4);
}

export function savingsBreakdownText(
  totals: UsageTotals,
  exact = false,
): string {
  const labels: Record<keyof UsageTotals["savingsByReason"], string> = {
    plan: "plan",
    subscriberCredit: "credits",
    cache: "cache",
    discount: "discount",
  };
  const parts = recordKeys(labels)
    .filter((reason) => totals.savingsByReason[reason] !== 0)
    .map(
      (reason) =>
        `${labels[reason]} ${
          exact
            ? formatAiCost(totals.savingsByReason[reason])
            : formatCurrency(totals.savingsByReason[reason], 2, {
                fixedCents: true,
              })
        }`,
    );
  return parts.join(" · ");
}
