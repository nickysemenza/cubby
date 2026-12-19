import { FILTER_NONE } from "@cubby/schemas/filter-sentinel-fields";
import {
  plotExpenseRowsInputSchema,
  plotSparklinesInputSchema,
} from "@cubby/schemas/plot";
import { describe, expect, it } from "vite-plus/test";

import {
  UNCATEGORIZED_BUCKET,
  UNCLASSIFIED_BUCKET,
} from "~/domains/expense/server/repo/spending-category-root";

import {
  buildExpenseDrillTarget,
  explainExpenseContributionDrill,
  intersectDrillValues,
} from "./expense-drill";
import { OTHER_BUCKET } from "./fold";
import {
  DIRECT_PARENT_BUCKET,
  UNATTRIBUTED_VENDOR_BUCKET,
} from "./money-reconcile";

describe("expense drill target & filter intersection", () => {
  it("intersects existing lineKind filters instead of overwriting them on uncategorized/unclassified drills", () => {
    const uncat = buildExpenseDrillTarget({
      metric: "expense.spending_net",
      filters: { lineKind: "principal,tax" },
      dimensions: ["spendingCategory"],
      path: [
        {
          dimension: "spendingCategory",
          key: UNCATEGORIZED_BUCKET,
          label: "Uncategorized",
        },
      ],
    });
    expect(uncat).not.toBeNull();
    expect(uncat!.filters).toContainEqual({
      id: "lineKind",
      value: ["principal", "tax"],
    });
    expect(uncat!.filters).toContainEqual({
      id: "spendingCategoryId",
      value: [FILTER_NONE],
    });

    // Existing principal-only scope intersected with unclassified is impossible -> null.
    const impossible = buildExpenseDrillTarget({
      metric: "expense.spending_net",
      filters: { lineKind: "principal" },
      dimensions: ["spendingCategory"],
      path: [
        {
          dimension: "spendingCategory",
          key: UNCLASSIFIED_BUCKET,
          label: "Unclassified",
        },
      ],
    });
    expect(impossible).toBeNull();
  });

  it("attaches proper gross and credit sign filters on drills", () => {
    const gross = buildExpenseDrillTarget({
      metric: "expense.spending_gross",
      filters: undefined,
      dimensions: ["spendingCategory"],
      path: [{ dimension: "spendingCategory", key: "CAT-ABCD", label: "Food" }],
    });
    expect(gross!.filters).toContainEqual({
      id: "costSign",
      value: ["positive"],
    });

    const credits = buildExpenseDrillTarget({
      metric: "expense.spending_credits",
      filters: undefined,
      dimensions: ["vendor"],
      path: [
        {
          dimension: "vendor",
          key: UNATTRIBUTED_VENDOR_BUCKET,
          label: "No vendor",
        },
      ],
    });
    expect(credits!.filters).toContainEqual({
      id: "costSign",
      value: ["negative"],
    });
    expect(credits!.filters).toContainEqual({
      id: "purchaseId",
      value: [FILTER_NONE],
    });
  });

  it("returns null drill target for Other complement slices", () => {
    const otherDrill = buildExpenseDrillTarget({
      metric: "expense.spending_net",
      filters: undefined,
      dimensions: ["spendingCategory", "vendor"],
      path: [
        { dimension: "spendingCategory", key: "CAT-ABCD", label: "Food" },
        { dimension: "vendor", key: OTHER_BUCKET, label: "Other (4)" },
      ],
    });
    expect(otherDrill).toBeNull();
  });

  it("returns null plain-list drill target when derived attribution or effective split is active", () => {
    expect(
      buildExpenseDrillTarget({
        metric: "expense.spending_net",
        filters: { beneficiaries: ["LPY-A"] },
        dimensions: ["spendingCategory"],
        path: [
          { dimension: "spendingCategory", key: "CAT-ABCD", label: "Food" },
        ],
      }),
    ).toBeNull();

    expect(
      buildExpenseDrillTarget({
        metric: "expense.spending_net",
        filters: { effectiveHouseholdSplit: true },
        dimensions: ["spendingCategory"],
        path: [
          { dimension: "spendingCategory", key: "CAT-ABCD", label: "Food" },
        ],
      }),
    ).toBeNull();

    expect(
      buildExpenseDrillTarget({
        metric: "expense.spending_net",
        filters: undefined,
        dimensions: ["spendingCategory", "beneficiary"],
        path: [
          { dimension: "spendingCategory", key: "CAT-ABCD", label: "Food" },
          { dimension: "beneficiary", key: "LPY-A", label: "Alex" },
        ],
      }),
    ).toBeNull();

    expect(
      buildExpenseDrillTarget({
        metric: "expense.spending_net",
        filters: undefined,
        dimensions: ["funder"],
        path: [{ dimension: "funder", key: "LPY-B", label: "Blair" }],
      }),
    ).toBeNull();
  });

  it("preserves direct-parent non-recursive scope and avoids widening narrower spendingCategory filters", () => {
    const directParent = buildExpenseDrillTarget({
      metric: "expense.spending_net",
      filters: { spendingCategoryParent: "CAT-ROOT" as never },
      dimensions: ["spendingCategory"],
      path: [
        {
          dimension: "spendingCategory",
          key: DIRECT_PARENT_BUCKET,
          label: "Direct Root",
        },
      ],
    });
    expect(directParent!.filters).toContainEqual({
      id: "spendingCategoryId",
      value: ["CAT-ROOT"],
    });
    expect(directParent!.filters).toContainEqual({
      id: "includeSubSpendingCategories",
      value: false,
    });

    // Narrower child category filter is kept instead of widened to root.
    const narrowed = buildExpenseDrillTarget({
      metric: "expense.spending_net",
      filters: { spendingCategory: "CAT-CHLD" as never },
      dimensions: ["spendingCategory"],
      path: [{ dimension: "spendingCategory", key: "CAT-ROOT", label: "Root" }],
    });
    expect(narrowed!.filters).toContainEqual({
      id: "spendingCategoryId",
      value: ["CAT-CHLD"],
    });
  });

  it("intersects string arrays cleanly", () => {
    expect(intersectDrillValues(["a", "b"], ["b", "c"])).toEqual(["b"]);
    expect(intersectDrillValues(["a"], ["b"])).toBeNull();
    expect(intersectDrillValues(undefined, ["a", "a", "b"])).toEqual([
      "a",
      "b",
    ]);
  });

  it("explains contribution drill differences for Other, sign filters, and split allocations", () => {
    const msg = explainExpenseContributionDrill({
      metric: "expense.spending_credits",
      hasOtherSegment: true,
      excludedKeyCount: 5,
      distinctExpenseCount: 2,
      contributingRowCount: 3,
      allocatedNetCents: -1500,
      receiptTotalCents: -2000,
    });
    expect(msg).toContain("excluding 5 kept/reserved groups");
    expect(msg).toContain("negative allocated credit contributions");
    expect(msg).toContain("differ from full receipt totals");

    expect(
      explainExpenseContributionDrill({
        metric: "expense.spending_net",
        hasOtherSegment: false,
        excludedKeyCount: 0,
        distinctExpenseCount: 2,
        contributingRowCount: 2,
        allocatedNetCents: 2000,
        receiptTotalCents: 2000,
      }),
    ).toBeNull();
  });
});

describe("plotExpenseRowsInputSchema", () => {
  it("validates contribution drill inputs, Other excludedKeys, and unique path dimensions", () => {
    const valid = plotExpenseRowsInputSchema.safeParse({
      metric: "expense.spending_credits",
      dateFrom: "2025-01-01",
      dateTo: "2025-01-31",
      bucketKey: "2025-01",
      granularity: "month",
      path: [
        { dimension: "spendingCategory", key: "CAT-ABCD" },
        {
          dimension: "vendor",
          key: OTHER_BUCKET,
          excludedKeys: ["VND-1111", "VND-2222"],
        },
      ],
      mode: "contributions",
      page: 1,
      pageSize: 25,
    });
    expect(valid.success).toBe(true);

    const missingExcluded = plotExpenseRowsInputSchema.safeParse({
      metric: "expense.spending_net",
      dateFrom: "2025-01-01",
      dateTo: "2025-01-31",
      path: [{ dimension: "spendingCategory", key: OTHER_BUCKET }],
    });
    expect(missingExcluded.success).toBe(false);

    const duplicateDim = plotExpenseRowsInputSchema.safeParse({
      metric: "expense.spending_net",
      dateFrom: "2025-01-01",
      dateTo: "2025-01-31",
      path: [
        { dimension: "vendor", key: "VND-1111" },
        { dimension: "vendor", key: "VND-2222" },
      ],
    });
    expect(duplicateDim.success).toBe(false);

    const missingGranularity = plotExpenseRowsInputSchema.safeParse({
      metric: "expense.spending_net",
      dateFrom: "2025-01-01",
      dateTo: "2025-01-31",
      bucketKey: "2025-01",
    });
    expect(missingGranularity.success).toBe(false);
  });

  it("allows attribution filters on exact-category sparklines while rejecting unrelated filters", () => {
    expect(
      plotSparklinesInputSchema.safeParse({
        metric: "expense.spending_net",
        dimension: "spendingCategory",
        categoryMode: "exact",
        ids: ["CAT-ABCD"],
        dateFrom: "2025-01-01",
        dateTo: "2025-01-31",
        filters: { beneficiaries: ["LPY-A"], effectiveHouseholdSplit: true },
      }).success,
    ).toBe(true);

    expect(
      plotSparklinesInputSchema.safeParse({
        metric: "expense.spending_net",
        dimension: "spendingCategory",
        categoryMode: "exact",
        ids: ["CAT-ABCD"],
        dateFrom: "2025-01-01",
        dateTo: "2025-01-31",
        filters: { vendor: "VND-1111" },
      }).success,
    ).toBe(false);
  });
});
