import type { ExpenseAnalyzeInput } from "@cubby/schemas/project";
import { testShortcode } from "@cubby/schemas/testing";
import { describe, expect, it } from "vite-plus/test";

import {
  buildExpenseAnalysisGrid,
  readyExpenseAnalysisOutput,
} from "./analyze";

const PROJECT_CODE = testShortcode("project", "PRJ-2345");
const VENDOR_A = testShortcode("vendor", "VND-2345");
const VENDOR_B = testShortcode("vendor", "VND-6789");

const zero = {
  actual: 0,
  committed: 0,
  credits: 0,
  net: 0,
  count: 0,
  unpricedCount: 0,
};

describe("expense analyze vendor columns", () => {
  it("projects vendor columns, filters, cells, and unattributed vendor causes", () => {
    const input: ExpenseAnalyzeInput = {
      filters: {},
      rowDimension: "project",
      columnDimension: "vendor",
      spendingCategoryRollup: "none",
      comparison: "none",
    };

    const current = {
      rows: [
        {
          key: PROJECT_CODE,
          label: "Synthetic Patio",
          actual: 150,
          committed: 0,
          credits: 0,
          net: 150,
          count: 2,
          unpricedCount: 0,
        },
      ],
      columns: [
        {
          key: VENDOR_A,
          label: "Synthetic Lumber",
          actual: 100,
          committed: 0,
          credits: 0,
          net: 100,
          count: 1,
          unpricedCount: 0,
        },
        {
          key: VENDOR_B,
          label: "Synthetic Hardware",
          actual: 50,
          committed: 0,
          credits: 0,
          net: 50,
          count: 1,
          unpricedCount: 0,
        },
      ],
      cells: [
        {
          rowKey: PROJECT_CODE,
          columnKey: VENDOR_A,
          actual: 100,
          committed: 0,
          credits: 0,
          net: 100,
          count: 1,
          unpricedCount: 0,
        },
        {
          rowKey: PROJECT_CODE,
          columnKey: VENDOR_B,
          actual: 50,
          committed: 0,
          credits: 0,
          net: 50,
          count: 1,
          unpricedCount: 0,
        },
      ],
      scope: {
        actual: 180,
        committed: 0,
        credits: 0,
        net: 180,
        count: 3,
        unpricedCount: 0,
      },
      gridCount: 2,
      gridUnpricedCount: 0,
      causes: {
        unallocated: zero,
        unattributedProject: zero,
        unattributedVendor: {
          actual: 30,
          committed: 0,
          credits: 0,
          net: 30,
          count: 1,
          unpricedCount: 0,
        },
      },
    };

    const grid = buildExpenseAnalysisGrid(
      current,
      null,
      null,
      input.columnDimension,
      input.rowDimension,
    );
    expect(grid.limitResult).toBeNull();

    const out = readyExpenseAnalysisOutput(input, null, current, null, grid, {
      rows: new Map(),
      columns: new Map(),
    });
    expect(out.status).toBe("ready");
    if (out.status !== "ready") return;

    expect(out.columnDimension).toBe("vendor");
    expect(out.columns).toEqual([
      {
        key: VENDOR_A,
        label: "Synthetic Lumber",
        emoji: null,
        filter: { vendor: VENDOR_A },
      },
      {
        key: VENDOR_B,
        label: "Synthetic Hardware",
        emoji: null,
        filter: { vendor: VENDOR_B },
      },
    ]);
    expect(out.cells).toHaveLength(2);
    expect(out.cells.map((cell) => [cell.columnKey, cell.current.net])).toEqual(
      [
        [VENDOR_A, 100],
        [VENDOR_B, 50],
      ],
    );
    expect(out.reconciliation.tail.current).toMatchObject({
      net: 30,
      count: 1,
    });
    expect(out.reconciliation.causes.unattributedVendor.current).toMatchObject({
      net: 30,
      count: 1,
    });
  });
});
