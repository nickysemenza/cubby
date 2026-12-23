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
  it("keeps existing tables/columns sticky unless relayout is true and drops forbidden columns", () => {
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
          { key: "size", label: "Size", kind: "text" as const },
          { key: "price", label: "Last Price", kind: "number" as const },
          { key: "length", label: "Renamed", kind: "text" as const },
          { key: "head", label: "Head", kind: "text" as const },
        ],
      },
      {
        title: "Wood screws",
        columns: [{ key: "drive", label: "Drive", kind: "text" as const }],
      },
    ];

    const sticky = mergeCatalogLayout(existing, proposed, false, "Fasteners");
    expect(sticky).toHaveLength(2);
    expect(sticky[0]).toEqual({
      ...existing[0],
      columns: [
        ...existing[0]!.columns,
        { key: "head", label: "Head", kind: "text" },
      ],
    });
    expect(sticky[1]!.title).toBe("Wood screws");

    const rebuilt = mergeCatalogLayout(existing, proposed, true, "Fasteners");
    expect(rebuilt[0]!.id).not.toBe(existing[0]!.id);
    expect(rebuilt[0]!.columns.map((c) => c.key)).toEqual(["length", "head"]);
  });

  it("enforces group cohesion, drops foreign/invented cells, and batches groups together", () => {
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

    const batches = batchCategoryProducts(
      [
        { id: pid(1), name: "A", brandId: null, groupKey: null },
        { id: pid(2), name: "B", brandId: null, groupKey: null },
        { id: pid(3), name: "C 1 in", brandId, groupKey },
        { id: pid(4), name: "C 2 in", brandId, groupKey },
      ],
      3,
    );
    expect(batches[1]!.map((i) => i.id)).toEqual([pid(3), pid(4)]);
  });

  it("parses sortable numbers across kinds, sorts lengths, and derives group titles", () => {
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
