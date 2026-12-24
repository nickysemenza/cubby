import {
  finalizeCatalogTableSection,
  type CatalogTableSectionOut,
  type RawCatalogRow,
} from "@cubby/schemas/catalog-table";
import { testShortcode } from "@cubby/schemas/testing";
import { describe, expect, it } from "vite-plus/test";

import {
  type CatalogFilterState,
  collectSpecFilterColumns,
  countActiveFilters,
  filterAndSortCatalogTable,
  resolveCatalogColumns,
  shouldHideCatalogTableHeading,
  specSortKey,
  toggleCatalogFilter,
  toggleCatalogSort,
} from "./catalog-table-model";

function makeRow(
  seed: string,
  overrides: Partial<RawCatalogRow> & Pick<RawCatalogRow, "name">,
): RawCatalogRow {
  return {
    id: testShortcode("product", seed),
    brand: "Cedar",
    size: "100 ct",
    sizeSortValue: 100,
    lastPrice: 6.5,
    lastPriceDate: "2026-04-01",
    onHandUnits: 1,
    photoUrl: null,
    specs: {},
    group: null,
    ...overrides,
  };
}

function rowIds(
  entries: ReturnType<typeof filterAndSortCatalogTable>["entries"],
) {
  return entries.flatMap((entry) =>
    entry.kind === "row" ? [entry.row.id] : [],
  );
}

const sampleTable: CatalogTableSectionOut = finalizeCatalogTableSection({
  id: "fasteners",
  title: "Machine screws",
  specColumns: [
    { key: "thread", label: "Thread", kind: "text", align: "start" },
    { key: "length", label: "Length", kind: "length", align: "end" },
    { key: "finish", label: "Finish", kind: "text", align: "start" },
  ],
  rows: [
    makeRow("screw-1", {
      name: "Flat screw #8 x 1 in.",
      brand: "Cedar",
      size: "100 ct",
      lastPrice: 8.5,
      group: { id: "grp-flat", title: "Flat head screws" },
      specs: {
        thread: { text: "#8-32", sortValue: 8 },
        length: { text: "1 in.", sortValue: 1 },
        finish: { text: "Plain", sortValue: null },
      },
    }),
    makeRow("screw-2", {
      name: "Flat screw #4 x 1/2 in.",
      brand: null,
      size: "100 ct",
      lastPrice: 4.25,
      group: { id: "grp-flat", title: "Flat head screws" },
      specs: {
        thread: { text: "#4-40", sortValue: 4 },
        length: { text: "1/2 in.", sortValue: 0.5 },
        finish: { text: null, sortValue: null },
      },
    }),
    makeRow("screw-3", {
      name: "Flat screw #10 x 3/4 in.",
      brand: "Alder",
      size: "50 ct",
      lastPrice: null,
      group: { id: "grp-flat", title: "Flat head screws" },
      specs: {
        thread: { text: "#10-24", sortValue: 10 },
        length: { text: "3/4 in.", sortValue: 0.75 },
        finish: { text: "Oxide", sortValue: null },
      },
    }),
    makeRow("screw-4", {
      name: "Pan screw #8 x 1/2 in.",
      brand: "Cedar",
      size: "100 ct",
      lastPrice: 6.1,
      group: null,
      specs: {
        thread: { text: "#8-32", sortValue: 8 },
        length: { text: "1/2 in.", sortValue: 0.5 },
        finish: { text: "Plain", sortValue: null },
      },
    }),
  ],
});

function makeTableWithRows(
  count: number,
  buildSpec: (index: number) => RawCatalogRow["specs"],
  specColumns: CatalogTableSectionOut["specColumns"],
): CatalogTableSectionOut {
  return finalizeCatalogTableSection({
    id: `tbl-${count}`,
    title: "Synthetic parts",
    specColumns,
    rows: Array.from({ length: count }, (_, index) =>
      makeRow(`row-${count}-${index}`, {
        name: `Part ${index + 1}`,
        size: `Box ${index + 1}`,
        specs: buildSpec(index),
      }),
    ),
  });
}

describe("catalog-table-model", () => {
  describe("filter chips rule (2 to 12 distinct values, at least 8 rows)", () => {
    const columns: CatalogTableSectionOut["specColumns"] = [
      { key: "single", label: "Single", kind: "text", align: "start" },
      { key: "pair", label: "Pair", kind: "text", align: "start" },
      { key: "twelve", label: "Twelve", kind: "number", align: "end" },
      { key: "thirteen", label: "Thirteen", kind: "number", align: "end" },
    ];

    it("omits all filter chips when a table has fewer than 8 rows", () => {
      const sevenRows = makeTableWithRows(
        7,
        (i) => ({
          single: { text: "Same", sortValue: null },
          pair: { text: i % 2 === 0 ? "A" : "B", sortValue: null },
          twelve: { text: `${i + 1} mm`, sortValue: i + 1 },
          thirteen: { text: `${i + 1} cm`, sortValue: i + 1 },
        }),
        columns,
      );
      expect(collectSpecFilterColumns(sevenRows)).toEqual([]);
    });

    it("includes only columns with 2 to 12 distinct values once a table has at least 8 rows", () => {
      const eightRows = makeTableWithRows(
        8,
        (i) => ({
          single: { text: "Same", sortValue: null },
          pair: { text: i % 2 === 0 ? "Brass" : "Copper", sortValue: null },
          twelve: { text: `${i + 1} mm`, sortValue: i + 1 },
          thirteen: { text: `${i + 1} cm`, sortValue: i + 1 },
        }),
        columns,
      );
      expect(
        collectSpecFilterColumns(eightRows).map((col) => ({
          key: col.key,
          count: col.options.length,
        })),
      ).toEqual([
        { key: "pair", count: 2 },
        { key: "twelve", count: 8 },
        { key: "thirteen", count: 8 },
      ]);

      const thirteenRows = makeTableWithRows(
        13,
        (i) => ({
          single: { text: "Same", sortValue: null },
          pair: { text: i % 2 === 0 ? "Brass" : "Copper", sortValue: null },
          twelve: {
            text: `${(i % 12) + 1} mm`,
            sortValue: (i % 12) + 1,
          },
          thirteen: { text: `${i + 1} cm`, sortValue: i + 1 },
        }),
        columns,
      );
      const chipColumns = collectSpecFilterColumns(thirteenRows);
      expect(chipColumns.map((col) => col.key)).toEqual(["pair", "twelve"]);
      expect(chipColumns[1]!.options).toEqual([
        "1 mm",
        "2 mm",
        "3 mm",
        "4 mm",
        "5 mm",
        "6 mm",
        "7 mm",
        "8 mm",
        "9 mm",
        "10 mm",
        "11 mm",
        "12 mm",
      ]);
    });

    it("gives texts for one value one chip, in wearing order, and filters by all of them", () => {
      const sizes = ["L", "MEDIUM", "M", "M", "SM", "S", "S", "15R US"];
      const table = makeTableWithRows(
        sizes.length,
        (i) => ({ size: { text: sizes[i]!, sortValue: null } }),
        [{ key: "size", label: "Size", kind: "text", align: "start" }],
      );
      expect(collectSpecFilterColumns(table)[0]!.options).toEqual([
        "S",
        "M",
        "L",
        "15R US",
      ]);
      expect(
        filterAndSortCatalogTable(table, { size: new Set(["M"]) }, null)
          .matchingRowCount,
      ).toBe(3);
    });
  });

  describe("repeated-size rule", () => {
    it("hides Size when a column repeats Size on every row that has Size", () => {
      const table: CatalogTableSectionOut = finalizeCatalogTableSection({
        id: "fittings",
        title: "Press fittings",
        specColumns: [
          { key: "shape", label: "Shape", kind: "text", align: "start" },
          { key: "pipeSize", label: "Pipe size", kind: "length", align: "end" },
        ],
        rows: [
          makeRow("f1", {
            name: "1/2 in. Elbow",
            size: "1/2 in.",
            specs: {
              shape: { text: "Elbow", sortValue: null },
              pipeSize: { text: "1/2 in.", sortValue: 0.5 },
            },
          }),
          makeRow("f2", {
            name: "3/4 in. Tee",
            size: "3/4 in.",
            specs: {
              shape: { text: "Tee", sortValue: null },
              pipeSize: { text: " 3/4  IN. ", sortValue: 0.75 },
            },
          }),
          makeRow("f3", {
            name: "Unknown size cap",
            size: null,
            specs: {
              shape: { text: "Cap", sortValue: null },
              pipeSize: { text: null, sortValue: null },
            },
          }),
        ],
      });

      const resolved = resolveCatalogColumns(table);
      expect(resolved.showSizeColumn).toBe(false);
      expect(resolved.specColumns.map((col) => col.key)).toEqual([
        "shape",
        "pipeSize",
      ]);
    });

    it("keeps Size and drops a repeating column when Size has extra values the column omits", () => {
      const table: CatalogTableSectionOut = finalizeCatalogTableSection({
        id: "partial",
        title: "Pipe parts",
        specColumns: [
          { key: "pipeSize", label: "Pipe size", kind: "length", align: "end" },
          { key: "material", label: "Material", kind: "text", align: "start" },
        ],
        rows: [
          makeRow("p1", {
            name: "1/2 in. Elbow",
            size: "1/2 in.",
            specs: {
              pipeSize: { text: "1/2 in.", sortValue: 0.5 },
              material: { text: "Copper", sortValue: null },
            },
          }),
          makeRow("p2", {
            name: "3/4 in. Valve",
            size: "3/4 in.",
            specs: {
              pipeSize: { text: null, sortValue: null },
              material: { text: "Brass", sortValue: null },
            },
          }),
        ],
      });

      const resolved = resolveCatalogColumns(table);
      expect(resolved.showSizeColumn).toBe(true);
      expect(resolved.specColumns.map((col) => col.key)).toEqual(["material"]);
    });

    it("keeps both Size and a column when the column carries values different from Size", () => {
      const resolved = resolveCatalogColumns(sampleTable);
      expect(resolved.showSizeColumn).toBe(true);
      expect(resolved.specColumns.map((col) => col.key)).toEqual([
        "thread",
        "length",
        "finish",
      ]);
    });

    it("drops generic Size when the table has its own size column or no row has a size", () => {
      const own: CatalogTableSectionOut = finalizeCatalogTableSection({
        id: "shoes",
        title: "Shoes",
        specColumns: [
          { key: "size", label: "Size", kind: "text", align: "start" },
        ],
        rows: [
          makeRow("s1", {
            name: "Runner 10.5",
            size: "10.5",
            specs: { size: { text: "10.5", sortValue: null } },
          }),
          makeRow("s2", {
            name: "Runner 9",
            size: null,
            specs: { size: { text: "9", sortValue: null } },
          }),
        ],
      });
      expect(resolveCatalogColumns(own)).toEqual({
        showSizeColumn: false,
        specColumns: own.specColumns,
      });
      expect(
        filterAndSortCatalogTable(
          own,
          {},
          { key: "spec:size", direction: "asc" },
        ).entries.map((entry) => entry.kind === "row" && entry.row.name),
      ).toEqual(["Runner 9", "Runner 10.5"]);
      expect(
        resolveCatalogColumns(
          finalizeCatalogTableSection({
            id: own.id,
            title: own.title,
            specColumns: [],
            rows: own.rows.map((row) => ({ ...row, size: null })),
          }),
        ).showSizeColumn,
      ).toBe(false);
    });

    it("keeps at most one column when two columns both repeat Size", () => {
      const table: CatalogTableSectionOut = finalizeCatalogTableSection({
        id: "double",
        title: "Tubes",
        specColumns: [
          { key: "diameter", label: "Diameter", kind: "length", align: "end" },
          { key: "nominal", label: "Nominal", kind: "length", align: "end" },
        ],
        rows: [
          makeRow("d1", {
            name: "1/2 in. Tube",
            size: "1/2 in.",
            specs: {
              diameter: { text: "1/2 in.", sortValue: 0.5 },
              nominal: { text: "1/2 in.", sortValue: 0.5 },
            },
          }),
        ],
      });

      const resolved = resolveCatalogColumns(table);
      expect(resolved.showSizeColumn).toBe(false);
      expect(resolved.specColumns.map((col) => col.key)).toEqual(["diameter"]);
    });
  });

  it("filters with OR within one column and AND across columns, emitting group bands only for 2+ matching rows", () => {
    let filters: CatalogFilterState = {};
    filters = toggleCatalogFilter(filters, "thread", "#4-40");
    filters = toggleCatalogFilter(filters, "thread", "#8-32");
    expect(countActiveFilters(filters)).toBe(2);

    const orResult = filterAndSortCatalogTable(sampleTable, filters, null);
    expect(orResult.totalRowCount).toBe(4);
    expect(orResult.matchingRowCount).toBe(3);
    expect(orResult.entries.filter((entry) => entry.kind === "group")).toEqual([
      { kind: "group", id: "grp-flat", title: "Flat head screws", rowCount: 2 },
    ]);
    expect(rowIds(orResult.entries)).toEqual([
      testShortcode("product", "screw-1"),
      testShortcode("product", "screw-2"),
      testShortcode("product", "screw-4"),
    ]);

    filters = toggleCatalogFilter(filters, "length", "1 in.");
    const andResult = filterAndSortCatalogTable(sampleTable, filters, null);
    expect(andResult.matchingRowCount).toBe(1);
    expect(andResult.entries.filter((entry) => entry.kind === "group")).toEqual(
      [],
    );
    expect(rowIds(andResult.entries)).toEqual([
      testShortcode("product", "screw-1"),
    ]);
  });

  it("marks group members, final members, and group-to-ungrouped boundaries in the model and flattens them when sorted", () => {
    const result = filterAndSortCatalogTable(sampleTable, {}, null);
    const rowFlags = result.entries.flatMap((entry) =>
      entry.kind === "row"
        ? [
            {
              id: entry.row.id,
              inGroup: entry.inGroup,
              isLastInGroup: entry.isLastInGroup,
              groupEndsBeforeUngrouped: entry.groupEndsBeforeUngrouped,
            },
          ]
        : [],
    );

    expect(rowFlags).toEqual([
      {
        id: testShortcode("product", "screw-1"),
        inGroup: true,
        isLastInGroup: false,
        groupEndsBeforeUngrouped: false,
      },
      {
        id: testShortcode("product", "screw-2"),
        inGroup: true,
        isLastInGroup: false,
        groupEndsBeforeUngrouped: false,
      },
      {
        id: testShortcode("product", "screw-3"),
        inGroup: true,
        isLastInGroup: true,
        groupEndsBeforeUngrouped: true,
      },
      {
        id: testShortcode("product", "screw-4"),
        inGroup: false,
        isLastInGroup: false,
        groupEndsBeforeUngrouped: false,
      },
    ]);

    const sorted = filterAndSortCatalogTable(
      sampleTable,
      {},
      {
        key: "name",
        direction: "asc",
      },
    );
    expect(
      sorted.entries.every(
        (entry) =>
          entry.kind === "row" &&
          !entry.inGroup &&
          !entry.isLastInGroup &&
          !entry.groupEndsBeforeUngrouped,
      ),
    ).toBe(true);
  });

  it("hides the Other heading only when Other is the sole table", () => {
    const otherSection: CatalogTableSectionOut = finalizeCatalogTableSection({
      id: "other",
      title: "Other",
      specColumns: [],
      rows: [sampleTable.rows[0]!],
    });
    expect(shouldHideCatalogTableHeading([otherSection], otherSection)).toBe(
      true,
    );
    expect(
      shouldHideCatalogTableHeading([sampleTable, otherSection], otherSection),
    ).toBe(false);
    expect(shouldHideCatalogTableHeading([sampleTable], sampleTable)).toBe(
      false,
    );
  });

  it("sorts numerically by sortValue and keeps empty cells last in both directions", () => {
    const threadAsc = toggleCatalogSort(null, specSortKey("thread"));
    const ascResult = filterAndSortCatalogTable(sampleTable, {}, threadAsc);
    expect(rowIds(ascResult.entries)).toEqual([
      testShortcode("product", "screw-2"),
      testShortcode("product", "screw-1"),
      testShortcode("product", "screw-4"),
      testShortcode("product", "screw-3"),
    ]);

    const threadDesc = toggleCatalogSort(threadAsc, specSortKey("thread"));
    const descResult = filterAndSortCatalogTable(sampleTable, {}, threadDesc);
    expect(rowIds(descResult.entries)[0]).toBe(
      testShortcode("product", "screw-3"),
    );
    expect(toggleCatalogSort(threadDesc, specSortKey("thread"))).toBeNull();

    const priceAsc = filterAndSortCatalogTable(
      sampleTable,
      {},
      {
        key: "lastPrice",
        direction: "asc",
      },
    );
    expect(rowIds(priceAsc.entries)).toEqual([
      testShortcode("product", "screw-2"),
      testShortcode("product", "screw-4"),
      testShortcode("product", "screw-1"),
      testShortcode("product", "screw-3"),
    ]);

    const priceDesc = filterAndSortCatalogTable(
      sampleTable,
      {},
      {
        key: "lastPrice",
        direction: "desc",
      },
    );
    expect(rowIds(priceDesc.entries)).toEqual([
      testShortcode("product", "screw-1"),
      testShortcode("product", "screw-4"),
      testShortcode("product", "screw-2"),
      testShortcode("product", "screw-3"),
    ]);
  });
});
