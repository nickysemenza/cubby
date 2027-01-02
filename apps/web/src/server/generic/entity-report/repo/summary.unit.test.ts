import { describe, expect, it } from "vite-plus/test";

import { withDigest } from "./digest";
import {
  buildProductSellersEntityReport,
  buildProductStockSummaryBlocks,
  buildProductStockSummaryEntityReport,
} from "./summary";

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

describe("buildProductStockSummaryEntityReport", () => {
  it("populates server glance figure, plain context, and structured contextParts for stocked items", () => {
    const report = withDigest(
      buildProductStockSummaryEntityReport({
        code: "PRD-2345",
        onHandUnits: 2.5,
        onHandUnitsLabel: "2.5",
        locations: [
          {
            id: "LOC-2345",
            name: "Closet",
            imageUrl: "https://example.org/closet.jpg",
            within: "Home › Bedroom",
            locationCount: 3,
          },
        ],
      }),
    );

    expect(report.figure).toBe("2.5");
    expect(report.context).toBe("Closet in Home › Bedroom +2 more");
    expect(report.contextParts).toEqual([
      {
        kind: "ref",
        entity: "location",
        id: "LOC-2345",
        label: "Closet",
        imageUrl: "https://example.org/closet.jpg",
      },
      { kind: "text", text: "in Home › Bedroom" },
      { kind: "text", text: "+2 more" },
    ]);
  });

  it("sets figure Service and retains the note block for service products", () => {
    const report = withDigest(
      buildProductStockSummaryEntityReport({
        code: "PRD-SVC1",
        onHandUnits: null,
        onHandUnitsLabel: null,
        locations: [],
        isService: true,
      }),
    );

    expect(report.figure).toBe("Service");
    expect(report.context).toBeUndefined();
    expect(report.blocks).toEqual([
      {
        kind: "note",
        text: "Stock is not applicable: this Product is a service, so charges do not represent physical inventory.",
      },
    ]);
  });

  it("falls back to non-countable label or 0 without inventing context when unstocked", () => {
    const measured = withDigest(
      buildProductStockSummaryEntityReport({
        code: "PRD-2345",
        onHandUnits: null,
        onHandUnitsLabel: "1 oz",
        locations: [],
      }),
    );
    expect(measured.figure).toBe("1 oz");
    expect(measured.context).toBeUndefined();

    const empty = withDigest(
      buildProductStockSummaryEntityReport({
        code: "PRD-2345",
        onHandUnits: null,
        onHandUnitsLabel: null,
        locations: [],
      }),
    );
    expect(empty.figure).toBe("0");
    expect(empty.context).toBeUndefined();
  });
});

describe("buildProductSellersEntityReport", () => {
  it("populates figure, plain context, and structured vendor/purchase/time contextParts", () => {
    const report = withDigest(
      buildProductSellersEntityReport({
        rows: [
          {
            id: "VEN-4K7M",
            name: "Test shop",
            count: 2,
            lastPurchase: "2026-03-15",
            imageUrl: "https://example.org/shop.jpg",
          },
        ],
        orders: [
          {
            id: "PUR-4K7M",
            title: "Order 123",
            imageUrl: "https://example.org/order.jpg",
          },
        ],
        sellerCount: 2,
        sellerCodes: ["VEN-4K7M", "VEN-9999"],
      }),
    );

    expect(report.figure).toBe("2");
    expect(report.context).toBe("Test shop · Order 123");
    expect(report.contextParts).toEqual([
      {
        kind: "ref",
        entity: "vendor",
        id: "VEN-4K7M",
        label: "Test shop",
        imageUrl: "https://example.org/shop.jpg",
      },
      {
        kind: "ref",
        entity: "purchase",
        id: "PUR-4K7M",
        label: "Order 123",
        imageUrl: "https://example.org/order.jpg",
      },
      {
        kind: "time",
        prefix: "Last bought",
        time: { kind: "date", value: "2026-03-15" },
      },
    ]);
  });

  it("returns empty blocks with no figure when no sellers exist", () => {
    const report = withDigest(
      buildProductSellersEntityReport({
        rows: [],
        orders: [],
        sellerCount: 0,
        sellerCodes: [],
      }),
    );
    expect(report.blocks).toEqual([]);
    expect(report.figure).toBeUndefined();
    expect(report.context).toBeUndefined();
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
