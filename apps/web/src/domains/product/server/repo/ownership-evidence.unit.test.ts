import { describe, expect, it } from "vite-plus/test";

import {
  buildProductOwnershipReport,
  productOwnershipEvidence,
} from "./ownership-evidence";

describe("productOwnershipEvidence", () => {
  it("distinguishes proven exits from partial sales and quantity-less evidence", () => {
    const timeline = {
      acquiredAt: "2021-01-01",
      intervals: [{ start: "2021-01-01", end: "2022-01-01" }],
      confidenceLostAt: null,
    };
    expect(productOwnershipEvidence(timeline, 0).state).toBe("exited");
    expect(productOwnershipEvidence(timeline, 1).state).toBe("owned");
    expect(
      productOwnershipEvidence(
        { ...timeline, confidenceLostAt: "2022-01-01" },
        0,
      ).state,
    ).toBe("uncertain");
    expect(
      productOwnershipEvidence({ ...timeline, intervals: [] }, 0).state,
    ).toBe("uncertain");
  });

  it("reads an undated exit to zero as exited on an unknown date", () => {
    const undated = {
      acquiredAt: "2021-01-01",
      intervals: [{ start: "2021-01-01", end: "2021-01-01" }],
      confidenceLostAt: "2021-01-01",
      undatedExits: true,
    };
    expect(productOwnershipEvidence(undated, 0)).toEqual({
      state: "exited",
      acquiredAt: "2021-01-01",
      exitedAt: null,
      confidenceLostAt: "2021-01-01",
    });
    expect(productOwnershipEvidence(undated, 1).state).toBe("uncertain");
    expect(productOwnershipEvidence(undated, 0, true).state).toBe("uncertain");
  });
});

describe("buildProductOwnershipReport", () => {
  it("renders service products as tracked via expenses without an inventory checklist", () => {
    const report = buildProductOwnershipReport({
      code: "PRD-4K7M",
      evidence: {
        state: "not_applicable",
        acquiredAt: null,
        exitedAt: null,
        confidenceLostAt: null,
      },
      ownPhotos: 2,
      inventoryEntryCount: 0,
      onHandUnits: null,
      purchases: [],
      totalPurchases: 0,
    });
    expect(report.digest).toBe("Tracked via expenses");
    expect(report.blocks).toHaveLength(3);
    expect(report.blocks[0]).toMatchObject({
      kind: "note",
      text: "Actual Expenses record charge history; bill amounts may vary.",
    });
    expect(report.blocks[1]).toMatchObject({
      kind: "records",
      title: "Purchase evidence",
      rows: [],
      empty: "No purchases linked to this product.",
    });
    expect(report.blocks[2]).toMatchObject({
      kind: "records",
      rows: [
        {
          entity: null,
          id: null,
          key: "review-purchase-evidence",
          title: "Review purchase evidence",
          trailing: "Open purchases",
          listLink: { entity: "purchase", filters: { productId: "PRD-4K7M" } },
        },
      ],
    });
  });

  it("treats non-countable inventory entries as recorded inventory and includes own photo count in digest", () => {
    const report = buildProductOwnershipReport({
      code: "PRD-4K7M",
      evidence: {
        state: "owned",
        acquiredAt: "2025-01-10",
        exitedAt: null,
        confidenceLostAt: null,
      },
      ownPhotos: 2,
      inventoryEntryCount: 1,
      onHandUnits: null,
      purchases: [
        {
          id: "PUR-1001",
          orderId: "ORD-99",
          displayLabel: null,
          date: "2025-01-10",
          statedTotalMinor: 4250,
          vendorName: "Acme Supply",
        },
      ],
      totalPurchases: 1,
    });
    expect(report.digest).toBe("Owned · 2 photos");
    expect(report.blocks[1]).toMatchObject({
      kind: "records",
      rows: [
        {
          key: "own-photos",
          state: { kind: "done", label: "Done" },
          lines: [{ text: "2 own photos" }],
        },
        {
          key: "inventory",
          state: { kind: "done", label: "Done" },
          lines: [{ text: "Inventory recorded" }],
        },
      ],
    });
    expect(report.blocks[2]).toMatchObject({
      kind: "records",
      title: "Purchase evidence",
      totalCount: 1,
      rows: [
        {
          entity: "purchase",
          id: "PUR-1001",
          title: "Order ORD-99",
          trailing: "$42.50",
        },
      ],
    });
    expect(report.blocks[3]).toMatchObject({
      kind: "records",
      rows: [
        {
          key: "review-purchase-evidence",
          title: "Review purchase evidence",
          trailing: "1 purchase",
        },
      ],
    });
  });

  it("prompts uncertain unstocked items to confirm ownership and omits checklist on exited items", () => {
    const uncertain = buildProductOwnershipReport({
      code: "PRD-4K7M",
      evidence: {
        state: "uncertain",
        acquiredAt: null,
        exitedAt: null,
        confidenceLostAt: null,
      },
      ownPhotos: 0,
      inventoryEntryCount: 0,
      onHandUnits: 0,
      purchases: [],
      totalPurchases: 0,
    });
    expect(uncertain.digest).toBe("Ownership uncertain");
    expect(uncertain.blocks[1]).toMatchObject({
      kind: "records",
      rows: [
        {
          key: "own-photos",
          state: { kind: "not_reached" },
          lines: [{ text: "Add an item photo" }],
        },
        {
          key: "inventory",
          state: { kind: "not_reached" },
          lines: [
            {
              text: "Confirm whether you still own it before recording stock",
            },
          ],
        },
      ],
    });

    const exited = buildProductOwnershipReport({
      code: "PRD-4K7M",
      evidence: {
        state: "exited",
        acquiredAt: "2024-01-01",
        exitedAt: null,
        confidenceLostAt: null,
      },
      ownPhotos: 1,
      inventoryEntryCount: 0,
      onHandUnits: 0,
      purchases: [],
      totalPurchases: 0,
    });
    expect(exited.digest).toBe("Ownership ended · 1 photo");
    expect(exited.blocks).toHaveLength(2);
    expect(exited.blocks[1]).toMatchObject({
      kind: "records",
      title: "Purchase evidence",
      rows: [],
    });
  });
});
