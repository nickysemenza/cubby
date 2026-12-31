import { describe, expect, it } from "vite-plus/test";

import { withDigest } from "./digest";
import { buildProductStockSummaryBlocks } from "./summary";

describe("buildProductStockSummaryBlocks", () => {
  it("leads with the count and lists every stocked place as a record", () => {
    const blocks = buildProductStockSummaryBlocks({
      code: "PRD-2345",
      onHandUnits: 1,
      onHandUnitsLabel: "1",
      locations: [
        {
          id: "LOC-2345",
          name: "Closet",
          imageUrl: "https://example.org/closet.jpg",
          within: "Home › Bedroom",
          locationCount: 1,
        },
      ],
    });

    expect(blocks[0]).toMatchObject({ kind: "stats", figures: [{ value: 1 }] });
    expect(blocks[1]).toMatchObject({
      kind: "records",
      totalCount: 1,
      rows: [
        {
          entity: "location",
          id: "LOC-2345",
          title: "Closet",
          imageUrl: "https://example.org/closet.jpg",
          lines: [{ text: "Home › Bedroom", tone: "muted" }],
        },
      ],
    });
  });

  it("words stock that has no count", () => {
    const [stats] = buildProductStockSummaryBlocks({
      code: "PRD-2345",
      onHandUnits: null,
      onHandUnitsLabel: "1 oz",
      locations: [],
    });
    expect(stats).toMatchObject({
      figures: [{ value: null, format: "text", text: "1 oz" }],
    });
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
