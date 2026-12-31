import { productQuantityUnitSchema } from "@cubby/schemas/expense-fields";
import type { ProductId } from "@cubby/schemas/identifiers";
import {
  expenseCreateInput,
  type ExpenseCreateInput,
} from "@cubby/schemas/project";
import { eq, sql } from "drizzle-orm";
import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import {
  createExpense,
  deleteExpensesWithPurchaseEffects,
} from "~/domains/expense/server/repo/crud";
import { updatePurchaseEventWhere } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { convergePhysicalCopyAcquisitionLinks } from "~/domains/inventory/server/repo/acquisition-convergence";
import { productScaffold } from "~/domains/product/server/repo/crud";
import { getDb } from "~/server/db/helpers/core";
import { inventoryEntry, product as productTable } from "~/server/db/schema";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";
import {
  createInventoryFixture,
  createLocationFixture,
  createProductFixture as createProduct,
  makeExpenseInput,
  makeLocationInput,
  makeProductInput,
} from "~/server/testing/repo.fixtures";

import {
  loadInventoryPaidLines,
  loadLatestProductPaidPrices,
  loadProductPaidPrices,
  loadProductPricing,
} from "./pricing";
import { loadProductPurchased } from "./product-purchased";
import {
  fullyExitedQuantitySql,
  loadProductQuantityLedgers,
  loadProductQuantitySummaries,
  onHandUnitsSql,
  quantityVarianceSql,
  unknownQuantityLinesSql,
} from "./quantity-ledger";
import { loadProductStockFacts } from "./stock-facts";

/**
 * The ledger rule, exercised against a real database.
 *
 * Every case here is a shape that exists in the production ledger, and several
 * are shapes an earlier draft of the rule got wrong: a negative-cost line
 * with positive quantity, and a zero-cost line whose quantity sign distinguishes
 * a free acquisition from a discard.
 */

describe("loadProductQuantityLedgers", () => {
  const ctx = withTestDb();

  const seed = (overrides: Partial<ExpenseCreateInput>) =>
    createRepoEntity(ctx, "expense", makeExpenseInput(overrides));

  const ledgerFor = async (productId: ProductId) =>
    (await loadProductQuantityLedgers(ctx.db, [productId])).get(productId);

  const insertAcquisition = (
    productId: ProductId,
    productQuantity: number,
    cost: bigint,
    date: string,
  ) =>
    insertWithShortcode(ctx.db, "expense", {
      name: "Synthetic acquisition",
      cost,
      date,
      lineKind: "principal",
      costType: "materials",
      trade: "other",
      future: false,
      productId,
      productQuantity,
    });

  it("states measured acquisitions and exits by weight, apart from pack counts and prices", async () => {
    const product = await insertWithShortcode(ctx.db, "product", {
      name: "Synthetic packaged and loose item",
    });
    const counted = await insertAcquisition(product.id, 2, 1000n, "2026-03-01");
    const measured = await insertAcquisition(
      product.id,
      750,
      2400n,
      "2026-03-02",
    );
    const discarded = await insertAcquisition(
      product.id,
      -150,
      0n,
      "2026-03-03",
    );
    await getDb(ctx.db).execute(sql`
      UPDATE "Expense" SET "productQuantityUnit" = ${productQuantityUnitSchema.enum.gram}
      WHERE id IN (${measured.id}, ${discarded.id})
    `);

    expect(await ledgerFor(product.id)).toMatchObject({
      acquiredUnits: 2,
      exitedUnits: 0,
      expectedQuantity: 2,
      unknownAcquisitionLines: 0,
      unknownExitLines: 0,
      measuredAcquisitionLines: 1,
      measuredExitLines: 1,
      label: "2 + 600 g",
    });
    for (const wholeCatalog of [false, true]) {
      const pricing = await loadProductPricing(ctx.db, [{ id: product.id }], {
        wholeCatalog,
      });
      expect(pricing.get(product.id)).toMatchObject({
        derivedPrice: 5,
        knownUnitCount: 2,
        knownExpenseCount: 1,
        unknownExpenseCount: 1,
        partial: true,
      });
    }
    expect(await loadProductPaidPrices(ctx.db, [product.id])).toEqual([
      expect.objectContaining({ expenseId: counted.shortcode, quantity: 2 }),
    ]);
    expect(
      (await loadLatestProductPaidPrices(ctx.db, [product.id])).get(
        product.shortcode,
      ),
    ).toEqual({ date: "2026-03-01", price: 5, quantity: 2 });
    expect(await loadInventoryPaidLines(ctx.db, [product.id])).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: counted.id, quantity: 2 }),
        expect.objectContaining({ id: measured.id, quantity: null }),
      ]),
    );
    expect(
      (await loadProductPurchased(ctx.db, [product.id])).get(product.id),
    ).toMatchObject({
      knownUnitCount: 2,
      unknownQuantityCount: 0,
      quantityLabel: "2 units + 750 g",
      lines: [
        expect.objectContaining({
          expenseId: measured.shortcode,
          quantity: null,
          weight: "750 g",
        }),
        expect.objectContaining({ expenseId: counted.shortcode, quantity: 2 }),
      ],
    });
  });

  it("weighs packs by the size each purchase names", async () => {
    const product = await insertWithShortcode(ctx.db, "product", {
      name: "Synthetic spice",
    });
    const [pack, bulk] = [
      await insertAcquisition(product.id, 1, 400n, "2026-03-01"),
      await insertAcquisition(product.id, 0.12, 500n, "2026-03-02"),
    ];
    await getDb(ctx.db).execute(sql`
      UPDATE "Expense" SET name = 'Synthetic spice, 2 oz' WHERE id = ${pack.id}`);
    await getDb(ctx.db).execute(sql`
      UPDATE "Expense" SET "productQuantityUnit" = ${productQuantityUnitSchema.enum.pound}
      WHERE id = ${bulk.id}`);

    expect(await ledgerFor(product.id)).toMatchObject({
      acquiredUnits: 1,
      unknownAcquisitionLines: 0,
      label: "3.92 oz",
    });
    expect(
      (await loadProductPurchased(ctx.db, [product.id])).get(product.id)
        ?.quantityLabel,
    ).toBe("3.92 oz");
    // The total belongs to the purchases, so it stands without stock tracking.
    await getDb(ctx.db)
      .update(productTable)
      .set({ stockTracked: false })
      .where(eq(productTable.id, product.id));
    expect(
      (await loadProductStockFacts(ctx.db, [product.id])).get(product.id),
    ).toMatchObject({
      stockStatus: "Stock not tracked",
      totalBought: "3.92 oz",
    });
    // The weighed line still has no pack count, so nothing may conclude
    // from the balance that the Product is gone.
    const [comparable] = await getDb(ctx.db).execute(
      sql`SELECT ${sql.raw(quantityVarianceSql('"Product"'))} AS variance,
                 ${sql.raw(unknownQuantityLinesSql('"Product"'))} AS unknown,
                 ${sql.raw(fullyExitedQuantitySql('"Product"'))} AS exited
            FROM "Product" WHERE id = ${product.id}`,
      "objects",
    );
    expect(comparable).toMatchObject({
      variance: null,
      unknown: 0,
      exited: false,
    });
  });

  it("requires pack-count evidence to link a measured purchase to stock", async () => {
    const product = await insertWithShortcode(ctx.db, "product", {
      name: "Synthetic stock link target",
    });
    const shelf = await createLocationFixture(
      ctx.db,
      makeLocationInput({ name: "Synthetic acquisition shelf" }),
      ctx.actor,
    );
    const entry = await createInventoryFixture(
      ctx.db,
      {
        productId: product.id,
        locationId: shelf.entityId,
        amount: { value: 1, unit: "each" },
      },
      ctx.actor,
    );
    const receipt = await insertAcquisition(
      product.id,
      500,
      400n,
      "2026-03-01",
    );
    await getDb(ctx.db).execute(sql`
      UPDATE "Expense" SET "productQuantityUnit" = ${productQuantityUnitSchema.enum.gram} WHERE id = ${receipt.id}
    `);

    const converge = () =>
      convergePhysicalCopyAcquisitionLinks(ctx.db, [product.id], ctx.actor);
    expect(await converge()).toEqual({ linkedCount: 0, links: [] });

    await getDb(ctx.db).execute(sql`
      UPDATE "Expense" SET "productQuantity" = 1, "productQuantityUnit" = NULL
      WHERE id = ${receipt.id}
    `);
    await getDb(ctx.db)
      .update(inventoryEntry)
      .set({ amountUnit: "kg" })
      .where(eq(inventoryEntry.id, entry.entityId));
    expect(await converge()).toEqual({ linkedCount: 0, links: [] });

    await getDb(ctx.db)
      .update(inventoryEntry)
      .set({ amountUnit: "each" })
      .where(eq(inventoryEntry.id, entry.entityId));
    expect(await converge()).toMatchObject({
      linkedCount: 1,
      links: [{ inventoryId: entry.entityId, expenseId: receipt.id }],
    });
  });

  it("hides a fully returned product while retaining price credits, partial returns, and repurchases", async () => {
    const name = "Synthetic linen jacket";
    const product = await insertWithShortcode(ctx.db, "product", { name });
    const addLine = (name: string, cost: bigint, productQuantity: number) =>
      insertWithShortcode(ctx.db, "expense", {
        name,
        cost,
        date: "2026-03-14",
        lineKind: "principal",
        costType: "materials",
        trade: "other",
        future: false,
        productId: product.id,
        productQuantity,
      });
    const read = () =>
      productScaffold.read(ctx.db, {
        filters: { nameFilter: name, excludeFullyExited: true },
        sorts: [],
        pagination: { pageIndex: 0, pageSize: 10 },
        readIntent: "count",
        includeCount: true,
      });

    expect((await read()).count).toBe(1);
    await addLine("Bought two", 3000n, 2);
    await addLine("Price adjustment", -200n, 0);
    expect((await read()).count).toBe(1);
    await addLine("Returned one", -1400n, -1);
    expect((await read()).count).toBe(1);
    await addLine("Returned the other", -1400n, -1);
    expect((await read()).count).toBe(0);
    await addLine("Bought it again", 1500n, 1);
    expect((await read()).count).toBe(1);
  });

  it("keeps non-count units and incomplete history incomparable in SQL and hydrated summaries", async () => {
    const product = await createProduct(
      ctx.db,
      makeProductInput({ name: "Synthetic quantity comparison" }),
      ctx.actor,
    );
    const shelf = await createLocationFixture(
      ctx.db,
      makeLocationInput({ name: "Synthetic quantity shelf" }),
      ctx.actor,
    );
    await seed({
      name: "Known units",
      cost: 12,
      productId: product.id,
      productQuantity: 3,
    });
    await createInventoryFixture(
      ctx.db,
      {
        productId: product.entityId,
        locationId: shelf.entityId,
        amount: { value: 2, unit: "kg" },
      },
      ctx.actor,
    );
    const readSql = async () =>
      (
        await getDb(ctx.db).execute(
          sql`SELECT ${sql.raw(onHandUnitsSql('"Product"'))} AS units, ${sql.raw(quantityVarianceSql('"Product"'))} AS variance FROM "Product" WHERE id=${product.entityId}`,
          "objects",
        )
      )[0];
    expect(await readSql()).toMatchObject({ units: null, variance: null });
    expect(
      (await loadProductQuantitySummaries(ctx.db, [product.entityId])).get(
        product.entityId,
      ),
    ).toMatchObject({
      onHandUnits: null,
      onHandUnitsLabel: "2 kg",
      quantityVariance: null,
    });
    await getDb(ctx.db).execute(
      sql`UPDATE "InventoryEntry" SET "amountUnit"='each' WHERE "productId"=${product.entityId}`,
    );
    await seed({
      name: "Unknown additional units",
      cost: 4,
      productId: product.id,
      productQuantity: null,
    });
    expect(await readSql()).toMatchObject({ units: 2, variance: null });
    expect(
      (await loadProductQuantitySummaries(ctx.db, [product.entityId])).get(
        product.entityId,
      ),
    ).toMatchObject({ onHandUnits: 2, quantityVariance: null });
  });

  it("nets acquisitions against every kind of exit", async () => {
    const prod = await createProduct(
      ctx.db,
      makeProductInput({ name: "Outlet Box" }),
      ctx.actor,
    );

    await seed({
      name: "bought 8",
      cost: 33.44,
      productId: prod.id,
      productQuantity: 8,
    });
    // A return: negative cost, POSITIVE quantity — the legacy shape, no longer
    // writable through the repo since `assertQuantitySignMatchesCost` closes
    // that door. Forced past it with raw SQL on purpose: the
    // reader's `abs()` is defence-in-depth for rows that arrive some other way,
    // and without a test pinning it, a later reader would look at the assert
    // and "simplify" the tolerance away. The sign of the money decides, so this
    // is 8 units leaving however the quantity is stored.
    const returned = await seed({
      name: "returned 8",
      cost: -33.44,
      productId: prod.id,
      productQuantity: -8,
    });
    await updatePurchaseEventWhere(
      ctx.db,
      "expense",
      { productQuantity: 8 },
      sql`"id" = ${returned.entityId}`,
    );
    await seed({
      name: "bought 2 more",
      cost: 9,
      productId: prod.id,
      productQuantity: 2,
    });

    expect(await ledgerFor(prod.entityId)).toMatchObject({
      acquiredUnits: 10,
      exitedUnits: 8,
      expectedQuantity: 2,
      unknownAcquisitionLines: 0,
      unknownExitLines: 0,
      locationCount: 0,
    });
  });

  // The `::int` casts this query used to carry would have rounded 0.5 back to a
  // whole number at the SELECT boundary, so the column type alone proves
  // nothing — the ledger has to come back fractional end to end. This is the
  // half-installed conduit coil: one bought, half of it later binned.
  it("keeps a fractional exit fractional", async () => {
    const coil = await createProduct(
      ctx.db,
      makeProductInput({ name: "Conduit Coil" }),
      ctx.actor,
    );

    await seed({
      name: "bought one coil",
      cost: 17.96,
      productId: coil.id,
      productQuantity: 1,
    });
    await seed({
      name: "binned the rest",
      cost: 0,
      productId: coil.id,
      productQuantity: -0.5,
    });

    const matching = async (sign: "positive" | "negative") =>
      (
        await productScaffold.read(ctx.db, {
          filters: {
            nameFilter: "Conduit Coil",
            expectedQuantitySignFilter: sign,
          },
          sorts: [],
          pagination: { pageIndex: 0, pageSize: 10 },
          readIntent: "count",
          includeCount: true,
        })
      ).count;
    expect(await matching("positive")).toBe(1);
    expect(await matching("negative")).toBe(0);
    expect(await ledgerFor(coil.entityId)).toMatchObject({
      acquiredUnits: 1,
      exitedUnits: 0.5,
      expectedQuantity: 0.5,
      unknownAcquisitionLines: 0,
      unknownExitLines: 0,
      locationCount: 0,
    });
    await seed({
      name: "lost one more",
      cost: 0,
      productId: coil.id,
      productQuantity: -1,
    });
    expect(await matching("negative")).toBe(1);
    expect(await matching("positive")).toBe(0);
  });

  it("goes negative rather than clamping — that is the defect signal", async () => {
    const prod = await createProduct(
      ctx.db,
      makeProductInput({ name: "Circular Saw" }),
      ctx.actor,
    );
    // The acquisition was never recorded, so the sale has nothing to net against.
    await seed({
      name: "sold",
      cost: -60,
      productId: prod.id,
      productQuantity: -1,
    });

    expect((await ledgerFor(prod.entityId))?.expectedQuantity).toBe(-1);
  });

  it("nets an undated, unpriced acquisition against a confirmed sale without receiving stock", async () => {
    const product = await createProduct(
      ctx.db,
      makeProductInput({ name: "Synthetic sold lamp" }),
      ctx.actor,
    );
    const acquisition = await createExpense(
      ctx.db,
      expenseCreateInput.parse({
        name: "Historical acquisition",
        costType: "tools",
        trade: "other",
        cost: null,
        date: null,
        productId: product.id,
        productQuantity: 1,
      }),
      ctx.actor,
    );
    const sale = await createExpense(
      ctx.db,
      expenseCreateInput.parse({
        name: "Confirmed sale",
        costType: "tools",
        trade: "other",
        cost: -15,
        date: "2024-02-01",
        productId: product.id,
        productQuantity: -1,
      }),
      ctx.actor,
    );

    expect(acquisition.output).toMatchObject({ cost: null, date: null });
    expect(sale.output).toMatchObject({ productQuantity: -1 });
    expect(
      (await loadProductQuantitySummaries(ctx.db, [product.entityId])).get(
        product.entityId,
      ),
    ).toMatchObject({
      quantityLedger: {
        acquiredUnits: 1,
        exitedUnits: 1,
        expectedQuantity: 0,
        unknownAcquisitionLines: 0,
        unknownExitLines: 0,
        locationCount: 0,
      },
      onHandUnits: null,
    });

    await deleteExpensesWithPurchaseEffects(
      ctx.db,
      [sale.output.id, acquisition.output.id],
      ctx.actor,
    );
    expect(await ledgerFor(product.entityId)).toBeUndefined();
  });

  it("ignores planned spend — `future` rows are not on any shelf yet", async () => {
    const prod = await createProduct(
      ctx.db,
      makeProductInput({ name: "On Order" }),
      ctx.actor,
    );
    await seed({
      name: "have 2",
      cost: 20,
      productId: prod.id,
      productQuantity: 2,
    });
    await seed({
      name: "ordered 5 more",
      cost: 50,
      productId: prod.id,
      productQuantity: 5,
      future: true,
    });

    // 2, not 7 — planned spend has not arrived, so it is not expected on hand.
    expect((await ledgerFor(prod.entityId))?.expectedQuantity).toBe(2);
  });
});
