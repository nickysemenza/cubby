import { and, eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import { readProduct } from "~/domains/product/server/repo/crud";
import { loadProductPriceSum } from "~/domains/product/server/repo/pricing";
import { getDb } from "~/server/db/helpers/core";
import { auditLog, price, product, recipe } from "~/server/db/schema";
import { entityKernelContextSchema } from "~/server/entity-kernel/adapter";
import { entityCommandSchema } from "~/server/entity-kernel/contracts";
import { executeEntity } from "~/server/entity-kernel/execute";
import { loadDataQualities } from "~/server/generic/data-quality/repo/hydrate";
import { drainFixtureDerivedWrites } from "~/server/testing/derived-refresh";
import {
  createIngredientFixture,
  createInventoryFixture,
  createLocationFixture,
  createProductFixture,
  createProductIdentityFixture,
  createRecipeFixture,
  ingredientRef,
  listProductsFixture,
  makeLocationInput,
  makeProductInput,
  makeRecipeInput,
} from "~/server/testing/repo.fixtures";
import { createTestRequestContext } from "~/server/testing/request-context";

describe("saved Price derived refresh across products, recipes, and ingredients", () => {
  const ctx = withTestDb();

  const kernel = (command: unknown) =>
    executeEntity(
      entityKernelContextSchema.parse(
        createTestRequestContext(ctx.db, {
          auth: { userId: ctx.actor.userId },
        }),
      ),
      entityCommandSchema.parse(command),
    );

  const createPriceRecord = async (
    productCode: string,
    dollars: number,
    overrides: Record<string, unknown> = {},
  ) =>
    z.object({ item: z.object({ id: z.string() }) }).parse(
      await kernel({
        action: "create",
        entity: "price",
        data: {
          productId: productCode,
          vendorId: null,
          seenOn: "2026-03-01",
          price: dollars,
          amount: { value: 1, unit: "each" },
          estimated: false,
          sourceUrl: null,
          ...overrides,
        },
      }),
    ).item.id;

  const publishedProductPrice = async (item: {
    id: string;
    entityId: Parameters<typeof loadProductPriceSum>[1] extends never
      ? never
      : string;
  }) => {
    const detail = await readProduct(ctx.db, item.id);
    const list = await listProductsFixture(ctx.db, { ids: [item.id] }, [], {
      pageIndex: 0,
      pageSize: 10,
    });
    const listRow = list.data[0]!;
    expect(listRow.pricing.effectivePrice).toBe(detail?.pricing.effectivePrice);
    expect(listRow.pricing.source).toBe(detail?.pricing.source);
    return {
      effectivePrice: detail?.pricing.effectivePrice ?? null,
      source: detail?.pricing.source ?? null,
      sum: await loadProductPriceSum(ctx.db, eq(product.shortcode, item.id)),
    };
  };

  it("audits Price edits as dollars, separate amount columns, and scalar values", async () => {
    const catalog = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic audit kettle" }),
      ctx.actor,
    );
    const id = await createPriceRecord(catalog.id, 7.5, { note: "Shelf tag" });
    await kernel({
      action: "update",
      entity: "price",
      id,
      data: { price: 0, amount: { value: 2, unit: "lb" }, note: null },
    });
    const [saved] = await getDb(ctx.db)
      .select()
      .from(price)
      .where(eq(price.shortcode, id));
    expect(saved).toMatchObject({
      price: 0n,
      amountValue: 2,
      amountUnit: "lb",
      note: null,
    });
    const updates = await getDb(ctx.db)
      .select({ changes: auditLog.changes })
      .from(auditLog)
      .where(
        and(
          eq(auditLog.entityKind, "price"),
          eq(auditLog.entityId, saved!.id),
          eq(auditLog.action, "update"),
        ),
      );
    expect(updates).toEqual([
      {
        changes: {
          price: { from: 7.5, to: 0 },
          amountValue: { from: 1, to: 2 },
          amountUnit: { from: "each", to: "lb" },
          note: { from: "Shelf tag", to: null },
        },
      },
    ]);
  });

  it("refreshes product read models on Price create, edit (price, seenOn, estimated, unit), move to another product, delete, and restore", async () => {
    const shelf = await createLocationFixture(
      ctx.db,
      makeLocationInput({ name: "Synthetic price refresh shelf" }),
      ctx.actor,
    );
    const productA = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic refresh kettle A" }),
      ctx.actor,
    );
    const productB = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic refresh kettle B" }),
      ctx.actor,
    );
    await createInventoryFixture(
      ctx.db,
      {
        productId: productA.id,
        locationId: shelf.id,
        amount: { value: 1, unit: "each" },
        placement: "stock",
      },
      ctx.actor,
    );

    await drainFixtureDerivedWrites(ctx.db);
    expect(await publishedProductPrice(productA)).toEqual({
      effectivePrice: null,
      source: "none",
      sum: 0,
    });
    expect(
      (
        await loadDataQualities(
          ctx.db,
          "product",
          [productA.entityId],
          "stored",
        )
      )
        .get(productA.entityId)
        ?.gaps.map((gap) => gap.check),
    ).toContain("product_price");

    // 1. Create Price -> product A refreshes and product_price gap clears.
    const priceOne = await createPriceRecord(productA.id, 20, {
      seenOn: "2026-03-01",
    });
    await drainFixtureDerivedWrites(ctx.db);
    expect(await publishedProductPrice(productA)).toEqual({
      effectivePrice: 20,
      source: "derived",
      sum: 20,
    });
    expect(
      (
        await loadDataQualities(
          ctx.db,
          "product",
          [productA.entityId],
          "stored",
        )
      )
        .get(productA.entityId)
        ?.gaps.map((gap) => gap.check),
    ).not.toContain("product_price");

    // 2. Edit price -> refreshes.
    await kernel({
      action: "update",
      entity: "price",
      id: priceOne,
      data: { price: 24 },
    });
    await drainFixtureDerivedWrites(ctx.db);
    expect(await publishedProductPrice(productA)).toEqual({
      effectivePrice: 24,
      source: "derived",
      sum: 24,
    });

    // 3. Edit seenOn so an older real Price becomes newest -> refreshes.
    const priceTwo = await createPriceRecord(productA.id, 18, {
      seenOn: "2026-02-01",
    });
    await drainFixtureDerivedWrites(ctx.db);
    expect((await publishedProductPrice(productA)).effectivePrice).toBe(24);

    await kernel({
      action: "update",
      entity: "price",
      id: priceTwo,
      data: { seenOn: "2026-04-01" },
    });
    await drainFixtureDerivedWrites(ctx.db);
    expect((await publishedProductPrice(productA)).effectivePrice).toBe(18);

    // 4. Edit estimated (newer real -> estimate) so older real priceOne wins -> refreshes.
    await kernel({
      action: "update",
      entity: "price",
      id: priceTwo,
      data: { estimated: true },
    });
    await drainFixtureDerivedWrites(ctx.db);
    expect((await publishedProductPrice(productA)).effectivePrice).toBe(24);

    // 5. Edit unit (each -> g ignores it so estimate wins; g -> 2 each divides by 2) -> refreshes.
    await kernel({
      action: "update",
      entity: "price",
      id: priceOne,
      data: { amount: { value: 500, unit: "g" } },
    });
    await drainFixtureDerivedWrites(ctx.db);
    expect((await publishedProductPrice(productA)).effectivePrice).toBe(18);

    await kernel({
      action: "update",
      entity: "price",
      id: priceOne,
      data: { amount: { value: 2, unit: "each" } },
    });
    await drainFixtureDerivedWrites(ctx.db);
    expect((await publishedProductPrice(productA)).effectivePrice).toBe(12);

    // 6. Move priceOne to product B -> BOTH product A and product B refresh.
    await kernel({
      action: "update",
      entity: "price",
      id: priceOne,
      data: { productId: productB.id },
    });
    await drainFixtureDerivedWrites(ctx.db);
    expect(await publishedProductPrice(productA)).toEqual({
      effectivePrice: 18,
      source: "derived",
      sum: 18,
    });
    expect(await publishedProductPrice(productB)).toEqual({
      effectivePrice: 12,
      source: "derived",
      sum: 12,
    });

    // 7. Delete priceOne -> product B refreshes back to unpriced.
    await kernel({
      action: "delete",
      entity: "price",
      ids: [priceOne],
    });
    await drainFixtureDerivedWrites(ctx.db);
    expect(await publishedProductPrice(productB)).toEqual({
      effectivePrice: null,
      source: "none",
      sum: 0,
    });

    // 8. Restore priceOne -> product B refreshes back to $12.
    await getDb(ctx.db)
      .update(price)
      .set({ deletedAt: null })
      .where(eq(price.shortcode, priceOne));
    await drainFixtureDerivedWrites(ctx.db);
    expect(await publishedProductPrice(productB)).toEqual({
      effectivePrice: 12,
      source: "derived",
      sum: 12,
    });
  });

  it("refreshes dependent recipe costs and ingredient price checks when a product's Price changes", async () => {
    const oats = await createIngredientFixture(
      ctx.db,
      { name: "Synthetic pantry oats" },
      ctx.actor,
    );
    const bag = await createProductFixture(
      ctx.db,
      makeProductInput({
        name: "Synthetic rolled oats bag",
        ingredientId: oats.id,
        unitMappings: [
          {
            a: { value: 1, unit: "each" },
            b: { value: 500, unit: "g" },
            source: null,
          },
        ],
      }),
      ctx.actor,
    );
    const sibling = await createProductFixture(
      ctx.db,
      makeProductInput({
        name: "Synthetic steel-cut oats bag",
        ingredientId: oats.id,
        unitMappings: [
          {
            a: { value: 1, unit: "each" },
            b: { value: 500, unit: "g" },
            source: null,
          },
        ],
      }),
      ctx.actor,
    );
    const porridge = await createRecipeFixture(
      ctx.db,
      makeRecipeInput({
        name: "Synthetic morning porridge",
        sections: [
          {
            name: "Main",
            ingredients: [
              ingredientRef(oats.id, { amounts: [{ value: 250, unit: "g" }] }),
            ],
          },
        ],
      }),
      ctx.actor,
    );

    const storedRecipeCost = async () => {
      await drainFixtureDerivedWrites(ctx.db);
      const [row] = await getDb(ctx.db)
        .select({ totals: recipe.totals })
        .from(recipe)
        .where(eq(recipe.id, porridge.entityId));
      return row?.totals?.cost ?? null;
    };

    const ingredientGaps = async () =>
      (await loadDataQualities(ctx.db, "ingredient", [oats.entityId], "stored"))
        .get(oats.entityId)
        ?.gaps.map((gap) => gap.check);

    expect(await storedRecipeCost()).toMatchObject({
      status: "unavailable",
    });

    // Adding a Price to the linked product cascades through product.price -> recipe.totals.
    const bagPrice = await createPriceRecord(bag.id, 6, {
      seenOn: "2026-03-01",
    });
    expect(await storedRecipeCost()).toMatchObject({
      status: "complete",
      lower: 3,
      coverage: { covered: 1, total: 1 },
    });

    // Editing the Price refreshes the recipe's stored cost.
    await kernel({
      action: "update",
      entity: "price",
      id: bagPrice,
      data: { price: 10 },
    });
    expect(await storedRecipeCost()).toMatchObject({
      status: "complete",
      lower: 5,
      coverage: { covered: 1, total: 1 },
    });

    // Adding an older second saved Price changes only averagePrices (product.price stays $10)
    // and still refreshes the dependent recipe cost: avg($10, $2) = $6 -> 250g/500g = $3.
    const olderBagPrice = await createPriceRecord(bag.id, 2, {
      seenOn: "2026-02-01",
    });
    expect(await storedRecipeCost()).toMatchObject({
      status: "complete",
      lower: 3,
      coverage: { covered: 1, total: 1 },
    });
    await kernel({
      action: "delete",
      entity: "price",
      ids: [olderBagPrice],
    });
    expect(await storedRecipeCost()).toMatchObject({
      status: "complete",
      lower: 5,
      coverage: { covered: 1, total: 1 },
    });

    // Adding a >5x outlier Price on a sibling product refreshes ingredient dataQuality.
    const siblingPrice = await createPriceRecord(sibling.id, 80, {
      seenOn: "2026-03-01",
    });
    await drainFixtureDerivedWrites(ctx.db);
    expect(await ingredientGaps()).toContain(
      "ingredient_product_price_outlier",
    );

    await kernel({
      action: "update",
      entity: "price",
      id: siblingPrice,
      data: { price: 12 },
    });
    await drainFixtureDerivedWrites(ctx.db);
    expect(await ingredientGaps()).not.toContain(
      "ingredient_product_price_outlier",
    );

    // Deleting both Prices clears the recipe's stored cost again.
    await kernel({
      action: "delete",
      entity: "price",
      ids: [bagPrice, siblingPrice],
    });
    expect(await storedRecipeCost()).toMatchObject({
      status: "unavailable",
    });
  });
});
