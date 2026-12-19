import { describe, expect, it } from "vite-plus/test";

import {
  rollupCategoryMatrixCells,
  UNCATEGORIZED_SPENDING_KEY,
} from "./use-category-workspace-data";

describe("rollupCategoryMatrixCells", () => {
  const spendings = new Map([
    ["SPC-home", { id: "SPC-home", parentId: null }],
    ["SPC-cleaning", { id: "SPC-cleaning", parentId: "SPC-home" }],
    ["SPC-travel", { id: "SPC-travel", parentId: null }],
  ]);

  const isSpendingDescendant = (
    id: string | null | undefined,
    ancestorId: string,
  ): boolean => {
    let cursor = id ?? null;
    while (cursor) {
      if (cursor === ancestorId) return true;
      cursor = spendings.get(cursor)?.parentId ?? null;
    }
    return false;
  };

  const spendingRootOf = (id: string): string => {
    let cursor = id;
    while (true) {
      const parentId = spendings.get(cursor)?.parentId;
      if (!parentId || !spendings.has(parentId)) return cursor;
      cursor = parentId;
    }
  };

  it("rolls up mapped leaf spend as matched on container parents with no own mapping", () => {
    const products = new Map([
      [
        "CAT-household",
        {
          id: "CAT-household",
          parentId: null,
          effectiveSpendingCategoryId: null,
        },
      ],
      [
        "CAT-detergent",
        {
          id: "CAT-detergent",
          parentId: "CAT-household",
          effectiveSpendingCategoryId: "SPC-cleaning",
        },
      ],
    ]);

    const result = rollupCategoryMatrixCells({
      products,
      spendings,
      cells: [
        {
          rowKey: "CAT-detergent",
          columnKey: "SPC-cleaning",
          current: { net: 42.5, count: 3, unpricedCount: 0 },
        },
      ],
      isSpendingDescendant,
      spendingRootOf,
    });

    const parentRootCell = result.rootSplitsByProduct
      .get("CAT-household")
      ?.get("SPC-home");
    expect(parentRootCell).toEqual({
      netCents: 4250,
      count: 3,
      unpricedCount: 0,
      matchedCount: 3,
      divergedCount: 0,
      unmappedCount: 0,
    });
    // Exact-column `splitsByProduct` keeps leaf SPC bookings without duplicating
    // them into a sibling parent SPC column (`SPC-home`).
    expect(
      result.splitsByProduct.get("CAT-household")?.get("SPC-cleaning")
        ?.netCents,
    ).toBe(4250);
    expect(result.splitsByProduct.get("CAT-household")?.has("SPC-home")).toBe(
      false,
    );
  });

  it("propagates leaf overrides and unmapped spend accurately to ancestor rows", () => {
    const products = new Map([
      [
        "CAT-root",
        { id: "CAT-root", parentId: null, effectiveSpendingCategoryId: null },
      ],
      [
        "CAT-mapped",
        {
          id: "CAT-mapped",
          parentId: "CAT-root",
          effectiveSpendingCategoryId: "SPC-home",
        },
      ],
      [
        "CAT-unmapped",
        {
          id: "CAT-unmapped",
          parentId: "CAT-root",
          effectiveSpendingCategoryId: null,
        },
      ],
    ]);

    const result = rollupCategoryMatrixCells({
      products,
      spendings,
      cells: [
        {
          rowKey: "CAT-mapped",
          columnKey: "SPC-travel",
          current: { net: 15, count: 2, unpricedCount: 0 },
        },
        {
          rowKey: "CAT-unmapped",
          columnKey: "SPC-home",
          current: { net: 10, count: 1, unpricedCount: 0 },
        },
        {
          rowKey: "CAT-mapped",
          columnKey: null,
          current: { net: 5, count: 1, unpricedCount: 0 },
        },
      ],
      isSpendingDescendant,
      spendingRootOf,
    });

    expect(
      result.rootSplitsByProduct.get("CAT-root")?.get("SPC-travel"),
    ).toMatchObject({
      matchedCount: 0,
      divergedCount: 2,
      unmappedCount: 0,
    });
    expect(
      result.rootSplitsByProduct.get("CAT-root")?.get("SPC-home"),
    ).toMatchObject({
      matchedCount: 0,
      divergedCount: 0,
      unmappedCount: 1,
    });
    expect(
      result.rootSplitsByProduct
        .get("CAT-root")
        ?.get(UNCATEGORIZED_SPENDING_KEY),
    ).toMatchObject({
      matchedCount: 0,
      divergedCount: 1,
      unmappedCount: 0,
    });
  });
});
