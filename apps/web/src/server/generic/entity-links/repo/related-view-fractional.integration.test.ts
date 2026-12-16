import { relatedSummaryOutput } from "@cubby/schemas/related-view";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";

import { loadRelatedSummary } from "./related-view";

/**
 * A Purchase line that bought a fractional amount (1.5 kg, 1.5 m) must reach the related-data
 * summary unrounded and pass the public `relatedSummaryOutput`, from both the Product and the
 * Vendor side. The Purchase and Expense leave their optional columns NULL (no Purchase date,
 * project, notes or image). Synthetic only: invented names and amounts.
 */
describe("related summary over a fractional acquisition", () => {
  const ctx = withTestDb();

  async function seedFractionalLine() {
    const [vendor, product] = await Promise.all([
      insertWithShortcode(ctx.db, "vendor", {
        name: "Synthetic fractional seller",
      }),
      insertWithShortcode(ctx.db, "product", {
        name: "Synthetic fractional bulk good",
      }),
    ]);
    const purchase = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: vendor.id,
    });
    await insertWithShortcode(ctx.db, "expense", {
      name: "Synthetic fractional line",
      cost: 450n,
      // A priced line must be dated; the Purchase stays undated.
      date: "2026-03-14",
      lineKind: "principal",
      costType: "materials",
      trade: "other",
      future: false,
      productId: product.id,
      productQuantity: 1.5,
      purchaseId: purchase.id,
    });
    return { vendor, product };
  }

  it("keeps knownAcquiredUnits fractional from the Product and Vendor side", async () => {
    const { vendor, product } = await seedFractionalLine();
    const summarize = async (
      relationKey: "product.vendors" | "vendor.products",
      sourceId: string,
    ) =>
      relatedSummaryOutput.parse(
        await loadRelatedSummary(ctx.db, {
          relationKey,
          sourceId,
          offset: 0,
          limit: 25,
        }),
      );

    const byVendor = await summarize("product.vendors", product.shortcode);
    expect(byVendor.totals).toMatchObject({
      knownAcquiredUnits: 1.5,
      unknownAcquisitionQuantityCount: 0,
      purchaseCount: 1,
      expenseCount: 1,
    });
    expect(byVendor.data).toEqual([
      expect.objectContaining({
        target: expect.objectContaining({
          entity: "vendor",
          id: vendor.shortcode,
        }),
        knownAcquiredUnits: 1.5,
      }),
    ]);

    const byProduct = await summarize("vendor.products", vendor.shortcode);
    expect(byProduct.totals.knownAcquiredUnits).toBe(1.5);
    expect(byProduct.data).toEqual([
      expect.objectContaining({
        target: {
          entity: "product",
          id: product.shortcode,
          label: "Synthetic fractional bulk good",
          image: null,
        },
        knownAcquiredUnits: 1.5,
      }),
    ]);
  });
});
