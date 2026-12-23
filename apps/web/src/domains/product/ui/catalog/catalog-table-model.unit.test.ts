import { describe, expect, it } from "vite-plus/test";

import {
  type CatalogFilterState,
  type CatalogRow,
  type CatalogTableSection,
  collectSpecFilterColumns,
  countActiveFilters,
  filterAndSortCatalogTable,
  specSortKey,
  toggleCatalogFilter,
  toggleCatalogSort,
} from "./catalog-table-model";

const sampleTable: CatalogTableSection = {
  id: "fasteners",
  title: "Machine screws",
  specColumns: [
    { key: "thread", label: "Thread" },
    { key: "length", label: "Length" },
    { key: "finish", label: "Finish" },
  ],
  sharedPhoto: true,
  groups: [
    {
      id: "flat",
      label: "Flat head",
      rows: [
        {
          id: "PRD-AAA1",
          name: "Flat screw #8 x 1 in.",
          brand: "Cedar",
          size: "100 ct",
          lastPrice: 8.5,
          specs: {
            thread: { text: "#8-32", sortValue: 8 },
            length: { text: "1 in.", sortValue: 1 },
            finish: "Plain",
          },
        },
        {
          id: "PRD-AAA2",
          name: "Flat screw #4 x 1/2 in.",
          brand: null,
          size: "100 ct",
          lastPrice: 4.25,
          specs: {
            thread: { text: "#4-40", sortValue: 4 },
            length: { text: "1/2 in.", sortValue: 0.5 },
            finish: null,
          },
        },
        {
          id: "PRD-AAA3",
          name: "Flat screw #10 x 3/4 in.",
          brand: "Alder",
          size: "50 ct",
          lastPrice: null,
          specs: {
            thread: { text: "#10-24", sortValue: 10 },
            length: { text: "3/4 in.", sortValue: 0.75 },
            finish: "Oxide",
          },
        },
      ],
    },
    {
      id: "pan",
      label: "Pan head",
      rows: [
        {
          id: "PRD-BBB1",
          name: "Pan screw #8 x 1/2 in.",
          brand: "Cedar",
          size: "100 ct",
          lastPrice: 6.1,
          specs: {
            thread: { text: "#8-32", sortValue: 8 },
            length: { text: "1/2 in.", sortValue: 0.5 },
            finish: "Plain",
          },
        },
      ],
    },
  ],
};

function rowIds(rows: readonly CatalogRow[]) {
  return rows.map((row) => row.id);
}

describe("catalog-table-model", () => {
  it("collects unique spec filter options ordered by sortValue then text", () => {
    const columns = collectSpecFilterColumns(sampleTable);
    expect(columns).toEqual([
      { key: "thread", label: "Thread", options: ["#4-40", "#8-32", "#10-24"] },
      {
        key: "length",
        label: "Length",
        options: ["1/2 in.", "3/4 in.", "1 in."],
      },
      { key: "finish", label: "Finish", options: ["Oxide", "Plain"] },
    ]);
  });

  it("filters with OR within one spec column and AND across columns, dropping empty groups", () => {
    let filters: CatalogFilterState = {};
    // Two chips in the same column: #4-40 OR #8-32
    filters = toggleCatalogFilter(filters, "thread", "#4-40");
    filters = toggleCatalogFilter(filters, "thread", "#8-32");
    expect(countActiveFilters(filters)).toBe(2);

    const orResult = filterAndSortCatalogTable(sampleTable, filters, null);
    expect(orResult.totalRowCount).toBe(4);
    expect(orResult.matchingRowCount).toBe(3);
    expect(orResult.groups.map((g) => g.id)).toEqual(["flat", "pan"]);
    expect(rowIds(orResult.groups[0]!.rows)).toEqual(["PRD-AAA1", "PRD-AAA2"]);

    // Add a second column: AND length = 1 in. (pan head group becomes empty and drops)
    filters = toggleCatalogFilter(filters, "length", "1 in.");
    const andResult = filterAndSortCatalogTable(sampleTable, filters, null);
    expect(andResult.matchingRowCount).toBe(1);
    expect(andResult.groups.map((g) => g.id)).toEqual(["flat"]);
    expect(rowIds(andResult.groups[0]!.rows)).toEqual(["PRD-AAA1"]);

    // Filtering on a sparse column excludes null cells
    const finishOnly = toggleCatalogFilter({}, "finish", "Plain");
    const finishResult = filterAndSortCatalogTable(
      sampleTable,
      finishOnly,
      null,
    );
    expect(finishResult.matchingRowCount).toBe(2);
    expect(finishResult.groups.flatMap((g) => rowIds(g.rows))).toEqual([
      "PRD-AAA1",
      "PRD-BBB1",
    ]);
  });

  it("sorts specs by numeric sortValue when present, text otherwise, keeping empties last in both directions", () => {
    // Numeric sortValue on thread: #4-40 (4) < #8-32 (8) < #10-24 (10)
    // (Lexical text sort would have put #10-24 before #4-40!)
    const threadAsc = toggleCatalogSort(null, specSortKey("thread"));
    const ascResult = filterAndSortCatalogTable(sampleTable, {}, threadAsc);
    expect(rowIds(ascResult.groups[0]!.rows)).toEqual([
      "PRD-AAA2",
      "PRD-AAA1",
      "PRD-AAA3",
    ]);

    const threadDesc = toggleCatalogSort(threadAsc, specSortKey("thread"));
    const descResult = filterAndSortCatalogTable(sampleTable, {}, threadDesc);
    expect(rowIds(descResult.groups[0]!.rows)).toEqual([
      "PRD-AAA3",
      "PRD-AAA1",
      "PRD-AAA2",
    ]);

    // Third click clears sort
    expect(toggleCatalogSort(threadDesc, specSortKey("thread"))).toBeNull();

    // Text spec with a null cell (PRD-AAA2 has finish: null) — null stays last in asc and desc
    const finishAsc = filterAndSortCatalogTable(
      sampleTable,
      {},
      {
        key: specSortKey("finish"),
        direction: "asc",
      },
    );
    expect(rowIds(finishAsc.groups[0]!.rows)).toEqual([
      "PRD-AAA3",
      "PRD-AAA1",
      "PRD-AAA2",
    ]);

    const finishDesc = filterAndSortCatalogTable(
      sampleTable,
      {},
      {
        key: specSortKey("finish"),
        direction: "desc",
      },
    );
    expect(rowIds(finishDesc.groups[0]!.rows)).toEqual([
      "PRD-AAA1",
      "PRD-AAA3",
      "PRD-AAA2",
    ]);

    // Numeric lastPrice with null (PRD-AAA3) — null stays last in asc and desc
    const priceAsc = filterAndSortCatalogTable(
      sampleTable,
      {},
      {
        key: "lastPrice",
        direction: "asc",
      },
    );
    expect(rowIds(priceAsc.groups[0]!.rows)).toEqual([
      "PRD-AAA2",
      "PRD-AAA1",
      "PRD-AAA3",
    ]);

    const priceDesc = filterAndSortCatalogTable(
      sampleTable,
      {},
      {
        key: "lastPrice",
        direction: "desc",
      },
    );
    expect(rowIds(priceDesc.groups[0]!.rows)).toEqual([
      "PRD-AAA1",
      "PRD-AAA2",
      "PRD-AAA3",
    ]);
  });
});
