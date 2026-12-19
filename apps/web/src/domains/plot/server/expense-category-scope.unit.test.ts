import { testShortcode } from "@cubby/schemas/testing";
import { describe, expect, it } from "vite-plus/test";

import { resolveDrillFiltersForCategoryScope } from "./expense-pivot";
import { buildExpensePlotFilters } from "./sources/expense";

const parent = testShortcode("spendingCategory", "parent");
const child = testShortcode("spendingCategory", "child");
describe("expense parent + child category scope resolution", () => {
  it("uses resolved category scope in buildExpensePlotFilters and prefers child in synchronous fallback", () => {
    const both = {
      spendingCategoryParent: parent,
      spendingCategory: child,
    };

    expect(
      buildExpensePlotFilters(both, "2026-01-01", "2026-01-31", {
        kind: "category",
        shortcode: child,
        narrowedFromParent: true,
      }),
    ).toMatchObject({
      spendingCategoryId: child,
      includeSubSpendingCategories: true,
    });

    expect(
      buildExpensePlotFilters(both, "2026-01-01", "2026-01-31", {
        kind: "category",
        shortcode: parent,
        narrowedFromParent: false,
      }),
    ).toMatchObject({
      spendingCategoryId: parent,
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
      spendingCategoryId: child,
      includeSubSpendingCategories: true,
    });
  });

  it("normalizes drill filters for narrowed child, ancestor, and disjoint scopes", () => {
    const both = {
      spendingCategoryParent: parent,
      spendingCategory: child,
    };

    expect(
      resolveDrillFiltersForCategoryScope(both, {
        kind: "category",
        shortcode: child,
        narrowedFromParent: true,
      }),
    ).toEqual({
      spendingCategoryParent: undefined,
      spendingCategory: child,
    });

    expect(
      resolveDrillFiltersForCategoryScope(both, {
        kind: "category",
        shortcode: parent,
        narrowedFromParent: false,
      }),
    ).toEqual({
      spendingCategoryParent: parent,
      spendingCategory: undefined,
    });

    expect(
      resolveDrillFiltersForCategoryScope(both, { kind: "empty" }),
    ).toBeNull();
  });
});
