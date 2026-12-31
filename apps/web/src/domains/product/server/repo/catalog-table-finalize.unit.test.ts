import type { CatalogTableSectionOut } from "@cubby/schemas/catalog-table";
import { testShortcode } from "@cubby/schemas/testing";
import { describe, expect, it } from "vite-plus/test";

import { catalogValue } from "~/domains/product/catalog-value";

import {
  finalizeCatalogTableSection,
  type RawCatalogRow,
} from "./catalog-table-finalize";

function makeRow(
  seed: string,
  overrides: Partial<RawCatalogRow> & Pick<RawCatalogRow, "name">,
): RawCatalogRow {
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

describe("finalizeCatalogTableSection", () => {
  it("shows color and finish once, and filters by family in palette order", () => {
    const solid = (
      ...families: NonNullable<RawCatalogRow["color"]>["families"]
    ): RawCatalogRow["color"] => ({
      name: families.join(" / "),
      families,
      pattern: "solid",
      hexes: [],
      from: "family",
    });
    const column = (label: string) => ({
      key: label.toLowerCase(),
      label,
      kind: "text" as const,
      align: "start" as const,
    });
    const table = (
      colors: readonly RawCatalogRow["color"][],
      labels: readonly string[] = [],
    ) =>
      finalizeCatalogTableSection({
        id: "paint",
        title: "Paint",
        specColumns: labels.map(column),
        rows: colors.map((color, index) =>
          makeRow(`paint-${index}`, {
            name: `Paint ${index}`,
            size: null,
            color,
            finish: index < 2 ? "Matte" : null,
          }),
        ),
      });
    const eight = [
      solid("Blue"),
      solid("Gold", "Black"),
      solid("Blue"),
      ...Array.from({ length: 5 }, () => null),
    ];

    const built = table(eight, ["Colour", "Trim color"]);
    expect(built).toMatchObject({
      showColorColumn: true,
      showFinishColumn: true,
      specColumns: [{ label: "Trim color" }],
      colorFilter: [
        { family: "Black", hex: "#242428" },
        { family: "Blue", hex: "#4779AB" },
        { family: "Gold", hex: "#B69542" },
      ],
    });
    expect(table(eight.slice(0, 7)).colorFilter).toEqual([]);
    expect(table(eight, ["Finish"])).toMatchObject({
      showFinishColumn: false,
      specColumns: [{ label: "Finish" }],
    });
    // One colored row keeps the table's own column and adds none.
    expect(table([solid("Blue"), null], ["Color"])).toMatchObject({
      showColorColumn: false,
      specColumns: [{ label: "Color" }],
    });
  });

  it("leaves ambiguous or inconsistent values as stated", () => {
    expect(catalogValue("lean_fat_ratio", "82% Lean/20% Fat")).toBe(
      "82% Lean/20% Fat",
    );
    expect(catalogValue("lean_fat_ratio", "105% Lean")).toBe("105% Lean");
    expect(catalogValue("meat_type", "Ground Bison and Pork")).toBe(
      "Ground Bison and Pork",
    );
    expect(catalogValue("cut", "Ground Bison")).toBe("Ground Bison");
  });

  it("keeps source spec text and shares canonical options within the matching key", () => {
    const ratios = [
      "82/18",
      "82% Lean",
      "82% Lean 18% Fat",
      "82% Lean/18% Fat",
      "82% Lean, 18% Fat",
      "82% Lean - 18% Fat",
      "91/9",
      "91% lean",
      "91% lean / 9% fat",
      "91% lean 9% fat",
      "91% lean – 9% fat",
      "91% lean — 9% fat",
    ];
    const columns: CatalogTableSectionOut["specColumns"] = [
      {
        key: "lean_fat_ratio",
        label: "Lean/fat",
        kind: "text",
        align: "start",
      },
      { key: "meat_type", label: "Meat type", kind: "text", align: "start" },
      { key: "other", label: "Other", kind: "text", align: "start" },
    ];
    const specs = (i: number) => ({
      lean_fat_ratio: { text: ratios[i]!, sortValue: null },
      meat_type: {
        text: ["Ground Bison", "bison", "Ground Turkey", "TURKEY"][i % 4]!,
        sortValue: null,
      },
      other: { text: ratios[i]!, sortValue: null },
    });
    const table = makeTableWithRows(ratios.length, specs, columns);
    expect(table.filterColumns.map(({ options }) => options)).toEqual([
      ["82/18", "91/9"],
      ["Bison", "Turkey"],
      expect.arrayContaining(ratios),
    ]);
    expect(table.rows.map(({ specs }) => specs.lean_fat_ratio?.text)).toEqual(
      ratios,
    );
    const small = makeTableWithRows(2, specs, columns);
    expect(small.filterColumns).toEqual([]);
    expect(small.rows[1]?.specs).toMatchObject({
      lean_fat_ratio: { text: "82% Lean", filterOption: "82/18" },
      meat_type: { text: "bison", filterOption: "Bison" },
      other: { text: "82% Lean", filterOption: null },
    });
  });

  it("orders apparel sizes in wearing order in sizeFilter without affecting model chips", () => {
    const table = makeTableWithRows(
      9,
      (i) => {
        const cell = { text: ["S", "Small", "M"][i % 3]!, sortValue: null };
        return { size: cell, model: cell };
      },
      [
        { key: "model", label: "Model", kind: "text", align: "start" },
        { key: "size", label: "Size", kind: "text", align: "start" },
      ],
    );
    expect(
      table.filterColumns.find(({ key }) => key === "model")?.options,
    ).toEqual(["M", "S", "Small"]);
    expect(
      table.filterColumns.find(({ key }) => key === "size"),
    ).toBeUndefined();
    expect(table.sizeFilter).toEqual(["S", "Small", "M"]);
  });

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
      expect(sevenRows.filterColumns).toEqual([]);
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
        eightRows.filterColumns.map((col) => ({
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
      expect(thirteenRows.filterColumns.map((col) => col.key)).toEqual([
        "pair",
        "twelve",
      ]);
      expect(thirteenRows.filterColumns[1]!.options).toEqual([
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

    it("gives equal numeric spec values one chip and keeps exact size labels in wearing order", () => {
      const lengths = [
        '1"',
        "1 in",
        "1 in",
        '2"',
        "2 in",
        "2 in",
        '3"',
        "3 in",
      ];
      const numericTable = makeTableWithRows(
        lengths.length,
        (i) => ({
          length: {
            text: lengths[i]!,
            sortValue: i < 3 ? 25.4 : i < 6 ? 50.8 : 76.2,
          },
        }),
        [{ key: "length", label: "Length", kind: "length", align: "end" }],
      );
      expect(numericTable.filterColumns[0]!.options).toEqual([
        "1 in",
        "2 in",
        '3"',
      ]);
      expect(
        numericTable.rows.filter(
          (row) => row.specs.length?.filterOption === "1 in",
        ),
      ).toHaveLength(3);

      const sizes = ["L", "MEDIUM", "M", "m", "SM", "S", "s", "15R US"];
      const sizeTable = makeTableWithRows(
        sizes.length,
        (i) => ({ size: { text: sizes[i]!, sortValue: null } }),
        [{ key: "size", label: "Size", kind: "text", align: "start" }],
      );
      expect(sizeTable.filterColumns).toEqual([]);
      expect(sizeTable.sizeFilter).toEqual([
        "S",
        "SM",
        "M",
        "MEDIUM",
        "L",
        "15R US",
      ]);
    });
  });

  describe("repeated-size rule", () => {
    it("hides Size when a column repeats Size on every row that has Size", () => {
      const table = finalizeCatalogTableSection({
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

      expect(table.showSizeColumn).toBe(false);
      expect(table.specColumns.map((col) => col.key)).toEqual([
        "shape",
        "pipeSize",
      ]);
    });

    it("keeps Size and drops a repeating column when Size has extra values the column omits", () => {
      const table = finalizeCatalogTableSection({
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

      expect(table.showSizeColumn).toBe(true);
      expect(table.specColumns.map((col) => col.key)).toEqual(["material"]);
    });

    it("drops generic Size when the table has its own size column or no row has a size", () => {
      const own = finalizeCatalogTableSection({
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
      expect(own.showSizeColumn).toBe(false);
      expect(own.specColumns.map((col) => col.key)).toEqual(["size"]);

      const noSize = finalizeCatalogTableSection({
        id: own.id,
        title: own.title,
        specColumns: [],
        rows: own.rows.map((row) => ({ ...row, size: null })),
      });
      expect(noSize.showSizeColumn).toBe(false);
    });

    it("keeps at most one column when two columns both repeat Size", () => {
      const table = finalizeCatalogTableSection({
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

      expect(table.showSizeColumn).toBe(false);
      expect(table.specColumns.map((col) => col.key)).toEqual(["diameter"]);
    });

    it("builds an exact-label sizeFilter without merging US 8, UK 8, and US W 8 or duplicating a Size spec filter", () => {
      const labels = [
        "US 10",
        "US 8",
        "UK 8",
        "US W 8",
        "IT 38",
        "US 7.5",
        "EU 38/39",
        "M",
        "XS",
        "US 9.5",
        "US 9",
        "US 11",
        "US 12",
      ];
      const builtIn = finalizeCatalogTableSection({
        id: "footwear",
        title: "Footwear",
        specColumns: [],
        rows: labels.map((label, index) =>
          makeRow(`shoe-${index}`, {
            name: `Synthetic Shoe ${index}`,
            size: label,
            sizeSortValue: null,
          }),
        ),
      });
      expect(builtIn.showSizeColumn).toBe(true);
      expect(builtIn.sizeFilter).toHaveLength(13);
      expect(builtIn.sizeFilter).toEqual([
        "XS",
        "M",
        "US 7.5",
        "US 8",
        "US 9",
        "US 9.5",
        "US 10",
        "US 11",
        "US 12",
        "US W 8",
        "EU 38/39",
        "IT 38",
        "UK 8",
      ]);

      // When a table declares its own Size spec column, exact-label `sizeFilter`
      // owns Size filtering and `filterColumns` does not emit a duplicate Size row.
      const ownSize = finalizeCatalogTableSection({
        id: "footwear-own",
        title: "Footwear",
        specColumns: [
          { key: "size", label: "Size", kind: "text", align: "start" },
        ],
        rows: labels.slice(0, 8).map((label, index) =>
          makeRow(`shoe-own-${index}`, {
            name: `Synthetic Shoe ${index}`,
            size: null,
            specs: { size: { text: label, sortValue: 8 } },
          }),
        ),
      });
      expect(ownSize.showSizeColumn).toBe(false);
      expect(ownSize.filterColumns.map((col) => col.key)).toEqual([]);
      expect(ownSize.sizeFilter).toContain("US 8");
      expect(ownSize.sizeFilter).toContain("UK 8");
      expect(ownSize.sizeFilter).toContain("US W 8");
    });
  });
});
