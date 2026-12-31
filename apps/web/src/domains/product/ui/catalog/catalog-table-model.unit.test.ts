import type {
  CatalogRowOut,
  CatalogTableSectionOut,
} from "@cubby/schemas/catalog-table";
import { testShortcode } from "@cubby/schemas/testing";
import { describe, expect, it } from "vite-plus/test";

import {
  COLOR_FILTER_KEY,
  allotCatalogRows,
  analyzeProductCatalogSearch,
  canGroupByColor,
  type CatalogFilterState,
  type CatalogSortState,
  countActiveFilters,
  filterAndSortCatalogTable,
  firstCatalogRows,
  shouldHideCatalogTableHeading,
  specSortKey,
  toggleCatalogFilter,
  toggleCatalogSort,
} from "./catalog-table-model";

it("tells Catalog users when multiple category filters cannot be applied", () => {
  const first = testShortcode("productCategory", "catalog-first");
  const second = testShortcode("productCategory", "catalog-second");
  const filters = [
    { columnId: "categoryId", urlKey: "category", kind: "idMulti" },
  ] as const;
  expect(
    analyzeProductCatalogSearch({ category: `${first},${second}` }, filters),
  ).toEqual({
    singleCategoryId: null,
    hasOtherFilters: true,
    clearOtherFiltersPatch: {
      category: undefined,
      searchQuery: undefined,
      view: "catalog",
    },
  });
});

function makeRow(
  seed: string,
  overrides: Partial<CatalogRowOut> & Pick<CatalogRowOut, "name">,
): CatalogRowOut {
  return {
    id: testShortcode("product", seed),
    brand: "Cedar",
    color: null,
    finish: null,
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

const sampleTable: CatalogTableSectionOut = {
  id: "fasteners",
  title: "Machine screws",
  showSizeColumn: true,
  showColorColumn: false,
  showFinishColumn: false,
  colorFilter: [],
  sizeFilter: [],
  specColumns: [
    { key: "thread", label: "Thread", kind: "text", align: "start" },
    { key: "length", label: "Length", kind: "length", align: "end" },
    { key: "finish", label: "Finish", kind: "text", align: "start" },
  ],
  filterColumns: [],
  rows: [
    makeRow("screw-1", {
      name: "Flat screw #8 x 1 in.",
      brand: "Cedar",
      size: "100 ct",
      lastPrice: 8.5,
      group: { id: "grp-flat", title: "Flat head screws" },
      specs: {
        thread: { text: "#8-32", sortValue: 8, filterOption: "#8-32" },
        length: { text: "1 in.", sortValue: 1, filterOption: "1 in." },
        finish: { text: "Plain", sortValue: null, filterOption: "Plain" },
      },
    }),
    makeRow("screw-2", {
      name: "Flat screw #4 x 1/2 in.",
      brand: null,
      size: "100 ct",
      lastPrice: 4.25,
      group: { id: "grp-flat", title: "Flat head screws" },
      specs: {
        thread: { text: "#4-40", sortValue: 4, filterOption: "#4-40" },
        length: { text: "1/2 in.", sortValue: 0.5, filterOption: "1/2 in." },
        finish: { text: null, sortValue: null, filterOption: null },
      },
    }),
    makeRow("screw-3", {
      name: "Flat screw #10 x 3/4 in.",
      brand: "Alder",
      size: "50 ct",
      lastPrice: null,
      group: { id: "grp-flat", title: "Flat head screws" },
      specs: {
        thread: { text: "#10-24", sortValue: 10, filterOption: "#10-24" },
        length: { text: "3/4 in.", sortValue: 0.75, filterOption: "3/4 in." },
        finish: { text: "Oxide", sortValue: null, filterOption: "Oxide" },
      },
    }),
    makeRow("screw-4", {
      name: "Pan screw #8 x 1/2 in.",
      brand: "Cedar",
      size: "100 ct",
      lastPrice: 6.1,
      group: null,
      specs: {
        thread: { text: "#8-32", sortValue: 8, filterOption: "#8-32" },
        length: { text: "1/2 in.", sortValue: 0.5, filterOption: "1/2 in." },
        finish: { text: "Plain", sortValue: null, filterOption: "Plain" },
      },
    }),
  ],
};

it("sorts and filters specs by the server's canonical option", () => {
  const rows = [
    makeRow("ground-bison", {
      name: "Ground bison",
      specs: {
        meat_type: {
          text: "Ground Bison",
          filterOption: "Bison",
          sortValue: null,
        },
      },
    }),
    makeRow("chicken", {
      name: "Chicken",
      specs: {
        meat_type: {
          text: "Chicken",
          filterOption: "Chicken",
          sortValue: null,
        },
      },
    }),
    makeRow("bison", {
      name: "Bison",
      specs: {
        meat_type: { text: "Bison", filterOption: "Bison", sortValue: null },
      },
    }),
  ];
  const table = { ...sampleTable, rows, filterColumns: [] };
  const sort = { key: specSortKey("meat_type"), direction: "asc" } as const;
  expect(rowIds(filterAndSortCatalogTable(table, {}, sort).entries)).toEqual([
    rows[0]!.id,
    rows[2]!.id,
    rows[1]!.id,
  ]);
  expect(
    rowIds(
      filterAndSortCatalogTable(table, { meat_type: new Set(["Bison"]) }, sort)
        .entries,
    ),
  ).toEqual([rows[0]!.id, rows[2]!.id]);
});

describe("catalog-table-model", () => {
  it("filters merged filterOption variants under their canonical server option", () => {
    const sizedTable: CatalogTableSectionOut = {
      id: "shirts",
      title: "Shirts",
      showSizeColumn: false,
      showColorColumn: false,
      showFinishColumn: false,
      colorFilter: [],
      sizeFilter: [],
      specColumns: [
        { key: "size", label: "Size", kind: "text", align: "start" },
      ],
      filterColumns: [{ key: "size", label: "Size", options: ["S", "M", "L"] }],
      rows: [
        makeRow("sz-1", {
          name: "Shirt Medium",
          specs: { size: { text: "MEDIUM", sortValue: -6, filterOption: "M" } },
        }),
        makeRow("sz-2", {
          name: "Shirt M",
          specs: { size: { text: "M", sortValue: -6, filterOption: "M" } },
        }),
        makeRow("sz-3", {
          name: "Shirt Large",
          specs: { size: { text: "L", sortValue: -5, filterOption: "L" } },
        }),
      ],
    };

    expect(
      filterAndSortCatalogTable(sizedTable, { size: new Set(["M"]) }, null)
        .matchingRowCount,
    ).toBe(2);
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
    const otherSection: CatalogTableSectionOut = {
      id: "other",
      title: "Other",
      showSizeColumn: true,
      showColorColumn: false,
      showFinishColumn: false,
      colorFilter: [],
      sizeFilter: [],
      specColumns: [],
      filterColumns: [],
      rows: [sampleTable.rows[0]!],
    };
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

describe("catalog preview", () => {
  const table = (id: string, count: number): CatalogTableSectionOut => ({
    ...sampleTable,
    id,
    rows: Array.from({ length: count }, (_, index) =>
      makeRow(`${id}-${index}`, { name: `${id} ${index}` }),
    ),
  });

  it("starts the first table and shows later ones whole or folded", () => {
    const allot = (...counts: number[]) =>
      allotCatalogRows(
        counts.map((count, index) => table(`t${index}`, count)),
        12,
      );
    expect(allot(20, 2)).toEqual([12, 0]);
    expect(allot(8, 3, 3)).toEqual([8, 3, 0]);
    // Once one folds, the rest do too, so the page keeps table order.
    expect(allot(8, 9, 2)).toEqual([8, 0, 0]);
  });

  it("never ends a preview on an empty group heading", () => {
    const { entries } = filterAndSortCatalogTable(table("t", 5), {}, null);
    expect(firstCatalogRows(entries, 3)).toHaveLength(3);
    expect(firstCatalogRows(entries, 9)).toEqual(entries);
    const heading = { kind: "group" } as (typeof entries)[number];
    const grouped = [...entries.slice(0, 2), heading, ...entries.slice(2)];
    expect(firstCatalogRows(grouped, 2)).toEqual(entries.slice(0, 2));
  });
});

describe("color", () => {
  const painted = (
    seed: string,
    families: NonNullable<CatalogRowOut["color"]>["families"],
    name = families.join(" / "),
  ) =>
    makeRow(seed, {
      name: seed,
      group: { id: "grp", title: "Paint" },
      color: { name, families, pattern: "solid", hexes: [], from: "word" },
    });
  const table: CatalogTableSectionOut = {
    ...sampleTable,
    showColorColumn: true,
    rows: [
      painted("gold-black", ["Gold", "Black"]),
      painted("sky", ["Blue"], "Sky"),
      painted("unnamed", [], "Playa"),
      makeRow("plain", { name: "plain" }),
      painted("harbor", ["Blue"], "Harbor"),
      painted("black", ["Black"]),
    ],
  };
  const read = (...args: [CatalogFilterState, CatalogSortState?, boolean?]) =>
    filterAndSortCatalogTable(
      table,
      args[0],
      args[1] ?? null,
      args[2],
    ).entries.map((entry) =>
      entry.kind === "group"
        ? `${entry.title} ${entry.rowCount}`
        : entry.row.name,
    );

  it("matches either family, sorts in palette order and bands by the first", () => {
    expect(read({ [COLOR_FILTER_KEY]: new Set(["Black"]) })).toEqual([
      "Paint 2",
      "gold-black",
      "black",
    ]);
    expect(read({}, { key: "color", direction: "asc" })).toEqual([
      "black",
      "harbor",
      "sky",
      "gold-black",
      "unnamed",
      "plain",
    ]);
    expect(read({}, { key: "name", direction: "asc" }, true)).toEqual([
      "Black 1",
      "black",
      "Blue 2",
      "harbor",
      "sky",
      "Gold 1",
      "gold-black",
      "Other 2",
      "plain",
      "unnamed",
    ]);
  });

  it("offers grouping only when bands would hold more than one row", () => {
    expect(canGroupByColor(table)).toBe(true);
    expect(canGroupByColor({ ...table, rows: table.rows.slice(0, 2) })).toBe(
      false,
    );
    expect(canGroupByColor({ ...table, showColorColumn: false })).toBe(false);
  });
});
