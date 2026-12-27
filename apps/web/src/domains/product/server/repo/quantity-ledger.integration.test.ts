import type { ProductId } from "@cubby/schemas/identifiers";
import {
  expenseCreateInput,
  type ExpenseCreateInput,
} from "@cubby/schemas/project";
import { sql } from "drizzle-orm";
import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import {
  createExpense,
  deleteExpenses,
} from "~/domains/expense/server/repo/crud";
import { updatePurchaseEventWhere } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { productScaffold } from "~/domains/product/server/repo/crud";
import { getDb } from "~/server/db/helpers/core";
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
  loadProductQuantityLedgers,
  loadProductQuantitySummaries,
  onHandUnitsSql,
  quantityVarianceSql,
} from "./quantity-ledger";

/**
 * The ledger rule, exercised against a real database.
 *
 * Every case here is a shape that exists in the production ledger, and several
 * are shapes an earlier draft of the rule got wrong — the negative-cost line
 * that stores a POSITIVE quantity (302 live rows do), and the $0 line whose
 * sign is the only thing distinguishing a freebie from a discard.
 */

describe("loadProductQuantityLedgers", () => {
  const ctx = withTestDb();

  const seed = (overrides: Partial<ExpenseCreateInput>) =>
    createRepoEntity(ctx, "expense", makeExpenseInput(overrides));

  const ledgerFor = async (productId: ProductId) =>
    (await loadProductQuantityLedgers(ctx.db, [productId])).get(productId);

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
    ).toMatchObject({ onHandUnits: null, quantityVariance: null });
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

    expect(await ledgerFor(prod.entityId)).toEqual({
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

    expect(await ledgerFor(coil.entityId)).toEqual({
      acquiredUnits: 1,
      exitedUnits: 0.5,
      expectedQuantity: 0.5,
      unknownAcquisitionLines: 0,
      unknownExitLines: 0,
      locationCount: 0,
    });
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

    await deleteExpenses(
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
