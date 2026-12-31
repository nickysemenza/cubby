import type {
  AiLadderOverview,
  AiUsageEntry,
  AiUsageSummaryRow,
} from "@cubby/schemas/ai";
import {
  CHAT_PROVIDERS,
  EXTRACTION_MODEL,
  STANDARD_MODEL,
} from "@cubby/schemas/values/ai/models";
import { describe, expect, it } from "vite-plus/test";

import {
  buildLadderPivot,
  buildLivelineLatencyPoints,
  buildRungRecentFilter,
  formatCompactRate,
  formatCoveredCostCell,
  savingsBreakdownText,
} from "./ai-ladders-model";

function makeSummaryRow(
  overrides: Partial<AiUsageSummaryRow>,
): AiUsageSummaryRow {
  return {
    day: "2026-12-20",
    feature: "synthetic-feature",
    provider: "openai",
    model: STANDARD_MODEL,
    operation: "chat",
    jobKind: null,
    jobId: null,
    cacheStatus: null,
    applicationCacheStatus: null,
    transport: "gateway",
    inputTokens: 1000,
    outputTokens: 200,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    standardCost: 0.5,
    chargedCost: 0,
    standardUnpricedCount: 0,
    chargedUnpricedCount: 0,
    savings: 0.5,
    comparedCalls: 1,
    count: 1,
    billingReasons: ["subscriber_credit"],
    failedWithoutUsageCount: 0,
    standardCostSplit: {
      input: 0.3,
      cacheWrite: 0,
      cacheRead: 0,
      output: 0.2,
      unsplitCost: 0,
      unsplitCount: 0,
    },
    savingsByReason: {
      plan: 0,
      subscriberCredit: 0.5,
      cache: 0,
      discount: 0,
    },
    durationMs: 250,
    ...overrides,
  };
}

function makeOverview(
  overrides: Partial<AiLadderOverview> = {},
): AiLadderOverview {
  const usableSource = {
    spentUsd: 0.25,
    state: "available" as const,
    until: null,
    reason: null,
    availability: { usable: true, blocker: null, until: null },
  };
  return {
    days: 7,
    rawRetentionDays: 14,
    buckets: ["2026-12-19", "2026-12-20"],
    funding: {
      windowStart: "2026-12-20T00:00:00.000Z",
      windowEnd: "2026-12-20T06:00:00.000Z",
      waiting: { runs: 0, work: 0, resumeAt: null },
      credit: usableSource,
      openaiCredit: usableSource,
      googleCredit: usableSource,
      plan: {
        spentUsd: 0.4,
        state: "available",
        until: null,
        reason: null,
        availability: { usable: true, blocker: null, until: null },
      },
    },
    workersAi: {
      day: "2026-12-20",
      neuronsUsed: 2500,
      dailyIncludedNeurons: 10_000,
      usdPerNeuron: 0.000011,
    },
    pricing: { catalogAvailable: true, items: [] },
    benchmarks: [],
    summary: [],
    health: [],
    ...overrides,
  };
}

describe("buildLadderPivot", () => {
  it("partitions shared OpenAI models across plan vs credit without double-counting and reconciles historical rows", () => {
    const openaiModel = CHAT_PROVIDERS.openai.models.standard;
    const overview = makeOverview({
      summary: [
        makeSummaryRow({
          day: "2026-12-19",
          provider: "openai",
          model: openaiModel,
          transport: "chatgpt",
          billingReasons: ["plan"],
          count: 4,
          standardCost: 1.2,
          chargedCost: 0,
          savings: 1.2,
          savingsByReason: {
            plan: 1.2,
            subscriberCredit: 0,
            cache: 0,
            discount: 0,
          },
          comparedCalls: 4,
        }),
        makeSummaryRow({
          day: "2026-12-20",
          provider: "openai",
          model: openaiModel,
          transport: "gateway",
          billingReasons: ["subscriber_credit"],
          count: 3,
          standardCost: 0.9,
          chargedCost: 0,
          savings: 0.9,
          savingsByReason: {
            plan: 0,
            subscriberCredit: 0.9,
            cache: 0,
            discount: 0,
          },
          comparedCalls: 3,
        }),
        makeSummaryRow({
          day: "2026-12-20",
          provider: "cloudflare",
          model: EXTRACTION_MODEL,
          billingReasons: [],
          count: 2,
          standardCost: 0.05,
          chargedCost: 0.05,
          savings: 0,
          savingsByReason: {
            plan: 0,
            subscriberCredit: 0,
            cache: 0,
            discount: 0,
          },
          comparedCalls: 2,
        }),
        makeSummaryRow({
          day: "2026-12-19",
          provider: "legacy-vendor",
          model: "retired-model-v1",
          billingReasons: [],
          count: 5,
          standardCost: 0.4,
          chargedCost: 0.4,
          savings: 0,
          savingsByReason: {
            plan: 0,
            subscriberCredit: 0,
            cache: 0,
            discount: 0,
          },
          comparedCalls: 5,
        }),
      ],
      health: [
        {
          ladderId: "chat",
          rungId: "chat:plan",
          observedCalls: 4,
          failedCalls: 1,
          p95DurationMs: 1200,
          dailyFailedCalls: { "2026-12-19": 1 },
        },
        {
          ladderId: "chat",
          rungId: "chat:openaiCredit",
          observedCalls: 3,
          failedCalls: 0,
          p95DurationMs: 800,
          dailyFailedCalls: {},
        },
      ],
    });

    for (const mode of ["ladder", "provider", "channel"] as const) {
      const pivot = buildLadderPivot(overview, mode);
      expect(pivot.grandTotals.calls).toBe(14);
      expect(pivot.grandTotals.chargedCost).toBeCloseTo(0.45, 6);
      expect(pivot.grandTotals.standardCost).toBeCloseTo(2.55, 6);
      expect(pivot.grandTotals.savings).toBeCloseTo(2.1, 6);
      expect(pivot.totalObservedCalls).toBe(7);
      expect(pivot.totalFailedCalls).toBe(1);

      const groupCallSum = pivot.groups.reduce(
        (sum, group) => sum + group.totals.calls,
        0,
      );
      expect(groupCallSum).toBe(14);
    }

    const ladderPivot = buildLadderPivot(overview, "ladder");
    const chatGroup = ladderPivot.groups.find((g) => g.id === "chat");
    // Multi-child group with >1 observed rung never averages p95.
    expect(chatGroup?.p95DurationMs).toBeNull();
    const planRung = chatGroup?.children.find((c) => c.id === "chat:plan");
    const openaiCreditRung = chatGroup?.children.find(
      (c) => c.id === "chat:openaiCredit",
    );
    expect(planRung?.totals.calls).toBe(4);
    expect(planRung?.dailyCalls).toEqual([4, 0]);
    expect(planRung?.dailyErrors).toEqual([1, 0]);
    expect(openaiCreditRung?.totals.calls).toBe(3);
    expect(openaiCreditRung?.dailyCalls).toEqual([0, 3]);
    expect(ladderPivot.groups.at(-1)?.id).toBe("historical");
  });

  it("uses server-side rung filtering, marks pre-retention error and fully unpriced cost buckets null, and surfaces unpriced subtotals", () => {
    const overview = makeOverview({
      days: 30,
      rawRetentionDays: 2,
      buckets: ["2026-12-17", "2026-12-18", "2026-12-19", "2026-12-20"],
      summary: [
        makeSummaryRow({
          day: "2026-12-19",
          provider: "cloudflare",
          model: EXTRACTION_MODEL,
          count: 3,
          chargedCost: 0,
          chargedUnpricedCount: 3,
          standardCost: 0,
          standardUnpricedCount: 3,
          savings: 0,
          comparedCalls: 0,
        }),
        makeSummaryRow({
          day: "2026-12-20",
          provider: "cloudflare",
          model: EXTRACTION_MODEL,
          count: 2,
          chargedCost: 0.12,
          chargedUnpricedCount: 0,
          standardCost: 0.12,
          standardUnpricedCount: 0,
          savings: 0,
          comparedCalls: 2,
        }),
      ],
      health: [
        {
          ladderId: "chat",
          rungId: "chat:plan",
          observedCalls: 2,
          failedCalls: 1,
          p95DurationMs: 320,
          dailyFailedCalls: { "2026-12-20": 1 },
        },
      ],
    });
    const pivot = buildLadderPivot(overview, "ladder");
    const planLeaf = pivot.allLeaves.find((l) => l.id === "chat:plan")!;
    const extractionLeaf = pivot.allLeaves.find(
      (l) => l.id === `extraction:${EXTRACTION_MODEL}`,
    )!;
    const extractionGroup = pivot.groups.find((g) => g.id === "extraction")!;
    expect(buildRungRecentFilter(planLeaf)).toEqual({ rung: "chat:plan" });
    expect(planLeaf.dailyErrors).toEqual([null, null, 0, 1]);
    expect(pivot.dailyErrors).toEqual([null, null, 0, 1]);
    expect(extractionLeaf.dailyCost).toEqual([0, 0, null, 0.12]);
    expect(extractionGroup.dailyCost).toEqual([0, 0, null, 0.12]);
    expect(pivot.dailyCost).toEqual([0, 0, null, 0.12]);

    expect(formatCompactRate(null)).toBe("unpriced");
    expect(formatCompactRate(0)).toBe("$0");
    expect(formatCompactRate(1)).toBe("$1");
    expect(formatCompactRate(0.1)).toBe("$0.10");
    expect(formatCompactRate(0.042)).toBe("$0.042");
    expect(formatCompactRate(0.001694)).toBe("$0.0017");

    expect(
      savingsBreakdownText({
        calls: 10,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        chargedCost: 0,
        standardCost: 4.38,
        chargedUnpricedCount: 0,
        standardUnpricedCount: 0,
        failedWithoutUsageCount: 0,
        savings: 4.38,
        savingsByReason: {
          plan: 0.0002,
          subscriberCredit: 4.126,
          cache: 0.254,
          discount: 0,
        },
        comparedCalls: 10,
        durationMs: 0,
      }),
    ).toBe("plan <$0.01 · credits $4.13 · cache $0.25");

    expect(
      formatCoveredCostCell(0, 3, { calls: 3, failedWithoutUsageCount: 0 }),
    ).toMatchObject({ display: "unpriced", fullyUnpriced: true });
    expect(
      formatCoveredCostCell(1.25, 1, { calls: 3, failedWithoutUsageCount: 0 }),
    ).toMatchObject({ display: "$1.25*", fullyUnpriced: false });

    const baseEntry: AiUsageEntry = {
      id: "1",
      feature: "synthetic",
      provider: "openai",
      model: CHAT_PROVIDERS.openai.models.standard,
      operation: "chat",
      jobKind: null,
      jobId: null,
      cacheStatus: null,
      applicationCacheStatus: null,
      transport: "chatgpt",
      inputTokens: 100,
      outputTokens: 20,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      attempt: 1,
      status: "succeeded",
      gatewayLogId: null,
      standardCost: 0.1,
      chargedCost: 0,
      costEvidence: {
        standard: { source: "estimate" },
        charged: { source: "estimate" },
        billingReason: "plan",
      },
      durationMs: 320,
      entityKind: null,
      entityId: null,
      createdAt: new Date("2026-12-20T12:00:05.000Z"),
    };
    const entries: AiUsageEntry[] = [
      baseEntry,
      {
        ...baseEntry,
        id: "2",
        durationMs: 180,
        createdAt: new Date("2026-12-20T12:00:05.000Z"),
      },
    ];

    const points = buildLivelineLatencyPoints(entries);
    expect(points).toHaveLength(2);
    expect(points[1]!.time).toBeGreaterThan(points[0]!.time);
  });
});
