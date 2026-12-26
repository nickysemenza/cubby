import type { ListGroupSummary } from "@cubby/schemas/pagination";
import { describe, expect, it } from "vite-plus/test";

import { createEditorTestQueryClient } from "#web/tests/editor-metadata.fixtures.ts";
import { getEntityFilters } from "~/entity/filter-manifest";
import { FILTER_NONE } from "~/entity/filters";
import { entityMetadata } from "~/entity/metadata";

import {
  drilledGroupBy,
  groupDrillStep,
  groupPathFilters,
  groupRootField,
  withGroupFilters,
  withoutGroupDrill,
  type GroupDrillContext,
} from "./group-drill-down";

const queryClient = createEditorTestQueryClient();

function groupSummary(
  path: string[],
  overrides: Partial<ListGroupSummary> = {},
): ListGroupSummary {
  return {
    key: JSON.stringify(path),
    path,
    label: path.at(-1) ?? "",
    count: 5,
    parentCount: 10,
    fraction: 0.5,
    overlapping: false,
    ...overrides,
  };
}

function expenseContext(
  groupBy: GroupDrillContext["groupBy"],
  groups: readonly ListGroupSummary[] = [],
): GroupDrillContext {
  return {
    groupBy,
    grouping: entityMetadata(queryClient, "expense").listFields.grouping,
    fields: getEntityFilters(queryClient, "expense"),
    groups,
  };
}

function productContext(
  groupBy: GroupDrillContext["groupBy"],
  groups: readonly ListGroupSummary[] = [],
): GroupDrillContext {
  return {
    groupBy,
    grouping: entityMetadata(queryClient, "product").listFields.grouping,
    fields: getEntityFilters(queryClient, "product"),
    groups,
  };
}

describe("group drill-down parity examples (#8)", () => {
  it("computes leap and non-leap February month bucket bounds accurately", () => {
    const context = expenseContext([{ key: "date", bucket: "month" }]);
    expect(groupPathFilters(context, ["2024-02-01"])).toEqual([
      { id: "date", value: "2024-02-01..2024-02-29" },
    ]);
    expect(groupPathFilters(context, ["2026-02-01"])).toEqual([
      { id: "date", value: "2026-02-01..2026-02-28" },
    ]);
  });

  it("computes a week bucket crossing a year boundary", () => {
    const context = expenseContext([{ key: "date", bucket: "week" }]);
    expect(groupPathFilters(context, ["2025-12-29"])).toEqual([
      { id: "date", value: "2025-12-29..2026-01-04" },
    ]);
  });

  it("handles empty date and empty category buckets according to filter capability", () => {
    // Expense.date disallows noValue in its range grouping filter; Product.purchaseDate allows it.
    const expenseDateCtx = expenseContext([{ key: "date", bucket: "month" }]);
    expect(groupPathFilters(expenseDateCtx, [FILTER_NONE])).toBeUndefined();

    const productPurchaseDateCtx = productContext([
      { key: "purchaseDate", bucket: "month" },
    ]);
    expect(groupPathFilters(productPurchaseDateCtx, [FILTER_NONE])).toEqual([
      { id: "purchaseDate", value: "none" },
    ]);

    const catCtx = productContext(
      [{ key: "categoryId", level: 1 }],
      [groupSummary([FILTER_NONE], { label: "None", subtree: false })],
    );
    expect(groupPathFilters(catCtx, [FILTER_NONE])).toEqual([
      { id: "categoryId", value: expect.arrayContaining([FILTER_NONE]) },
    ]);

    const disallowedNoValue: GroupDrillContext = {
      ...catCtx,
      grouping: catCtx.grouping.map((choice) =>
        choice.key === "categoryId" && choice.filter
          ? { ...choice, filter: { ...choice.filter, noValue: false } }
          : choice,
      ),
    };
    expect(groupPathFilters(disallowedNoValue, [FILTER_NONE])).toBeUndefined();
  });

  it("drills into a category subtree while preserving unrelated filters and restoring cleanly on back", () => {
    const context = productContext(
      [{ key: "categoryId", level: 1 }],
      [groupSummary(["CAT-1ABC"], { label: "Apparel", subtree: true })],
    );
    const drilled = groupPathFilters(context, ["CAT-1ABC"]);
    expect(drilled).toEqual([{ id: "categoryId", value: ["CAT-1ABC"] }]);

    const nextGroupBy = drilledGroupBy(context, ["CAT-1ABC"]);
    expect(nextGroupBy).toEqual([{ key: "categoryId", level: 2 }]);

    const initialFilters = [{ id: "tags", value: ["winter"] }];
    const merged = withGroupFilters(initialFilters, drilled!);
    expect(merged).toEqual([
      { id: "tags", value: ["winter"] },
      { id: "categoryId", value: ["CAT-1ABC"] },
    ]);

    const step = groupDrillStep(
      "Apparel",
      context.groupBy!,
      nextGroupBy!,
      initialFilters,
      drilled!,
    );
    // A user adds another filter after drilling; backing out keeps it.
    const afterUserFilter = [...merged, { id: "brandId", value: ["VEN-4K7M"] }];
    expect(withoutGroupDrill(afterUserFilter, step)).toEqual([
      { id: "tags", value: ["winter"] },
      { id: "brandId", value: ["VEN-4K7M"] },
    ]);

    expect(groupRootField(context, "CAT-1ABC")).toMatchObject({
      key: "CAT-1ABC",
      filter: { columnId: "categoryId" },
    });
  });
});
