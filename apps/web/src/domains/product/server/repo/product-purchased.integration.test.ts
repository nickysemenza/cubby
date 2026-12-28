import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getConnectedRecords } from "~/server/generic/entity-links/repo/connected-records";
import {
  insertManyWithShortcode,
  type ShortcodeInsertValues,
} from "~/server/generic/shortcode/repo/shortcode-utils";

import { loadProductPurchased } from "./product-purchased";

describe("paid product acquisitions", () => {
  const ctx = withTestDb();

  it("uses the same uncapped lines for quantities, orders and vendor drilldown", async () => {
    const seed = insertFieldsFixture;
    const vendor = await seed(ctx.db, "vendor", { name: "Synthetic seller" });
    const otherVendor = await seed(ctx.db, "vendor", {
      name: "Another synthetic seller",
    });
    const product = await seed(ctx.db, "product", { name: "Synthetic widget" });
    const emptyProduct = await seed(ctx.db, "product", {
      name: "Unpurchased synthetic widget",
    });
    const order = await seed(ctx.db, "purchase", { vendorId: vendor.id });
    const secondOrder = await seed(ctx.db, "purchase", { vendorId: vendor.id });
    const otherOrder = await seed(ctx.db, "purchase", {
      vendorId: otherVendor.id,
    });
    const cancelledOrder = await seed(ctx.db, "purchase", {
      vendorId: vendor.id,
      lifecycleDisposition: "cancelled",
    });
    const deletedOrder = await seed(ctx.db, "purchase", {
      vendorId: vendor.id,
      deletedAt: new Date(),
    });
    const line = (
      overrides: Partial<ShortcodeInsertValues<"expense">>,
    ): ShortcodeInsertValues<"expense"> => ({
      name: "Synthetic acquisition",
      date: "2026-03-14",
      cost: 250n,
      projectId: null,
      productId: product.id,
      purchaseId: order.id,
      productQuantity: 1,
      lineKind: "principal",
      costType: "materials",
      trade: "other",
      future: false,
      ...overrides,
    });

    const [unknown, other, standalone, withoutLiveOrder] =
      await insertManyWithShortcode(ctx.db, "expense", [
        line({ purchaseId: secondOrder.id, productQuantity: null }),
        line({ purchaseId: otherOrder.id, productQuantity: 0.5 }),
        line({ purchaseId: null, productQuantity: 2 }),
        line({ purchaseId: deletedOrder.id, productQuantity: 3 }),
        line({ purchaseId: cancelledOrder.id, productQuantity: 100 }),
        line({ future: true, productQuantity: 100 }),
        line({ cost: -250n, productQuantity: -100 }),
        line({ cost: 0n, productQuantity: 100 }),
        line({ productQuantity: 100, deletedAt: new Date() }),
      ]);
    if (!unknown || !other || !standalone || !withoutLiveOrder)
      throw new Error("Missing synthetic acquisition");
    const repeated = await insertManyWithShortcode(
      ctx.db,
      "expense",
      Array.from({ length: 25 }, () => line({})),
    );

    const purchased = await loadProductPurchased(ctx.db, [
      product.id,
      emptyProduct.id,
    ]);
    const summary = purchased.get(product.id);
    expect(purchased.has(emptyProduct.id)).toBe(false);
    expect(summary).toMatchObject({
      knownUnitCount: 30.5,
      orderCount: 3,
      unknownQuantityCount: 1,
    });
    expect(summary?.lines).toHaveLength(29);
    expect(new Set(summary?.lines.map((row) => row.expenseId))).toEqual(
      new Set(
        [...repeated, unknown, other, standalone, withoutLiveOrder].map(
          (row) => row.shortcode,
        ),
      ),
    );
    expect(
      summary?.lines
        .filter((row) => row.purchase === null)
        .map((row) => row.expenseId),
    ).toEqual(
      expect.arrayContaining([
        standalone.shortcode,
        withoutLiveOrder.shortcode,
      ]),
    );

    const scoped = await getConnectedRecords(ctx.db, {
      source: { entityKind: "vendor", entityId: vendor.shortcode },
      viewKey: "relation:products",
      targetIds: [product.shortcode, emptyProduct.shortcode],
    });
    const vendorSummary = scoped.items.find(
      (item) => item.target.entityId === product.shortcode,
    )?.purchased;
    expect(vendorSummary).toMatchObject({
      knownUnitCount: 25,
      orderCount: 2,
      unknownQuantityCount: 1,
    });
    expect(new Set(vendorSummary?.lines.map((row) => row.expenseId))).toEqual(
      new Set([...repeated, unknown].map((row) => row.shortcode)),
    );
  });
});
