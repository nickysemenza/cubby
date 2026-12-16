import { describe, expect, it } from "vite-plus/test";

import {
  UNCATEGORIZED_BUCKET,
  UNCLASSIFIED_BUCKET,
} from "~/domains/expense/server/repo/spending-category-root";

import {
  DIRECT_PARENT_BUCKET,
  OTHER_BUCKET,
  positiveShareRatio,
  reconcileTopNCategories,
} from "./money-reconcile";

describe("money top-N & remainder reconciliation", () => {
  it("reconciles exact integer cents across buckets, preserves unresolved & direct-parent outside Other, and keeps Other count null", () => {
    const result = reconcileTopNCategories({
      topN: 2,
      bucketTotalsCents: [10000, -500, 4200],
      categories: [
        {
          key: "SPC-FOOD",
          label: "Food",
          emoji: "🥗",
          drillFilter: { spendingCategory: "SPC-FOOD" },
          valuesCents: [5000, 1000, 2000],
          count: 10,
          unpricedCount: 0,
        },
        {
          key: "SPC-HOME",
          label: "Home",
          emoji: "🏠",
          drillFilter: { spendingCategory: "SPC-HOME" },
          valuesCents: [2000, -2500, 1000],
          count: 4,
          unpricedCount: 1,
        },
        {
          key: "SPC-TRVL",
          label: "Travel",
          emoji: "✈️",
          drillFilter: { spendingCategory: "SPC-TRVL" },
          valuesCents: [1200, 400, 300],
          count: 3,
          unpricedCount: 0,
        },
        {
          key: "SPC-GIFT",
          label: "Gifts",
          emoji: "🎁",
          drillFilter: { spendingCategory: "SPC-GIFT" },
          valuesCents: [300, 100, 200],
          count: 2,
          unpricedCount: 0,
        },
        {
          key: DIRECT_PARENT_BUCKET,
          label: "Direct Parent",
          emoji: null,
          drillFilter: {
            spendingCategory: "SPC-ROOT",
            includeSubSpendingCategories: "false",
          },
          valuesCents: [500, 200, 100],
          count: 2,
          unpricedCount: 0,
        },
        {
          key: UNCATEGORIZED_BUCKET,
          label: "Uncategorized",
          emoji: null,
          drillFilter: { spendingCategory: "__none__" },
          valuesCents: [700, 200, 400],
          count: 3,
          unpricedCount: 0,
        },
        {
          key: UNCLASSIFIED_BUCKET,
          label: "Unclassified",
          emoji: null,
          drillFilter: { lineKind: "unclassified" },
          valuesCents: [300, 100, 200],
          count: 1,
          unpricedCount: 0,
        },
      ],
    });

    const keys = result.series.map((s) => s.key);
    // Top-2 by |totalCents|: Food (8000), Travel (1900). Home (500) + Gifts (600) fold into Other.
    expect(keys).toEqual([
      "SPC-FOOD",
      "SPC-TRVL",
      DIRECT_PARENT_BUCKET,
      OTHER_BUCKET,
      UNCATEGORIZED_BUCKET,
      UNCLASSIFIED_BUCKET,
    ]);

    const other = result.series.find((s) => s.key === OTHER_BUCKET)!;
    expect(other.count).toBeNull();
    expect(other.isRemainder).toBe(true);
    expect(other.isUnresolved).toBe(false);

    // Exact integer-cent reconciliation per bucket
    for (let i = 0; i < 3; i++) {
      const colSum = result.series.reduce(
        (sum, s) => sum + (s.valuesCents[i] ?? 0),
        0,
      );
      expect(colSum).toBe([10000, -500, 4200][i]);
    }
  });

  it("guards share ratios against zero or negative denominators", () => {
    expect(positiveShareRatio(500, 0)).toBeNull();
    expect(positiveShareRatio(500, -100)).toBeNull();
    expect(positiveShareRatio(-50, 1000)).toBeNull();
    expect(positiveShareRatio(250, 1000)).toBe(0.25);
  });
});

it("uses the authoritative bucket total for exact Other even without a folded category", () => {
  const result = reconcileTopNCategories({
    topN: 7,
    bucketTotalsCents: [1, -1],
    categories: [],
  });
  expect(result.series).toEqual([
    expect.objectContaining({
      key: OTHER_BUCKET,
      valuesCents: [1, -1],
      count: null,
    }),
  ]);
});
