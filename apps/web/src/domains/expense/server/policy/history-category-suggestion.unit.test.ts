import { describe, expect, it } from "vite-plus/test";

import {
  buildHistoryAnswerOutput,
  daysBetweenIsoDates,
  HISTORY_ITEMIZED_ORDER_WEIGHT,
  HISTORY_SET_LINE_WEIGHT,
  historyPointKernelWeight,
  historySuggestionChanged,
  roundProbabilityToNearest5Percent,
  scoreHistorySuggestion,
  type HistoryEvidencePoint,
} from "./history-category-suggestion";

const CAT_A = "00000000-0000-4000-8000-000000000001";
const CAT_B = "00000000-0000-4000-8000-000000000002";
const CAT_C = "00000000-0000-4000-8000-000000000003";
const CAT_DEAD = "00000000-0000-4000-8000-000000000004";
const CAT_OLD = "00000000-0000-4000-8000-000000000005";

const ASSIGNABLE = new Set([CAT_A, CAT_B, CAT_C]);

describe("history category suggestion formula", () => {
  it("matches hand-computed probability for n = 1", () => {
    // Target: $20.00 (2000 cents) on 2026-06-01.
    // Single point: $20.00 on 2026-06-01, weight 1 -> ln(a/A) = 0, days = 0.
    // k = 1 * (exp(0) * exp(0) + 1e-6) = 1.000001
    // probability = (k / k) * (1 / (1 + 0.25)) = 0.8
    const result = scoreHistorySuggestion(
      {
        expenseId: "exp-1",
        purchaseId: "pur-target",
        amountMinor: 2000,
        date: "2026-06-01",
        vetoedCategoryIds: new Set(),
      },
      [
        {
          purchaseId: "pur-1",
          categoryId: CAT_A,
          amountMinor: 2000,
          date: "2026-06-01",
          weight: HISTORY_ITEMIZED_ORDER_WEIGHT,
        },
      ],
      ASSIGNABLE,
    );

    expect(result).toEqual({
      outcome: "guess",
      categoryId: CAT_A,
      confidence: 0.8,
      runnerUp: null,
      evidenceCount: 1,
    });
  });

  it("matches hand-computed kernel weights, 3x set-line weight, decay, and runner-up", () => {
    // Target: A = 2000 cents ($20), D = 2026-07-01
    // Point 1 (itemized, b = 1): CAT_A, a = 2000, d = 2026-07-01 (0 days)
    //   k1 = 1 * (exp(0) * exp(0) + 1e-6) = 1.000001
    // Point 2 (set line, b = 3): CAT_B, a = 4000 (a/A = 2), d = 2025-07-01 (365 days)
    //   amountTerm = exp(-((ln(2) / 0.5)^2) / 2)
    //   timeTerm   = exp(-365 / 365) = exp(-1)
    //   k2 = 3 * (amountTerm * timeTerm + 1e-6)
    const k1 = 1 * (1 * 1 + 1e-6);
    const amountTerm = Math.exp(-((Math.log(2) / 0.5) ** 2) / 2);
    const timeTerm = Math.exp(-1);
    const k2 = 3 * (amountTerm * timeTerm + 1e-6);
    const total = k1 + k2;
    const nScale = 2 / (2 + 0.25);

    expect(daysBetweenIsoDates("2025-07-01", "2026-07-01")).toBe(365);
    expect(historyPointKernelWeight(2000, 2000, 0, 1)).toBeCloseTo(k1, 12);
    expect(historyPointKernelWeight(4000, 2000, 365, 3)).toBeCloseTo(k2, 12);

    const result = scoreHistorySuggestion(
      {
        expenseId: "exp-1",
        purchaseId: "pur-target",
        amountMinor: 2000,
        date: "2026-07-01",
        vetoedCategoryIds: new Set(),
      },
      [
        {
          purchaseId: "pur-1",
          categoryId: CAT_A,
          amountMinor: 2000,
          date: "2026-07-01",
          weight: HISTORY_ITEMIZED_ORDER_WEIGHT,
        },
        {
          purchaseId: "pur-2",
          categoryId: CAT_B,
          amountMinor: 4000,
          date: "2025-07-01",
          weight: HISTORY_SET_LINE_WEIGHT,
        },
      ],
      ASSIGNABLE,
    );

    expect(result.outcome).toBe("guess");
    if (result.outcome !== "guess") return;
    expect(result.categoryId).toBe(CAT_A);
    expect(result.confidence).toBeCloseTo((k1 / total) * nScale, 12);
    expect(result.runnerUp?.categoryId).toBe(CAT_B);
    expect(result.runnerUp?.confidence).toBeCloseTo((k2 / total) * nScale, 12);
    expect(result.evidenceCount).toBe(2);
  });

  it("weighs set lines 3x against itemized orders at equal amount and date", () => {
    // 1 itemized point for CAT_A (b = 1) vs 1 set line for CAT_B (b = 3)
    // T = 4 * 1.000001; CAT_B share = 3/4; n/(n+0.25) = 2/2.25 = 8/9
    // prob(CAT_B) = 0.75 * 8/9 = 2/3; prob(CAT_A) = 0.25 * 8/9 = 2/9
    const result = scoreHistorySuggestion(
      {
        expenseId: "exp-1",
        purchaseId: "pur-target",
        amountMinor: 5000,
        date: "2026-06-01",
        vetoedCategoryIds: new Set(),
      },
      [
        {
          purchaseId: "pur-1",
          categoryId: CAT_A,
          amountMinor: 5000,
          date: "2026-06-01",
          weight: HISTORY_ITEMIZED_ORDER_WEIGHT,
        },
        {
          purchaseId: "pur-2",
          categoryId: CAT_B,
          amountMinor: 5000,
          date: "2026-06-01",
          weight: HISTORY_SET_LINE_WEIGHT,
        },
      ],
      ASSIGNABLE,
    );

    expect(result.outcome).toBe("guess");
    if (result.outcome !== "guess") return;
    expect(result.categoryId).toBe(CAT_B);
    expect(result.confidence).toBeCloseTo(2 / 3, 12);
    expect(result.runnerUp?.categoryId).toBe(CAT_A);
    expect(result.runnerUp?.confidence).toBeCloseTo(2 / 9, 12);
  });

  it("excludes own purchase and zero-amount points, and clamps target amount to min 1 cent", () => {
    const result = scoreHistorySuggestion(
      {
        expenseId: "exp-1",
        purchaseId: "pur-target",
        amountMinor: 0,
        date: "2026-06-01",
        vetoedCategoryIds: new Set(),
      },
      [
        {
          purchaseId: "pur-target",
          categoryId: CAT_A,
          amountMinor: 1000,
          date: "2026-06-01",
          weight: 3,
        },
        {
          purchaseId: "pur-zero",
          categoryId: CAT_A,
          amountMinor: 0,
          date: "2026-06-01",
          weight: 3,
        },
        {
          purchaseId: "pur-refund",
          categoryId: CAT_B,
          amountMinor: -1,
          date: "2026-06-01",
          weight: 1,
        },
      ],
      ASSIGNABLE,
    );

    expect(result).toEqual({
      outcome: "guess",
      categoryId: CAT_B,
      confidence: 0.8,
      runnerUp: null,
      evidenceCount: 1,
    });
  });

  it("follows merges first, keeps vetoed and unassignable categories in T, and drops them from candidates", () => {
    // CAT_OLD merges into CAT_A; CAT_A is vetoed; CAT_DEAD is not assignable; CAT_B survives.
    // All 3 points have equal amount/date and b = 1 -> each k = 1.000001, T = 3k, n = 3.
    // CAT_B gets (1/3) * (3 / 3.25) = 1 / 3.25 = 4/13.
    const merges = new Map([[CAT_OLD, CAT_A]]);
    const points: HistoryEvidencePoint[] = [
      {
        purchaseId: "pur-1",
        categoryId: CAT_OLD,
        amountMinor: 1000,
        date: "2026-06-01",
        weight: 1,
      },
      {
        purchaseId: "pur-2",
        categoryId: CAT_DEAD,
        amountMinor: 1000,
        date: "2026-06-01",
        weight: 1,
      },
      {
        purchaseId: "pur-3",
        categoryId: CAT_B,
        amountMinor: 1000,
        date: "2026-06-01",
        weight: 1,
      },
    ];

    const result = scoreHistorySuggestion(
      {
        expenseId: "exp-1",
        purchaseId: "pur-target",
        amountMinor: 1000,
        date: "2026-06-01",
        vetoedCategoryIds: new Set([CAT_OLD]),
      },
      points,
      ASSIGNABLE,
      merges,
    );

    expect(result.outcome).toBe("guess");
    if (result.outcome !== "guess") return;
    expect(result.categoryId).toBe(CAT_B);
    expect(result.confidence).toBeCloseTo(4 / 13, 12);
    expect(result.runnerUp).toBeNull();
    expect(result.evidenceCount).toBe(3);

    // When every category is vetoed or dead, outcome is none.
    const exhausted = scoreHistorySuggestion(
      {
        expenseId: "exp-1",
        purchaseId: "pur-target",
        amountMinor: 1000,
        date: "2026-06-01",
        vetoedCategoryIds: new Set([CAT_A, CAT_B]),
      },
      points,
      ASSIGNABLE,
      merges,
    );
    expect(exhausted).toEqual({ outcome: "none", evidenceCount: 3 });
  });

  it("breaks equal-score ties by lowest category id", () => {
    const result = scoreHistorySuggestion(
      {
        expenseId: "exp-1",
        purchaseId: "pur-target",
        amountMinor: 1000,
        date: "2026-06-01",
        vetoedCategoryIds: new Set(),
      },
      [
        {
          purchaseId: "pur-1",
          categoryId: CAT_B,
          amountMinor: 1000,
          date: "2026-06-01",
          weight: 1,
        },
        {
          purchaseId: "pur-2",
          categoryId: CAT_A,
          amountMinor: 1000,
          date: "2026-06-01",
          weight: 1,
        },
      ],
      ASSIGNABLE,
    );

    expect(result.outcome).toBe("guess");
    if (result.outcome !== "guess") return;
    expect(result.categoryId).toBe(CAT_A);
    expect(result.runnerUp?.categoryId).toBe(CAT_B);
  });

  it("detects only material changes (category, nearest-5% bucket, retirement, or crossing 10%)", () => {
    expect(roundProbabilityToNearest5Percent(0.51)).toBe(10);
    expect(roundProbabilityToNearest5Percent(0.52)).toBe(10);
    expect(roundProbabilityToNearest5Percent(0.53)).toBe(11);

    const noneScore = { outcome: "none" as const, evidenceCount: 0 };
    const guess50 = {
      outcome: "guess" as const,
      categoryId: CAT_A,
      confidence: 0.51,
      runnerUp: null,
      evidenceCount: 2,
    };
    const prev50 = buildHistoryAnswerOutput(guess50);

    // No previous guess + none => nothing to save.
    expect(historySuggestionChanged(null, noneScore)).toBe(false);
    expect(
      historySuggestionChanged(buildHistoryAnswerOutput(noneScore), noneScore),
    ).toBe(false);
    // New guess => save.
    expect(historySuggestionChanged(null, guess50)).toBe(true);
    // Same category and same 5% bucket (0.51 vs 0.52 both round to 50%) => no write.
    expect(
      historySuggestionChanged(prev50, { ...guess50, confidence: 0.52 }),
    ).toBe(false);
    // Different 5% bucket (50% -> 55%) => save.
    expect(
      historySuggestionChanged(prev50, { ...guess50, confidence: 0.53 }),
    ).toBe(true);
    // Different category => save.
    expect(
      historySuggestionChanged(prev50, { ...guess50, categoryId: CAT_B }),
    ).toBe(true);
    // Retired guess => save "none".
    expect(historySuggestionChanged(prev50, noneScore)).toBe(true);
    // Crossing the 10% baseline (0.11 vs 0.09 both round to 10%) => save.
    const prevAbove = buildHistoryAnswerOutput({
      ...guess50,
      confidence: 0.11,
    });
    expect(
      historySuggestionChanged(prevAbove, { ...guess50, confidence: 0.09 }),
    ).toBe(true);
  });
});
