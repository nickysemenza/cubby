import {
  refreshNegativeAdjustmentShares,
  refreshOwnershipSnapshots,
  refreshPlannedLineTotals,
  refreshProductAveragePriceSnapshots,
  refreshSearchedSpend,
  refreshShipmentActivity,
} from "./db-migrate";
import { spendingCategoryAllocationSchema } from "@cubby/schemas/spending-classification";
import {
  moneyToMinor,
  nullableWholeCentToMinor,
} from "@cubby/schemas/values/money";
import { sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { expect, it } from "vite-plus/test";

import { refreshExpenseShares } from "~/domains/expense/server/repo/expense-share-store";
import { createPurchaseEventRecord } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { recordPrice } from "~/domains/price/server/repo/price";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import type { DerivedComputes } from "~/server/generic/derived/repo/compute";
import { requestTargetSweep } from "~/server/generic/derived/repo/write-capture";
import { sweepDerivedTargetPage } from "~/server/generic/derived/service/refresh";
import {
  captureBackgroundQueue,
  drainStoredDerived,
} from "~/server/testing/background-queue";
import {
  drainFixtureDerivedWrites,
  fixtureComputes,
} from "~/server/testing/derived-refresh";
import {
  createIngredientFixture,
  createProductFixture,
  createRecipeFixture,
  ingredientRef,
  makeProductInput,
  makeRecipeInput,
} from "~/server/testing/repo.fixtures";
import { derivedComputes } from "~/server/workflows/derived-computes";

const ctx = withTestDb();
it("refreshes an old shipment summary without a new carrier event", async () => {
  const db = getDb(ctx.db);
  const parcel = await insertFieldsFixture(ctx.db, "shipment", {
    name: "Example parcel",
    purpose: "incoming",
  });
  await db.execute(
    sql`insert into "ShipmentReadSnapshot" ("entityId","eventSummary") values (${parcel.id},'{"eventCount":0}') on conflict ("entityId") do update set "eventSummary"=excluded."eventSummary"`,
  );
  const missing = await insertFieldsFixture(ctx.db, "shipment", {
    name: "Unprojected parcel",
    purpose: "incoming",
  });
  await db.execute(
    sql`delete from "ShipmentReadSnapshot" where "entityId"=${missing.id}`,
  );
  await refreshShipmentActivity(db);
  const version = async () =>
    (
      await db.execute<{ version: string }>(
        sql`select version from "DerivedDirtyTarget" where compute='sweep:shipment.eventSummary'`,
      )
    ).rows[0]?.version;
  const before = await version();
  await refreshShipmentActivity(db);
  expect(await version()).not.toEqual(before);
  const queued = await db.execute<{ compute: string; op: string }>(
    sql`select compute,op from "DerivedDirtyTarget" where compute='sweep:shipment.eventSummary'`,
  );
  expect(queued.rows).toEqual([
    { compute: "sweep:shipment.eventSummary", op: "sweep" },
  ]);
  await sweepDerivedTargetPage(
    ctx.db,
    derivedComputes,
    "shipment.eventSummary",
    null,
  );
  const { rows } = await db.execute<{ eventSummary: unknown }>(
    sql`select "eventSummary" from "ShipmentReadSnapshot" where "entityId"=${parcel.id}`,
  );
  const rebuilt = await db.execute<{ eventSummary: unknown }>(
    sql`select "eventSummary" from "ShipmentReadSnapshot" where "entityId"=${missing.id}`,
  );
  expect(rebuilt.rows[0]?.eventSummary).toMatchObject({
    shipmentStatus: "created",
  });
  const refreshed = await version();
  await refreshShipmentActivity(db);
  expect(await version()).toEqual(refreshed);
  expect(rows[0]?.eventSummary).toMatchObject({
    eventCount: 0,
    shipmentStatus: "created",
    activityDate: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
  });
});

it("enqueues stale negative-adjustment ExpenseShares after deploy and becomes a no-op once refreshed", async () => {
  const db = getDb(ctx.db);
  const vendor = await insertFieldsFixture(ctx.db, "vendor", {
    name: "Synthetic refresh vendor",
  });
  const catA = await insertFieldsFixture(ctx.db, "spendingCategory", {
    name: "Synthetic refresh cat A",
  });
  const catB = await insertFieldsFixture(ctx.db, "spendingCategory", {
    name: "Synthetic refresh cat B",
  });

  // 1. Mixed purchase with returned principal whose tax share was persisted under old positive basis.
  const mixed = await createPurchaseEventRecord(ctx.db, "purchase", {
    vendorId: vendor.id,
    date: "2026-09-20",
  });
  await createPurchaseEventRecord(ctx.db, "expense", {
    name: "Kept item",
    cost: nullableWholeCentToMinor(10),
    date: "2026-09-20",
    lineKind: "principal",
    costType: "materials",
    trade: "other",
    future: false,
    purchaseId: mixed.id,
    spendingCategoryId: catA.id,
  });
  await createPurchaseEventRecord(ctx.db, "expense", {
    name: "Returned item",
    cost: nullableWholeCentToMinor(-5),
    date: "2026-09-20",
    lineKind: "principal",
    costType: "materials",
    trade: "other",
    future: false,
    purchaseId: mixed.id,
    spendingCategoryId: catB.id,
  });
  const mixedTax = await createPurchaseEventRecord(ctx.db, "expense", {
    name: "Returned tax",
    cost: nullableWholeCentToMinor(-0.5),
    date: "2026-09-20",
    lineKind: "tax",
    costType: "services",
    future: false,
    purchaseId: mixed.id,
  });

  // 2. Positive-only unanimous-category purchase whose VAT refund share had spendingCategoryId nulled.
  const vat = await createPurchaseEventRecord(ctx.db, "purchase", {
    vendorId: vendor.id,
    date: "2026-09-20",
  });
  await createPurchaseEventRecord(ctx.db, "expense", {
    name: "VAT kept item",
    cost: nullableWholeCentToMinor(20),
    date: "2026-09-20",
    lineKind: "principal",
    costType: "materials",
    trade: "other",
    future: false,
    purchaseId: vat.id,
    spendingCategoryId: catA.id,
  });
  const vatTax = await createPurchaseEventRecord(ctx.db, "expense", {
    name: "VAT refund",
    cost: nullableWholeCentToMinor(-2),
    date: "2026-09-20",
    lineKind: "tax",
    costType: "services",
    future: false,
    purchaseId: vat.id,
  });

  await refreshExpenseShares(ctx.db, [mixedTax.id, vatTax.id]);
  // Simulate pre-deploy materialized ExpenseShare rows under the old policy.
  await db.execute(
    sql`UPDATE "ExpenseShare" SET basis = ${spendingCategoryAllocationSchema.shape.basis.enum.positive}, "spendingCategoryId" = NULL WHERE "expenseId" = ${mixedTax.id}`,
  );
  await db.execute(
    sql`UPDATE "ExpenseShare" SET "spendingCategoryId" = NULL WHERE "expenseId" = ${vatTax.id}`,
  );
  await db.execute(sql`DELETE FROM "DerivedDirtyTarget"`);

  await refreshNegativeAdjustmentShares(db);
  const queued = await db.execute<{ entityId: string }>(
    sql`SELECT "entityId"::text AS "entityId" FROM "DerivedDirtyTarget" WHERE compute = 'table:Expense' ORDER BY "entityId"`,
  );
  expect(queued.rows.map((r) => r.entityId)).toEqual(
    [mixedTax.id, vatTax.id].sort(),
  );

  // Refresh shares under the new policy and clear dirty targets: re-running is a no-op.
  await refreshExpenseShares(ctx.db, [mixedTax.id, vatTax.id]);
  await db.execute(sql`DELETE FROM "DerivedDirtyTarget"`);
  await refreshNegativeAdjustmentShares(db);
  const after = await db.execute<{ entityId: string }>(
    sql`SELECT "entityId"::text AS "entityId" FROM "DerivedDirtyTarget" WHERE compute = 'table:Expense'`,
  );
  expect(after.rows).toEqual([]);
});

it("recomputes stored Purchase totals that still count a planned line", async () => {
  const db = getDb(ctx.db);
  const vendor = await insertFieldsFixture(ctx.db, "vendor", {
    name: "Planned total fixture",
  });
  const order = await createPurchaseEventRecord(ctx.db, "purchase", {
    vendorId: vendor.id,
    date: "2026-09-01",
    statedTotal: moneyToMinor(100),
    defaultTrade: "other",
  });
  for (const [cost, future] of [
    [100, false],
    [30, true],
  ] as const)
    await createPurchaseEventRecord(ctx.db, "expense", {
      name: "Synthetic line",
      cost: nullableWholeCentToMinor(cost),
      date: "2026-09-01",
      lineKind: "principal",
      costType: "services",
      trade: "other",
      future,
      purchaseId: order.id,
    });
  await drainStoredDerived(ctx.db);
  // What the previous Worker stored.
  await db.execute(
    sql`UPDATE "PurchaseReadSnapshot" SET "pricedExpenseTotalCents" = 13000 WHERE "purchaseId" = ${order.id}`,
  );

  await refreshPlannedLineTotals(db);
  await drainStoredDerived(ctx.db);
  const stored = await db.execute<{ total: string }>(
    sql`SELECT "pricedExpenseTotalCents"::text AS total FROM "PurchaseReadSnapshot" WHERE "purchaseId" = ${order.id}`,
  );
  expect(stored.rows).toEqual([{ total: "10000" }]);

  await refreshPlannedLineTotals(db);
  const again = await db.execute<{ entityId: string }>(
    sql`SELECT "entityId" FROM "DerivedDirtyTarget" WHERE compute = 'table:Purchase' AND "entityId" = ${order.id}`,
  );
  expect(again.rows).toEqual([]);
});

it("shows incurred totals in search after a line edit and after a deploy", async () => {
  const db = getDb(ctx.db);
  const sellerVendor = await insertFieldsFixture(ctx.db, "vendor", {
    name: "Searched spend seller fixture",
  });
  const brandVendor = await insertFieldsFixture(ctx.db, "vendor", {
    name: "Searched spend brand fixture",
  });
  const product = await insertFieldsFixture(ctx.db, "product", {
    name: "Searched spend item",
    brandId: brandVendor.id,
  });
  const order = await createPurchaseEventRecord(ctx.db, "purchase", {
    vendorId: sellerVendor.id,
    date: "2026-09-01",
    defaultTrade: "other",
  });
  const line = (cost: number, future: boolean) =>
    createPurchaseEventRecord(ctx.db, "expense", {
      name: "Synthetic line",
      cost: nullableWholeCentToMinor(cost),
      date: "2026-09-01",
      lineKind: "principal",
      costType: "materials",
      trade: "other",
      future,
      productId: product.id,
      purchaseId: order.id,
    });
  const readTotals = async () => {
    const { rows } = await db.execute<Record<string, number>>(sql`
      SELECT
        (SELECT ("fieldFacts" #>> '{fields,expenseTotal,result,decision,outcome,value}')::float8
          FROM "SearchDocument" WHERE "entityId" = ${order.id}) AS purchase,
        (SELECT ("fieldFacts" #>> '{fields,spend,result,decision,outcome,value}')::float8
          FROM "SearchDocument" WHERE "entityId" = ${sellerVendor.id}) AS seller,
        (SELECT "brandSpendCents"::float8 / 100
          FROM "VendorReadSnapshot" WHERE "vendorId" = ${brandVendor.id}) AS brand`);
    return rows[0];
  };
  const totals = async () => {
    await drainStoredDerived(ctx.db);
    return readTotals();
  };
  const paid = await line(100, false);
  expect(await totals()).toEqual({ purchase: 100, seller: 100, brand: 100 });
  await line(30, true);
  await db.execute(
    sql`UPDATE "Expense" SET "costMinor" = 12000 WHERE id = ${paid.id}`,
  );
  expect(await totals()).toEqual({ purchase: 120, seller: 120, brand: 120 });

  // Simulate stale values from the previous Worker on each distinct target path.
  await db.execute(sql`UPDATE "SearchDocument"
    SET "fieldFacts" = jsonb_set("fieldFacts", '{fields,expenseTotal,result,decision,outcome,value}', '150'::jsonb)
    WHERE "entityId" = ${order.id}`);
  await db.execute(sql`UPDATE "SearchDocument"
    SET "fieldFacts" = jsonb_set("fieldFacts", '{fields,spend,result,decision,outcome,value}', '150'::jsonb)
    WHERE "entityId" = ${sellerVendor.id}`);
  await db.execute(
    sql`UPDATE "VendorReadSnapshot" SET "brandSpendCents" = 15000 WHERE "vendorId" = ${brandVendor.id}`,
  );
  expect(await readTotals()).toEqual({
    purchase: 150,
    seller: 150,
    brand: 150,
  });
  await refreshSearchedSpend(db);
  expect(await totals()).toEqual({ purchase: 120, seller: 120, brand: 120 });

  await refreshSearchedSpend(db);
  const again = await db.execute<{ entityId: string }>(
    sql`SELECT "entityId" FROM "DerivedDirtyTarget" WHERE "entityId" IN (${order.id}, ${sellerVendor.id}, ${brandVendor.id})`,
  );
  expect(again.rows).toEqual([]);
});

it("enqueues ownership sweeps after deploy for pre-v3 snapshots and becomes a no-op once swept", async () => {
  const db = getDb(ctx.db);
  const product = await insertFieldsFixture(ctx.db, "product", {
    name: "Ownership sweep fixture item",
  });
  const loc = await insertFieldsFixture(ctx.db, "location", {
    name: "Ownership sweep shelf",
    type: "shelf",
  });
  const entry = await insertFieldsFixture(ctx.db, "inventory", {
    productId: product.id,
    locationId: loc.id,
    amountValue: 1,
    amountUnit: "count",
  });
  await drainStoredDerived(ctx.db);

  // Simulate pre-deploy snapshots lacking ruleVersion and carrying legacy payment_disabled.
  await db.execute(
    sql`UPDATE "ProductReadSnapshot" SET ownership = '{"owners":[],"ownerFilters":[]}'::jsonb WHERE "entityId" = ${product.id}`,
  );
  await db.execute(
    sql`UPDATE "InventoryReadSnapshot" SET ownership = jsonb_set(ownership - 'ruleVersion', '{steps}', '[{"source":"inherited_payment_account","reason":"payment_disabled","effect":"blocked","observed":[],"owner":null,"decides":true,"ref":null}]'::jsonb) WHERE "entityId" = ${entry.id}`,
  );
  await db.execute(sql`DELETE FROM "DerivedDirtyTarget"`);

  const readOwnershipSweeps = () =>
    db.execute<{
      compute: string;
      op: string;
      version: string;
      dirtyAt: string;
    }>(
      sql`SELECT compute, op, version::text AS version, "dirtyAt"::text AS "dirtyAt" FROM "DerivedDirtyTarget" WHERE compute IN ('sweep:product.ownership', 'sweep:inventory.ownership') ORDER BY compute`,
    );

  await refreshOwnershipSnapshots(db);
  const queued = await readOwnershipSweeps();
  expect(queued.rows.map(({ compute, op }) => ({ compute, op }))).toEqual([
    { compute: "sweep:inventory.ownership", op: "sweep" },
    { compute: "sweep:product.ownership", op: "sweep" },
  ]);

  // Repeated after-deploy calls before completion preserve pending sweep versions and dirtyAt.
  await refreshOwnershipSnapshots(db);
  const repeated = await readOwnershipSweeps();
  expect(repeated.rows).toEqual(queued.rows);

  await sweepDerivedTargetPage(
    ctx.db,
    derivedComputes,
    "product.ownership",
    null,
  );
  await sweepDerivedTargetPage(
    ctx.db,
    derivedComputes,
    "inventory.ownership",
    null,
  );
  await db.execute(sql`DELETE FROM "DerivedDirtyTarget"`);

  await refreshOwnershipSnapshots(db);
  const after = await db.execute<{ compute: string }>(
    sql`SELECT compute FROM "DerivedDirtyTarget" WHERE compute IN ('sweep:product.ownership', 'sweep:inventory.ownership')`,
  );
  expect(after.rows).toEqual([]);
});

it("guarantees a full pass under new code even across an in-progress partial sweep, refreshes recipe totals, and stays idempotent across deploys", async () => {
  const queue = captureBackgroundQueue();
  try {
    const db = getDb(ctx.db);
    const ingredient = await createIngredientFixture(
      ctx.db,
      { name: "Synthetic sweep herb" },
      ctx.actor,
    );
    const createdProducts = [
      await createProductFixture(
        ctx.db,
        makeProductInput({ name: "Synthetic sweep product A" }),
        ctx.actor,
      ),
      await createProductFixture(
        ctx.db,
        makeProductInput({ name: "Synthetic sweep product B" }),
        ctx.actor,
      ),
      await createProductFixture(
        ctx.db,
        makeProductInput({ name: "Synthetic sweep product C" }),
        ctx.actor,
      ),
    ];
    // Sort by UUID so `firstProduct` is guaranteed to land on page 1 of a 1-row keyset sweep.
    const ordered = [...createdProducts].sort((a, b) =>
      a.entityId.localeCompare(b.entityId),
    );
    const firstProduct = ordered[0]!;
    await db.execute(
      sql`UPDATE "Product" SET "ingredientId" = ${ingredient.entityId}::uuid WHERE id = ${firstProduct.entityId}::uuid`,
    );
    await recordPrice(
      ctx.db,
      {
        productId: firstProduct.id,
        vendorId: null,
        price: 2,
        amount: { value: 1, unit: "each" },
        seenOn: "2026-04-01",
        estimated: false,
        sourceUrl: null,
        note: null,
      },
      ctx.actor,
    );
    await recordPrice(
      ctx.db,
      {
        productId: firstProduct.id,
        vendorId: null,
        price: 6,
        amount: { value: 1, unit: "each" },
        seenOn: "2026-04-02",
        estimated: false,
        sourceUrl: null,
        note: null,
      },
      ctx.actor,
    );
    const recipe = await createRecipeFixture(
      ctx.db,
      makeRecipeInput({
        name: "Synthetic sweep recipe",
        sections: [
          {
            name: null,
            ingredients: [
              {
                ...ingredientRef(ingredient.id),
                amounts: [{ value: 1, unit: "each" }],
              },
            ],
          },
        ],
      }),
      ctx.actor,
    );
    await drainFixtureDerivedWrites(ctx.db);

    // 1-record pages so the 3 products span 3 sweep pages.
    const pagedComputes: DerivedComputes = Object.fromEntries(
      Object.entries(fixtureComputes).map(([key, adapter]) => [
        key,
        typeof adapter === "function"
          ? Object.assign(
              (targetDb: typeof ctx.db, ids: readonly string[]) =>
                adapter(targetDb, ids),
              { preparationBatchSize: 1 },
            )
          : { ...adapter, preparationBatchSize: 1 },
      ]),
    );

    const sweepToEnd = async (
      target: string,
      cursor: Parameters<typeof sweepDerivedTargetPage>[3] = null,
    ) => {
      let current = cursor;
      for (let page = 0; page < 20; page++) {
        const res = await sweepDerivedTargetPage(
          ctx.db,
          pagedComputes,
          target,
          current,
        );
        if (res.done) return;
        current = res.cursor;
      }
      throw new Error(`Sweep did not finish for ${target}`);
    };

    // Simulate pre-deploy state: old snapshots lack `averagePrices`, recipe totals still hold old $6 cost,
    // and whole-table sweeps for product.price and product.readFacts have already published page 1.
    await db.execute(
      sql`UPDATE "ProductReadSnapshot"
          SET "priceDecision" = jsonb_set("priceDecision", '{evidence}', ("priceDecision"->'evidence') - 'averagePrices'),
              "readFacts" = jsonb_set("readFacts", '{pricing}', ("readFacts"->'pricing') - 'averagePrices')`,
    );
    await db.execute(
      sql`UPDATE "Recipe"
          SET totals = jsonb_set(totals, '{cost,lower}', '6'::jsonb)
          WHERE id = ${recipe.entityId}::uuid`,
    );
    await db.execute(sql`DELETE FROM "DerivedDirtyTarget"`);

    await requestTargetSweep(ctx.db, "product.price");
    await requestTargetSweep(ctx.db, "product.readFacts");
    const preDeployPricePage1 = await sweepDerivedTargetPage(
      ctx.db,
      pagedComputes,
      "product.price",
      null,
    );
    const preDeployReadFactsPage1 = await sweepDerivedTargetPage(
      ctx.db,
      pagedComputes,
      "product.readFacts",
      null,
    );
    expect(preDeployPricePage1.done).toBe(false);
    expect(preDeployReadFactsPage1.done).toBe(false);
    // Page 1 ran under the previous Worker, so page 1's snapshot still has no `averagePrices`.
    await db.execute(
      sql`UPDATE "ProductReadSnapshot"
          SET "priceDecision" = jsonb_set("priceDecision", '{evidence}', ("priceDecision"->'evidence') - 'averagePrices'),
              "readFacts" = jsonb_set("readFacts", '{pricing}', ("readFacts"->'pricing') - 'averagePrices')
          WHERE "entityId" = ${firstProduct.entityId}::uuid`,
    );

    const readSweeps = () =>
      db.execute<{
        compute: string;
        op: string;
        version: string;
      }>(
        sql`SELECT compute, op, version::text AS version
            FROM "DerivedDirtyTarget"
            WHERE compute IN ('sweep:product.price', 'sweep:product.readFacts', 'sweep:recipe.totals')
            ORDER BY compute`,
      );

    // Deploy runs after-deploy migration while the partial sweeps are in flight.
    await refreshProductAveragePriceSnapshots(db);

    // The pre-deploy chains finish their remaining pages (pages 2..3) with their old cursor.upTo.
    await sweepToEnd("product.price", preDeployPricePage1.cursor);
    await sweepToEnd("product.readFacts", preDeployReadFactsPage1.cursor);

    // The migration's bumped sweep markers must still be pending so page 1 is not stranded.
    expect((await readSweeps()).rows.map(({ compute }) => compute)).toEqual(
      expect.arrayContaining([
        "sweep:product.price",
        "sweep:product.readFacts",
      ]),
    );

    // Follow-up chains sweep all 3 pages under new code and cascade to recipe.totals (no manual deletes!).
    await sweepToEnd("product.price", null);
    await sweepToEnd("product.readFacts", null);
    expect((await readSweeps()).rows.map(({ compute }) => compute)).toContain(
      "sweep:recipe.totals",
    );
    await sweepToEnd("recipe.totals", null);

    // Every sweep marker settled on its own.
    expect((await readSweeps()).rows).toEqual([]);

    // Every product (including page 1 and unpriced products) carries an `averagePrices` array.
    const snapshots = await db.execute<{
      entityId: string;
      priceAvg: unknown;
      readFactsAvg: unknown;
    }>(
      sql`SELECT "entityId"::text AS "entityId",
                 "priceDecision"->'evidence'->'averagePrices' AS "priceAvg",
                 "readFacts"->'pricing'->'averagePrices' AS "readFactsAvg"
          FROM "ProductReadSnapshot"
          ORDER BY "entityId"`,
    );
    expect(snapshots.rows).toHaveLength(3);
    for (const row of snapshots.rows) {
      expect(Array.isArray(row.priceAvg)).toBe(true);
      expect(Array.isArray(row.readFactsAvg)).toBe(true);
    }
    const page1Snapshot = snapshots.rows.find(
      (row) => row.entityId === firstProduct.entityId,
    );
    expect(page1Snapshot?.priceAvg).toEqual([
      { unit: "each", price: 4, count: 2, estimated: false },
    ]);
    expect(page1Snapshot?.readFactsAvg).toEqual([
      { unit: "each", price: 4, count: 2, estimated: false },
    ]);

    // Dependent recipe.totals updated to the $4 average of $2 and $6.
    const storedRecipe = await db.execute<{ cost: number | null }>(
      sql`SELECT (totals #>> '{cost,lower}')::float8 AS cost FROM "Recipe" WHERE id = ${recipe.entityId}::uuid`,
    );
    expect(storedRecipe.rows[0]?.cost).toBe(4);

    // Subsequent deploys after completion are complete no-ops.
    await refreshProductAveragePriceSnapshots(db);
    expect((await readSweeps()).rows).toEqual([]);
  } finally {
    queue.restore();
  }
});
