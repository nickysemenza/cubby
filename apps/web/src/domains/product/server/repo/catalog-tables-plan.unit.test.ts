import { parseEntityId } from "@cubby/schemas/identifiers";
import { describe, expect, it } from "vite-plus/test";

import {
  batchCategoryProducts,
  enforceGroupTableCohesion,
  groupDisplayTitle,
  mergeCatalogLayout,
  type PlannedCatalogTable,
} from "./catalog-tables-plan";
import {
  parseSortableNumber,
  sortProductGroupMembers,
  verifiedColumns,
} from "./product-group-facts";

const pid = (n: number) =>
  parseEntityId(
    "product",
    `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
  );
const vid = (n: number) =>
  parseEntityId(
    "vendor",
    `00000000-0000-4000-9000-${String(n).padStart(12, "0")}`,
  );

describe("catalog-tables-plan", () => {
  it("keeps tables sticky unless relayout is true and drops forbidden or duplicate-label columns", () => {
    const existing: PlannedCatalogTable[] = [
      {
        id: "11111111-1111-4111-8111-111111111111",
        title: "Machine screws",
        position: 0,
        columns: [
          { key: "thread", label: "Thread", kind: "text" },
          { key: "length", label: "Length", kind: "length" },
        ],
      },
    ];
    const proposed = [
      {
        title: "Machine Screws",
        columns: [
          { key: "brand", label: "Brand", kind: "text" as const },
          { key: "shoe_size", label: "Size", kind: "text" as const },
          { key: "price", label: "Last Price", kind: "number" as const },
          { key: "screw_len", label: "Length!", kind: "length" as const },
          { key: "head", label: "Head Style", kind: "text" as const },
          { key: "head_type", label: "head style ", kind: "text" as const },
        ],
      },
      {
        title: "Wood screws",
        columns: [{ key: "drive", label: "Drive", kind: "text" as const }],
      },
    ];

    const sticky = mergeCatalogLayout(existing, proposed);
    expect(sticky).toHaveLength(2);
    expect(sticky[0]).toEqual({
      ...existing[0],
      columns: [
        ...existing[0]!.columns,
        { key: "size", label: "Size", kind: "text" },
        { key: "head", label: "Head Style", kind: "text" },
      ],
    });
    expect(sticky[1]!.title).toBe("Wood screws");

    const rebuilt = mergeCatalogLayout([], proposed);
    expect(rebuilt[0]!.id).not.toBe(existing[0]!.id);
    expect(rebuilt[0]!.columns.map((c) => c.key)).toEqual([
      "size",
      "screw_len",
      "head",
    ]);
    expect(mergeCatalogLayout([], [{ title: " ", columns: [] }])).toEqual([]);
  });

  it("enforces group cohesion, drops foreign/invented cells, and splits groups over 24", () => {
    const tables: PlannedCatalogTable[] = [
      {
        id: "t1",
        title: "Machine screws",
        position: 0,
        columns: [
          { key: "length", label: "Length", kind: "length" },
          { key: "material", label: "Material", kind: "text" },
        ],
      },
      {
        id: "t2",
        title: "Wood screws",
        position: 1,
        columns: [{ key: "drive", label: "Drive", kind: "text" }],
      },
    ];
    const brandId = vid(1);
    const groupKey = "22222222-2222-4222-8222-222222222222";
    const placements = enforceGroupTableCohesion(
      [
        {
          row: {
            id: pid(1),
            name: "Pan screw 1 in Steel",
            size: "1 in",
            color: null,
            brandId,
            groupKey,
          },
          tableId: "t1",
          proposedCells: { length: "1 in", material: "Brass" },
          answerHash: "a",
        },
        {
          row: {
            id: pid(2),
            name: "Pan screw 2 in Steel",
            size: "2 in",
            color: null,
            brandId,
            groupKey,
          },
          tableId: "t2",
          proposedCells: { length: "2 in", material: "Steel", drive: "Torx" },
          answerHash: "a",
        },
      ],
      tables,
    );
    expect(placements.map((p) => p.tableId)).toEqual(["t1", "t1"]);
    expect(placements[0]!.cells).toEqual({
      length: { value: "1 in", from: "name" },
    });
    expect(placements[1]!.cells).toEqual({
      length: { value: "2 in", from: "name" },
      material: { value: "Steel", from: "name" },
    });

    // Small group stays together across boundary; group > 24 splits into chunks of 24.
    const smallBatches = batchCategoryProducts(
      [
        { id: pid(1), name: "A", brandId: null, groupKey: null },
        { id: pid(2), name: "B", brandId: null, groupKey: null },
        { id: pid(3), name: "C 1 in", brandId, groupKey },
        { id: pid(4), name: "C 2 in", brandId, groupKey },
      ],
      3,
    );
    expect(smallBatches[1]!.map((i) => i.id)).toEqual([pid(3), pid(4)]);

    const hugeGroup = Array.from({ length: 30 }, (_, i) => ({
      id: pid(100 + i),
      name: `Bolt ${i}`,
      brandId,
      groupKey,
    }));
    expect(batchCategoryProducts(hugeGroup, 24).map((b) => b.length)).toEqual([
      24, 6,
    ]);
  });

  it("normalizes unicode fractions on boundary checks, parses metric M-sizes, and sorts lengths", () => {
    // I: "Screw ½ in" must not verify "2 in" (U+2044 normalized to "/")
    expect(
      verifiedColumns(
        { name: "Screw ½ in", size: null, color: null },
        ["bad", "goodFrac", "goodAscii"],
        { bad: "2 in", goodFrac: "½ in", goodAscii: "1/2 in" },
      ),
    ).toEqual({
      goodFrac: { value: "½ in", from: "name" },
      goodAscii: { value: "1/2 in", from: "name" },
    });

    // A mixed fraction is neither its digits run together nor its fraction part.
    for (const name of ["Screw 1½ in", "Screw 1 1/2 in", "Screw 1-1/2 in"])
      expect(
        verifiedColumns({ name, size: null, color: null }, ["run", "part"], {
          run: "11/2 in",
          part: "1/2 in",
        }),
      ).toEqual({});
    expect(
      verifiedColumns(
        { name: "Screw #8-32 1/2 in", size: null, color: null },
        ["length"],
        { length: "1/2 in" },
      ),
    ).toEqual({ length: { value: "1/2 in", from: "name" } });
    expect(parseSortableNumber("1½ in", "number")).toBe(1.5);

    // J: M8, M10, M12, M20 sort numerically; never match inside a number or non-M code
    expect(
      ["M20", "M8", "M12", "M10"].map((v) => parseSortableNumber(v, "number")),
    ).toEqual([20, 8, 12, 10]);
    expect(parseSortableNumber("M10x25", "number")).toBe(10);
    expect(parseSortableNumber("B12", "number")).toBeNull();
    expect(parseSortableNumber("120 / 240 V", "number")).toBe(120);
    expect(parseSortableNumber("1/2 in", "length")).toBeCloseTo(12.7);
    expect(parseSortableNumber("1-1/2 in", "length")).toBeCloseTo(38.1);
    expect(parseSortableNumber("25 mm", "length")).toBe(25);
    expect(parseSortableNumber("1 lb", "mass")).toBeGreaterThan(
      parseSortableNumber("8 oz", "mass")!,
    );
    expect(parseSortableNumber("1 L", "volume")).toBeGreaterThan(
      parseSortableNumber("500 ml", "volume")!,
    );
    expect(parseSortableNumber("1 pack", "count")).toBe(1);
    expect(parseSortableNumber("#10-24", "number")).toBe(10);
    expect(parseSortableNumber("Stainless", "text")).toBeNull();

    const sorted = sortProductGroupMembers([
      { id: "3", name: "Bolt 2 in", size: "2 in", color: null, facts: {} },
      { id: "1", name: "Bolt 1/2 in", size: "1/2 in", color: null, facts: {} },
      {
        id: "2",
        name: "Bolt 1-1/2 in",
        size: "1-1/2 in",
        color: null,
        facts: {},
      },
    ]);
    expect(sorted.map((s) => s.size)).toEqual(["1/2 in", "1-1/2 in", "2 in"]);
    expect(
      groupDisplayTitle([
        { name: "Widget Bolt - 1 in" },
        { name: "Widget Bolt - 2 in" },
      ]),
    ).toBe("Widget Bolt");
  });
});
