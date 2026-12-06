import type { ConnectedRecordsOutput } from "@cubby/schemas/connected-records";
import { describe, expect, it } from "vitest";

import { buildProductStockSummaryBlocks } from "./summary";

function locationRecords(
  items: { id: string; label: string }[],
  totalCount = items.length,
): ConnectedRecordsOutput {
  return {
    targetEntity: "location",
    totalCount,
    items: items.map(({ id, label }) => ({
      target: { entityKind: "location", entityId: id, label },
      paths: [],
      shortestHops: 1,
    })),
  };
}

describe("buildProductStockSummaryBlocks", () => {
  it("suppresses the standalone primaryPlacement note when Stocked locations already shows that single placement", () => {
    const blocks = buildProductStockSummaryBlocks({
      code: "PRD-2345",
      onHandUnits: 2,
      primaryPlacement: {
        locationId: "LOC-1111",
        path: "Home › Closet",
        onHand: 2,
      },
      locations: locationRecords([{ id: "LOC-1111", label: "Closet" }]),
    });

    expect(
      blocks.some(
        (block) => block.kind === "note" && block.text === "Home › Closet",
      ),
    ).toBe(false);
    expect(
      blocks.some(
        (block) =>
          block.kind === "records" && block.title === "Stocked locations",
      ),
    ).toBe(true);
  });

  it("preserves the primaryPlacement note when the product is stocked in multiple locations", () => {
    const blocks = buildProductStockSummaryBlocks({
      code: "PRD-2345",
      onHandUnits: 4,
      primaryPlacement: {
        locationId: "LOC-1111",
        path: "Home › Closet",
        onHand: 3,
      },
      locations: locationRecords([
        { id: "LOC-1111", label: "Closet" },
        { id: "LOC-2222", label: "Garage" },
      ]),
    });

    expect(blocks[0]).toEqual({ kind: "note", text: "Home › Closet" });
  });

  it("preserves the primaryPlacement note when it differs from the connected location", () => {
    const blocks = buildProductStockSummaryBlocks({
      code: "PRD-2345",
      onHandUnits: 1,
      primaryPlacement: {
        locationId: "LOC-1111",
        path: "Home › Closet",
        onHand: 1,
      },
      locations: locationRecords([{ id: "LOC-9999", label: "Garage" }]),
    });

    expect(blocks[0]).toEqual({ kind: "note", text: "Home › Closet" });
  });
});
