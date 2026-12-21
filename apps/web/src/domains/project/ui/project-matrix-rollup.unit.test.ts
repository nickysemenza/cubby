import { describe, expect, it } from "vite-plus/test";

import {
  rollupProjectMatrixCells,
  UNASSIGNED_COLUMN_KEY,
} from "./project-matrix-rollup";

describe("rollupProjectMatrixCells", () => {
  it("rolls up child project spend into parent projects and collects subtree IDs", () => {
    const result = rollupProjectMatrixCells({
      projects: [
        { id: "PRJ-root", parentProjectId: null },
        { id: "PRJ-child-a", parentProjectId: "PRJ-root" },
        { id: "PRJ-child-b", parentProjectId: "PRJ-root" },
      ],
      cells: [
        {
          rowKey: "PRJ-child-a",
          columnKey: "plumbing",
          current: { net: 120.5, count: 2, unpricedCount: 0 },
        },
        {
          rowKey: "PRJ-child-b",
          columnKey: "plumbing",
          current: { net: 79.5, count: 1, unpricedCount: 0 },
        },
        {
          rowKey: "PRJ-child-b",
          columnKey: null,
          current: { net: 25, count: 1, unpricedCount: 1 },
        },
      ],
    });

    expect(result.projectTotals.get("PRJ-root")).toEqual({
      netCents: 22500,
      count: 4,
      unpricedCount: 1,
    });
    expect(result.splitsByProject.get("PRJ-root")?.get("plumbing")).toEqual({
      netCents: 20000,
      count: 3,
      unpricedCount: 0,
    });
    expect(
      result.splitsByProject.get("PRJ-root")?.get(UNASSIGNED_COLUMN_KEY),
    ).toEqual({
      netCents: 2500,
      count: 1,
      unpricedCount: 1,
    });
    expect(result.subtreeIdsByProject.get("PRJ-root")?.toSorted()).toEqual([
      "PRJ-child-a",
      "PRJ-child-b",
      "PRJ-root",
    ]);
    expect(result.grandTotalCents).toBe(22500);
    expect(result.maxAbsCellCents).toBe(20000);
  });

  it("keeps the suggested part through the rollup, and absent where there is none", () => {
    const current = { net: 100, count: 1, unpricedCount: 0 };
    const result = rollupProjectMatrixCells({
      projects: [
        { id: "PRJ-root", parentProjectId: null },
        { id: "PRJ-child", parentProjectId: "PRJ-root" },
      ],
      cells: [
        {
          rowKey: "PRJ-child",
          columnKey: "SPC-A",
          current: { ...current, suggestedNet: 66 },
        },
        { rowKey: "PRJ-root", columnKey: "SPC-A", current },
        { rowKey: "PRJ-root", columnKey: "SPC-B", current },
      ],
    });
    expect(result.columnTotals.get("SPC-A")?.suggestedCents).toBe(6600);
    expect(result.columnTotals.get("SPC-B")?.suggestedCents).toBeUndefined();
  });

  it("ignores unknown project rows and tolerates parent cycles", () => {
    const result = rollupProjectMatrixCells({
      projects: [
        { id: "PRJ-a", parentProjectId: "PRJ-b" },
        { id: "PRJ-b", parentProjectId: "PRJ-a" },
      ],
      cells: [
        {
          rowKey: "PRJ-a",
          columnKey: "electrical",
          current: { net: 50, count: 1, unpricedCount: 0 },
        },
        {
          rowKey: "PRJ-missing",
          columnKey: "electrical",
          current: { net: 999, count: 1, unpricedCount: 0 },
        },
      ],
    });

    expect(result.projectTotals.get("PRJ-a")?.netCents).toBe(5000);
    expect(result.projectTotals.get("PRJ-b")?.netCents).toBe(5000);
    expect(result.columnTotals.get("electrical")?.netCents).toBe(5000);
    expect(result.subtreeIdsByProject.get("PRJ-a")?.toSorted()).toEqual([
      "PRJ-a",
      "PRJ-b",
    ]);
  });
});
