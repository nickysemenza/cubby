import { productQuantityUnitSchema } from "@cubby/schemas/expense-fields";
import type {
  ExpenseId,
  LedgerPartyId,
  ProductId,
  PurchaseId,
} from "@cubby/schemas/identifiers";
import {
  shipmentSalesOutput,
  type ShipmentPurpose,
} from "@cubby/schemas/shipment-fields";
import { sql } from "drizzle-orm";
import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { expect, it } from "vite-plus/test";

import { seedBankTransaction } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import { createPurchaseEventRecord } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { linkExpensesToPurchase } from "~/domains/purchase/server/repo/purchase";
import { refreshPurchaseReadSnapshots } from "~/domains/purchase/server/repo/purchase-read-snapshot";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import {
  derivedDirtyTarget,
  financialTransactionAllocation,
  shipment,
} from "~/server/db/schema";

import { shipmentScaffold } from "./entity-repository";
import { readShipmentSales } from "./sales";

const ctx = withTestDb();

it("counts booked sales once and uses the same member for shipment rows and filters", async () => {
  const db = getDb(ctx.db);
  const seller = await insertFieldsFixture(ctx.db, "ledgerParty", {
    name: "Synthetic seller",
    kind: "member",
  });
  const buyer = await insertFieldsFixture(ctx.db, "ledgerParty", {
    name: "Synthetic buyer",
    kind: "member",
  });
  const vendor = await insertFieldsFixture(ctx.db, "vendor", {
    name: "Synthetic marketplace",
  });
  const makeProduct = (name: string) =>
    insertFieldsFixture(ctx.db, "product", { name, kind: "durable" });
  const lenses = await makeProduct("Synthetic optical lenses");
  const stand = await makeProduct("Synthetic stand");
  const unpriced = await makeProduct("Synthetic coat");
  const credits = await makeProduct("Synthetic credit item");

  const order = (
    date: string,
    displayLabel: string | null = null,
    purchaserOverrideId: LedgerPartyId | null = null,
  ) =>
    createPurchaseEventRecord(ctx.db, "purchase", {
      date,
      vendorId: vendor.id,
      purchaserOverrideId,
      displayLabel,
    });
  const item = (
    purchaseId: PurchaseId,
    name: string,
    date: string,
    cost: bigint,
    productId: ProductId,
    productQuantity: number,
    extras: Pick<
      Parameters<typeof createPurchaseEventRecord<"expense">>[2],
      "notes" | "offsetsExpenseId" | "future"
    > = {},
  ) =>
    createPurchaseEventRecord(ctx.db, "expense", {
      purchaseId,
      name,
      date,
      cost,
      productId,
      productQuantity,
      costType: "materials",
      economicRole: "vendor",
      lineKind: "principal",
      ...extras,
    });
  const parcel = (
    name: string,
    purpose: ShipmentPurpose,
    purchaseId?: PurchaseId,
  ) => insertFieldsFixture(ctx.db, "shipment", { name, purpose, purchaseId });

  const acquired = await order("2026-01-10", "Synthetic acquisition", buyer.id);
  const lensesCost = await item(
    acquired.id,
    "Optical lenses",
    "2026-01-10",
    9000n,
    lenses.id,
    3,
  );
  const standCost = await item(
    acquired.id,
    "Stand",
    "2026-01-10",
    4500n,
    stand.id,
    1,
  );
  const incoming = await parcel("Incoming box", "incoming", acquired.id);
  const returned = await parcel("Return label", "return", acquired.id);
  const unknownDirection = await parcel(
    "Unknown linked box",
    "unknown",
    acquired.id,
  );
  const unlinked = await parcel("Unlinked label", "incoming");

  const combo = await order("2026-02-12", "Sale: Synthetic bundle", seller.id);
  await item(combo.id, "Optical lenses", "2026-02-12", -8500n, lenses.id, -2);
  await item(combo.id, "Stand", "2026-02-12", -2500n, stand.id, -1);
  await item(
    combo.id,
    "Duplicated zero-dollar disposal",
    "2026-02-12",
    0n,
    lenses.id,
    -2,
  );
  const one = await parcel("First outbound box", "outgoing", combo.id);
  const two = await parcel("Second outbound box", "outgoing", combo.id);
  const fee = (
    lineKind: "fee" | "shipping" | "tax",
    cost: bigint,
    offsetsExpenseId?: ExpenseId,
  ) =>
    createPurchaseEventRecord(ctx.db, "expense", {
      purchaseId: combo.id,
      name: `Synthetic ${lineKind}`,
      date: "2026-02-12",
      cost,
      lineKind,
      offsetsExpenseId,
      costType: "materials",
      economicRole: "vendor",
    });
  await fee("fee", 1200n);
  await fee("shipping", 300n);
  await fee("shipping", -800n);
  const reversed = await fee("fee", 500n);
  await fee("fee", -500n, reversed.id);
  await fee("tax", 200n);

  const income = await order("2026-03-10", null, buyer.id);
  await item(income.id, "Remaining lens", "2026-03-10", -5000n, lenses.id, -1);
  const depositAccount = await insertFieldsFixture(ctx.db, "financialAccount", {
    name: "Synthetic bank account",
    identity: { kind: "bank_account", accountType: "checking" },
  });
  const deposit = await seedBankTransaction(ctx.db, {
    accountId: depositAccount.id,
    amount: -5000n,
    transactionDate: "2026-03-10",
    postedDate: "2026-03-10",
    kind: "income",
    status: "posted",
    merchant: "Synthetic deposit",
  });
  await db.insert(financialTransactionAllocation).values({
    transactionId: deposit.id,
    purchaseId: income.id,
    amountMinor: -5000n,
  });
  const pickup = await order("2026-03-11", "Synthetic pickup");
  await item(pickup.id, "Coat", "2026-03-11", -3000n, unpriced.id, -1, {
    notes: "Sold at pickup",
  });

  const listing = await order(
    "2026-04-01",
    "Synthetic item for sale",
    buyer.id,
  );
  await item(listing.id, "Sale price", "2026-04-01", -100n, credits.id, -1);
  const unrelated = await parcel(
    "Unrelated outgoing box",
    "outgoing",
    listing.id,
  );
  const deskReturn = await order("2026-04-01", "Sale: Desk");
  await item(
    deskReturn.id,
    "Desk return",
    "2026-04-01",
    -500n,
    credits.id,
    -1,
    {
      notes: "Sold by Synthetic Vendor",
    },
  );
  const vendorCredit = await order("2026-04-01");
  await item(vendorCredit.id, "Desk", "2026-04-01", -500n, credits.id, -1, {
    notes: "Sold by Synthetic Vendor",
  });

  const refund = await order(
    "2026-04-02",
    "Sale: refund for return",
    seller.id,
  );
  await item(
    refund.id,
    "Sold item refund",
    "2026-04-02",
    -200n,
    credits.id,
    -1,
  );
  const offset = await order("2026-04-03", "Sale: offset example", seller.id);
  const original = await item(
    acquired.id,
    "Original item",
    "2026-01-10",
    100n,
    credits.id,
    1,
  );
  await item(offset.id, "Offset expense", "2026-04-03", -100n, credits.id, -1, {
    offsetsExpenseId: original.id,
  });
  const disposal = await order("2026-04-04", "Sale: write-off", seller.id);
  await item(disposal.id, "Discarded item", "2026-04-04", 0n, credits.id, -1);
  const netPositive = await order(
    "2026-04-05",
    "Sale: net positive counterexample",
    seller.id,
  );
  await item(netPositive.id, "Credit", "2026-04-05", -100n, credits.id, -1);
  await item(
    netPositive.id,
    "Main purchase",
    "2026-04-05",
    200n,
    credits.id,
    1,
  );

  const result = shipmentSalesOutput.parse(await readShipmentSales(ctx.db, {}));
  expect(result.sales.map(({ purchase }) => purchase.id)).toEqual([
    pickup.shortcode,
    income.shortcode,
    combo.shortcode,
  ]);
  expect(result.summary).toEqual({
    count: 3,
    knownCount: 2,
    netMinor: 18100,
    gainMinor: 1600,
  });
  expect(result.sales[2]).toMatchObject({
    seller: { id: seller.shortcode },
    soldForMinor: 11000,
    feesMinor: 700,
    otherMinor: 200,
    netMinor: 10100,
    paidMinor: 10500,
    gainMinor: -400,
    acquisitionLines: expect.arrayContaining([
      { id: lensesCost.shortcode, name: "Optical lenses" },
      { id: standCost.shortcode, name: "Stand" },
    ]),
    shipments: [
      { id: one.shortcode, name: one.name },
      { id: two.shortcode, name: two.name },
    ],
  });
  expect(result.sales[2]?.items).toHaveLength(2);
  expect(result.sales[1]).toMatchObject({
    soldForMinor: 5000,
    paidMinor: 3000,
    gainMinor: 2000,
    shipments: [],
  });
  expect(result.sales[0]).toMatchObject({
    pickup: true,
    seller: null,
    paidMinor: null,
    gainMinor: null,
  });

  expect(
    (await readShipmentSales(ctx.db, { seller: seller.shortcode })).summary,
  ).toEqual({ count: 1, knownCount: 1, netMinor: 10100, gainMinor: -400 });
  expect(
    (await readShipmentSales(ctx.db, { seller: buyer.shortcode })).summary,
  ).toEqual({ count: 1, knownCount: 1, netMinor: 5000, gainMinor: 2000 });
  expect(
    (await readShipmentSales(ctx.db, { seller: "unknown" })).summary,
  ).toEqual({ count: 1, knownCount: 0, netMinor: 3000, gainMinor: null });

  await createPurchaseEventRecord(ctx.db, "expense", {
    purchaseId: income.id,
    name: "Unexplained synthetic credit",
    date: "2026-03-10",
    cost: -200n,
    lineKind: "other_adjustment",
    costType: "materials",
    economicRole: "vendor",
  });
  const mixed = await readShipmentSales(ctx.db, { seller: buyer.shortcode });
  expect(mixed.sales[0]).toMatchObject({
    soldForMinor: 5000,
    otherMinor: -200,
    netMinor: 5200,
    paidMinor: 3000,
    gainMinor: null,
  });
  expect(mixed.summary).toEqual({
    count: 1,
    knownCount: 0,
    netMinor: 5200,
    gainMinor: null,
  });

  await db.execute(sql`
    UPDATE "Expense" SET "productQuantityUnit" = ${productQuantityUnitSchema.enum.pound}
    WHERE id = ${lensesCost.id}
  `);
  const measured = await readShipmentSales(ctx.db, {
    seller: seller.shortcode,
  });
  expect(measured.sales[0]).toMatchObject({
    paidMinor: null,
    gainMinor: null,
  });

  const expectAttribution = async () => {
    const expected = new Map([
      [one.shortcode, seller.shortcode],
      [two.shortcode, seller.shortcode],
      [incoming.shortcode, buyer.shortcode],
      [returned.shortcode, null],
      [unknownDirection.shortcode, null],
      [unlinked.shortcode, null],
      [unrelated.shortcode, null],
    ]);
    const expectedNames = new Map([
      [one.shortcode, seller.name],
      [two.shortcode, seller.name],
      [incoming.shortcode, buyer.name],
      [returned.shortcode, null],
      [unknownDirection.shortcode, null],
      [unlinked.shortcode, null],
      [unrelated.shortcode, null],
    ]);
    const { data: rows } = await shipmentScaffold.read(ctx.db, {
      filters: {},
      sorts: [],
      pagination: { pageIndex: 0, pageSize: 20 },
      projection: ["id", "purchaserId", "purchaserName"],
    });
    expect(new Map(rows.map((row) => [row.id, row.purchaserId]))).toEqual(
      expected,
    );
    expect(new Map(rows.map((row) => [row.id, row.purchaserName]))).toEqual(
      expectedNames,
    );
    const listed = async (
      filters: Parameters<typeof shipmentScaffold.prepareWhere>[1],
    ) =>
      (
        await db
          .select({ id: shipment.id })
          .from(shipment)
          .where(await shipmentScaffold.prepareWhere(ctx.db, filters))
      )
        .map(({ id }) => id)
        .toSorted();
    expect(await listed({ purchaserId: [seller.shortcode] })).toEqual(
      [one.id, two.id].toSorted(),
    );
    expect(await listed({ purchaserId: [buyer.shortcode] })).toEqual([
      incoming.id,
    ]);
    expect(await listed({ purchaserIdPresenceFilter: "none" })).toEqual(
      [returned.id, unknownDirection.id, unlinked.id, unrelated.id].toSorted(),
    );
  };
  await expectAttribution();
  await refreshPurchaseReadSnapshots(ctx.db, [
    acquired.id,
    combo.id,
    listing.id,
  ]);
  await db.delete(derivedDirtyTarget);
  await expectAttribution();

  const recorded = [];
  for (const { label, name } of [
    { label: null, name: "Scarf selling" },
    { label: null, name: "Jacket sold" },
    { label: null, name: "Travel bag — sale" },
    { label: "Tripod sale — completed", name: "Tripod" },
    { label: "No returns or refunds", name: "Sold garbage disposal" },
  ]) {
    const sale = await order("2026-07-15", label);
    await item(sale.id, name, "2026-07-15", -100n, credits.id, -1);
    recorded.push(sale.shortcode);
  }
  expect(
    (await readShipmentSales(ctx.db, {})).sales.map(
      ({ purchase }) => purchase.id,
    ),
  ).toEqual(expect.arrayContaining(recorded));
});

it("uses dated, active stock movements and only matches one discard per sale line", async () => {
  const vendor = await insertFieldsFixture(ctx.db, "vendor", {
    name: "Synthetic marketplace",
  });
  const stock = await insertFieldsFixture(ctx.db, "product", {
    name: "Synthetic clamp",
    kind: "durable",
  });
  const order = (date: string, cancelled = false) =>
    createPurchaseEventRecord(ctx.db, "purchase", {
      date,
      vendorId: vendor.id,
      lifecycleDisposition: cancelled ? "cancelled" : "active",
    });
  const item = (
    purchaseId: PurchaseId,
    name: string,
    date: string,
    cost: bigint,
    productQuantity: number | null,
  ) =>
    createPurchaseEventRecord(ctx.db, "expense", {
      purchaseId,
      name,
      date,
      cost,
      productId: stock.id,
      productQuantity,
      costType: "materials",
      economicRole: "vendor",
      lineKind: "principal",
    });

  const acquired = await order("2026-01-01");
  await item(acquired.id, "Clamps", "2026-03-01", 1000n, 5);
  const cancelled = await order("2026-01-02", true);
  await item(cancelled.id, "Cancelled acquisition", "2026-01-02", 700n, null);
  const sold = await order("2026-01-03");
  await item(sold.id, "Sold clamp", "2026-01-03", -300n, -1);
  await item(sold.id, "Duplicate discard", "2026-01-03", 0n, -1);
  await item(sold.id, "Separate discard", "2026-01-03", 0n, -1);
  const next = await order("2026-01-04");
  await item(next.id, "Sold remaining clamps", "2026-01-04", -800n, -4);
  const restocked = await order("2026-01-05");
  await item(restocked.id, "New clamps", "2026-01-05", 600n, 2);
  const concession = await order("2026-01-06");
  await item(concession.id, "Partial refund", "2026-01-06", -50n, 0);
  const discounted = await order("2026-01-07");
  await item(discounted.id, "Sold clamps", "2026-01-07", -700n, -2);
  const replenished = await order("2026-01-08");
  await item(replenished.id, "Additional clamps", "2026-01-08", 900n, 3);
  const known = await order("2026-01-09");
  await item(known.id, "Sold clamp", "2026-01-09", -400n, -1);
  const unknown = await order("2026-01-10");
  await item(unknown.id, "Unknown quantity out", "2026-01-10", -100n, null);
  const latest = await order("2026-01-11");
  await item(latest.id, "Sold clamp", "2026-01-11", -400n, -1);

  const result = shipmentSalesOutput.parse(await readShipmentSales(ctx.db, {}));
  expect(result.sales).toMatchObject([
    { purchase: { id: latest.shortcode }, paidMinor: null, gainMinor: null },
    { purchase: { id: known.shortcode }, paidMinor: 300, gainMinor: 100 },
    {
      purchase: { id: discounted.shortcode },
      paidMinor: null,
      gainMinor: null,
    },
    { purchase: { id: next.shortcode }, paidMinor: null, gainMinor: null },
    { purchase: { id: sold.shortcode }, paidMinor: 200, gainMinor: 100 },
  ]);
});

it("requires corroboration for an unitemized payout and preserves outbound attribution", async () => {
  const vendor = await insertFieldsFixture(ctx.db, "vendor", {
    name: "Synthetic payout vendor",
  });
  const seller = await insertFieldsFixture(ctx.db, "ledgerParty", {
    name: "Synthetic seller",
    kind: "member",
  });
  const account = await insertFieldsFixture(ctx.db, "financialAccount", {
    name: "Synthetic bank account",
    identity: { kind: "bank_account", accountType: "checking" },
    ledgerPartyId: seller.id,
  });
  const product = await insertFieldsFixture(ctx.db, "product", {
    name: "Synthetic furniture",
    kind: "durable",
  });
  const date = "2026-07-13";
  const examples = [
    { name: "Jig selling", kind: "income", included: true },
    {
      name: "Sold desk",
      kind: "income",
      lineKind: "unclassified",
      included: true,
    },
    { name: "Consulting income", kind: "income", lineKind: "principal" },
    { name: "For sale — vise", kind: "income" },
    { name: "Sale price", kind: "income", quantified: true },
    { name: "Sold chair refund", kind: "income" },
    { name: "Sold bookshelf", kind: "refund", quantified: true },
    { name: "Sold dresser" },
  ] as const;
  const expected = new Map<string, string>();
  const expectedAttribution = new Map();

  for (const [index, example] of examples.entries()) {
    const orderId = `synthetic-payout-${index}`;
    const purchase = await createPurchaseEventRecord(ctx.db, "purchase", {
      date,
      orderId,
      vendorId: vendor.id,
      purchaserOverrideId: seller.id,
    });
    const { output: proceeds } = await createRepoEntity(ctx, "expense", {
      date,
      name: example.name,
      trade: "other",
      costType: "tools",
      cost: -100,
      vendor: vendor.name,
      orderId,
      future: false,
      ...("lineKind" in example ? { lineKind: example.lineKind } : {}),
      ...("quantified" in example
        ? { productId: product.shortcode, productQuantity: -1 }
        : {}),
    });
    expect(proceeds.lineKind).toBe(
      "lineKind" in example ? example.lineKind : "principal",
    );
    await linkExpensesToPurchase(
      ctx.db,
      { purchaseId: purchase.shortcode, expenseIds: [proceeds.id] },
      ctx.actor,
    );
    if ("kind" in example) {
      const deposit = await seedBankTransaction(ctx.db, {
        accountId: account.id,
        amount: -10000n,
        transactionDate: date,
        postedDate: date,
        kind: example.kind,
        status: "posted",
        merchant: vendor.name,
      });
      await getDb(ctx.db).insert(financialTransactionAllocation).values({
        transactionId: deposit.id,
        purchaseId: purchase.id,
        amountMinor: -10000n,
      });
    }
    const parcel = await insertFieldsFixture(ctx.db, "shipment", {
      name: "Outgoing parcel",
      purpose: "outgoing",
      purchaseId: purchase.id,
    });
    const included = "included" in example;
    expectedAttribution.set(
      parcel.shortcode,
      included ? seller.shortcode : null,
    );
    if (included) expected.set(purchase.shortcode, proceeds.id);
  }

  const result = shipmentSalesOutput.parse(
    await readShipmentSales(ctx.db, { seller: seller.shortcode }),
  );
  expect(result.summary).toEqual({
    count: 2,
    knownCount: 0,
    netMinor: 20000,
    gainMinor: null,
  });
  expect(new Set(result.sales.map(({ purchase }) => purchase.id))).toEqual(
    new Set(expected.keys()),
  );
  for (const sale of result.sales) {
    expect(sale).toMatchObject({
      seller: { id: seller.shortcode },
      items: [
        { expense: { id: expected.get(sale.purchase.id) }, quantity: null },
      ],
      soldForMinor: 10000,
      paidMinor: null,
      gainMinor: null,
    });
  }
  const { data } = await shipmentScaffold.read(ctx.db, {
    filters: {},
    sorts: [],
    pagination: { pageIndex: 0, pageSize: 20 },
    projection: ["id", "purchaserId"],
  });
  expect(new Map(data.map((row) => [row.id, row.purchaserId]))).toEqual(
    expectedAttribution,
  );
});
