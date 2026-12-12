import type { ConnectedRecordsOutput } from "@cubby/schemas/connected-records";
import { describe, expect, it } from "vite-plus/test";

import { withDigest } from "./digest";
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

  it("suppresses the standalone note when primaryPlacement has a UUID id and leaf label matches full breadcrumb path", () => {
    const blocksFromUuid = buildProductStockSummaryBlocks({
      code: "PRD-9B5T",
      onHandUnits: 1,
      primaryPlacement: {
        locationId: "00000000-0000-4000-8000-000000000042",
        path: "Home › Primary Bedroom › Closet",
        onHand: 1,
      },
      locations: locationRecords([{ id: "LOC-4X8P", label: "Closet" }]),
    });

    expect(
      blocksFromUuid.some(
        (block) =>
          block.kind === "note" &&
          block.text === "Home › Primary Bedroom › Closet",
      ),
    ).toBe(false);

    const blocksWithResolvedShortcode = buildProductStockSummaryBlocks({
      code: "PRD-9B5T",
      onHandUnits: 1,
      primaryPlacement: {
        locationId: "00000000-0000-4000-8000-000000000042",
        path: "Home › Primary Bedroom › Closet",
        onHand: 1,
      },
      primaryLocationShortcode: "LOC-4X8P",
      locations: locationRecords([{ id: "LOC-4X8P", label: "Closet" }]),
    });

    expect(
      blocksWithResolvedShortcode.some(
        (block) =>
          block.kind === "note" &&
          block.text === "Home › Primary Bedroom › Closet",
      ),
    ).toBe(false);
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

describe("withDigest", () => {
  it("omits duplicate context when a note block supplies digest without a figure", () => {
    const digested = withDigest({
      blocks: [
        { kind: "note", text: "Home › Closet" },
        {
          kind: "stats",
          figures: [
            { label: "Estimated units on hand", value: 1, format: "count" },
          ],
        },
      ],
    });

    expect(digested.digest).toBe("Home › Closet");
    expect(digested.figure).toBeUndefined();
    expect(digested.context).toBeUndefined();
  });

  it("strips context equal to digest when no figure is present", () => {
    const digested = withDigest({
      digest: "Home › Closet",
      context: "Home › Closet",
      blocks: [],
    });

    expect(digested.digest).toBe("Home › Closet");
    expect(digested.context).toBeUndefined();
  });
});
