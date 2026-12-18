import { describe, expect, it } from "vite-plus/test";

import { resolveDrillFiltersForCategoryScope } from "./expense-pivot";
import { buildExpensePlotFilters } from "./sources/expense";

describe("expense parent + child category scope resolution", () => {
  it("uses resolved category scope in buildExpensePlotFilters and prefers child in synchronous fallback", () => {
    const both = {
      spendingCategoryParent: "CAT-PRNT" as never,
      spendingCategory: "CAT-CHLD" as never,
    };

    expect(
      buildExpensePlotFilters(both, "2026-01-01", "2026-01-31", {
        kind: "category",
        shortcode: "CAT-CHLD",
        narrowedFromParent: true,
      }),
    ).toMatchObject({
      spendingCategoryId: "CAT-CHLD",
      includeSubSpendingCategories: true,
    });

    expect(
      buildExpensePlotFilters(both, "2026-01-01", "2026-01-31", {
        kind: "category",
        shortcode: "CAT-PRNT",
        narrowedFromParent: false,
      }),
    ).toMatchObject({
      spendingCategoryId: "CAT-PRNT",
      includeSubSpendingCategories: true,
    });

    expect(
      buildExpensePlotFilters(both, "2026-01-01", "2026-01-31", {
        kind: "empty",
      }).spendingCategoryId,
    ).toBeUndefined();

    // Synchronous fallback never silently ignores spendingCategory in favor of parent.
    expect(
      buildExpensePlotFilters(both, "2026-01-01", "2026-01-31"),
    ).toMatchObject({
      spendingCategoryId: "CAT-CHLD",
      includeSubSpendingCategories: true,
    });
  });

  it("normalizes drill filters for narrowed child, ancestor, and disjoint scopes", () => {
    const both = {
      spendingCategoryParent: "CAT-PRNT" as never,
      spendingCategory: "CAT-CHLD" as never,
    };

    expect(
      resolveDrillFiltersForCategoryScope(both, {
        kind: "category",
        shortcode: "CAT-CHLD",
        narrowedFromParent: true,
      }),
    ).toEqual({
      spendingCategoryParent: undefined,
      spendingCategory: "CAT-CHLD",
    });

    expect(
      resolveDrillFiltersForCategoryScope(both, {
        kind: "category",
        shortcode: "CAT-PRNT",
        narrowedFromParent: false,
      }),
    ).toEqual({
      spendingCategoryParent: "CAT-PRNT",
      spendingCategory: undefined,
    });

    expect(
      resolveDrillFiltersForCategoryScope(both, { kind: "empty" }),
    ).toBeNull();
  });
});
