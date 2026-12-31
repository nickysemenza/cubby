import {
  type FinancialAccountId,
  type FinancialTransactionId,
  type LedgerPartyId,
  parseEntityId,
  parseShortcodeFor,
  type VendorId,
} from "@cubby/schemas/identifiers";
import { recordSourceTransactionRecordsInput } from "@cubby/schemas/source-transaction-record";
import { and, eq, inArray, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { updateExpense } from "~/domains/expense/server/repo/crud";
import { convergeFinanceDuplicatesPage } from "~/domains/financial-transaction/server/operations/converge-finance-duplicates";
import { seedBankTransaction } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import { createPurchaseEventRecords } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { reconcileBankTransaction } from "~/domains/financial-transaction/server/repo/reconcile-bank-transaction";
import { SETTLEMENT_ADJUSTMENT_FIELD } from "~/domains/purchase-money/server/policy/cross-store-merge";
import { appendOrderEvidence } from "~/domains/purchase-money/server/repo/order-evidence";
import { reconcilePurchaseOrder } from "~/domains/purchase-money/server/repo/reconcile-purchase-order";
import { sourceOrderKey } from "~/domains/purchase-money/server/repo/source-order-key";
import { recordSourceTransactionRecords } from "~/domains/transaction-import/server/repo/source-transaction-record";
import { merchantVendorInferenceFor } from "~/domains/vendor/server/repo/merchant-vendor-inference";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  entityAttachment,
  expense,
  expenseAttribution,
  financialAccount,
  financialTransaction,
  financialTransactionAllocation,
  importSourceClaim,
  importSourceOrder,
  purchase,
  purchasePaymentEvidence,
  sourceOrderObservation,
  sourceTransactionRecord,
  vendor,
} from "~/server/db/schema";
import {
  decision,
  decisionCurrentState,
} from "~/server/db/tables/field-provenance";
import { insertWithShortcode as insertRawWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";

import { foldPurchasePair, mergePurchases } from "./purchase";

const ORDER_DATE = "2026-09-10";
const BANK_MERCHANT = "SYNTHETIC PAY GATEWAY 901";

const codeOf = (row: { shortcode: string }) =>
  parseShortcodeFor("purchase", row.shortcode);

async function totalLiveSpendMinor(db: Database): Promise<bigint> {
  const rows = await getDb(db)
    .select({ cost: expense.cost })
    .from(expense)
    .where(and(notDeleted(expense), eq(expense.future, false)));
  return rows.reduce((sum, row) => sum + (row.cost ?? 0n), 0n);
}

async function liveAllocationsFor(
  db: Database,
  transactionIds: readonly FinancialTransactionId[],
) {
  return getDb(db)
    .select({
      transactionId: financialTransactionAllocation.transactionId,
      purchaseId: financialTransactionAllocation.purchaseId,
      amountMinor: financialTransactionAllocation.amountMinor,
      confirmsMerchant: financialTransactionAllocation.confirmsMerchant,
    })
    .from(financialTransactionAllocation)
    .where(
      and(
        inArray(financialTransactionAllocation.transactionId, [
          ...transactionIds,
        ]),
        notDeleted(financialTransactionAllocation),
      ),
    );
}

async function assertNoOrphanedLiveExpenses(db: Database) {
  const orphans = await getDb(db)
    .select({ id: expense.id })
    .from(expense)
    .leftJoin(purchase, eq(purchase.id, expense.purchaseId))
    .where(
      and(
        notDeleted(expense),
        sql`(${expense.purchaseId} IS NULL OR ${purchase.id} IS NULL OR ${purchase.deletedAt} IS NOT NULL)`,
      ),
    );
  expect(orphans).toEqual([]);
}

describe("cross-store purchase merge", () => {
  const ctx = withTestDb();

  const merge = (
    keep: { shortcode: string },
    donors: readonly { shortcode: string }[],
    options: { sameOrder?: boolean } = {},
  ) =>
    mergePurchases(
      ctx.db,
      { keepId: codeOf(keep), mergeIds: donors.map(codeOf), ...options },
      ctx.actor,
    );

  async function seedWorld() {
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic Member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const orderStore = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Order Store",
    });
    const bankStore = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Pay Gateway",
    });
    const cardAccount = await insertWithShortcode(ctx.db, "financialAccount", {
      name: "Synthetic Card",
      ledgerPartyId: party.id,
      identity: { kind: "credit_card", network: "visa" },
      cardNumbers: [
        {
          last4: "4242",
          kind: "primary",
          validFrom: null,
          validTo: null,
          note: null,
        },
      ],
      sourceAliases: [
        {
          source: "monarch",
          alias: "Synthetic Card",
          externalAccountId: "synthetic-card-acct",
        },
      ],
      notes: null,
    });
    return { party, orderStore, bankStore, cardAccount };
  }

  async function seedOrder(
    world: Awaited<ReturnType<typeof seedWorld>>,
    input: {
      vendorId?: VendorId;
      orderId: string | null;
      lines: readonly {
        name: string;
        costMinor: bigint | null;
        lineKind?: "principal" | "tax" | "shipping" | "discount";
        sourceCurrency?: string | null;
        sourceCostMinor?: number | null;
      }[];
      statedTotalMinor?: bigint | null;
      purchaserOverrideId?: LedgerPartyId | null;
      lifecycleDisposition?: "active" | "cancelled";
      sourceCurrency?: string | null;
      sourceStatedTotalMinor?: number | null;
      fxStatus?: "estimated" | "settled" | "manual" | null;
      fxRate?: number | null;
      fxRateDate?: string | null;
    },
  ) {
    const priced = input.lines.every((l) => l.costMinor !== null);
    const sum = priced
      ? input.lines.reduce((s, l) => s + (l.costMinor ?? 0n), 0n)
      : null;
    const p = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: input.vendorId ?? world.orderStore.id,
      orderId: input.orderId,
      date: ORDER_DATE,
      statedTotal:
        input.statedTotalMinor === undefined ? sum : input.statedTotalMinor,
      purchaserOverrideId:
        input.purchaserOverrideId === undefined
          ? world.party.id
          : input.purchaserOverrideId,
      lifecycleDisposition: input.lifecycleDisposition ?? "active",
      ...(input.sourceCurrency
        ? {
            sourceCurrency: input.sourceCurrency,
            sourceStatedTotalMinor: input.sourceStatedTotalMinor ?? null,
            fxStatus: input.fxStatus ?? "estimated",
            fxRate: input.fxRate ?? null,
            fxRateDate: input.fxRateDate ?? null,
          }
        : {}),
    });
    const expenses = [];
    for (const line of input.lines) {
      expenses.push(
        await insertWithShortcode(ctx.db, "expense", {
          purchaseId: p.id,
          name: line.name,
          cost: line.costMinor,
          date: ORDER_DATE,
          costType: "materials",
          trade: "other",
          lineKind: line.lineKind ?? "principal",
          lineBasis: "item_line",
          economicRole: "vendor",
          future: false,
          ...(line.sourceCurrency
            ? {
                sourceCurrency: line.sourceCurrency,
                sourceCostMinor: line.sourceCostMinor ?? null,
              }
            : {}),
        }),
      );
    }
    return { purchase: p, expenses };
  }

  async function seedBankDonor(
    world: Awaited<ReturnType<typeof seedWorld>>,
    input: {
      amountMinor: bigint;
      accountId?: FinancialAccountId;
      vendorId?: VendorId;
      merchant?: string;
      orderId?: string | null;
      vendorAccountId?: string | null;
      purchaserOverrideId?: LedgerPartyId | null;
      bookingTransactionCode?: string | null;
      status?: "posted" | "pending";
    },
  ) {
    const bankPurchase = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: input.vendorId ?? world.bankStore.id,
      orderId: input.orderId ?? null,
      date: ORDER_DATE,
      statedTotal: input.amountMinor,
      ...(input.vendorAccountId
        ? {
            vendorAccountId:
              input.vendorAccountId as typeof purchase.$inferInsert.vendorAccountId,
          }
        : {}),
      ...(input.purchaserOverrideId !== undefined
        ? { purchaserOverrideId: input.purchaserOverrideId }
        : {}),
    });
    const txRow = await seedBankTransaction(ctx.db, {
      accountId: input.accountId ?? world.cardAccount.id,
      amount: input.amountMinor,
      kind: "purchase",
      status: input.status ?? "posted",
      merchant: input.merchant ?? BANK_MERCHANT,
      rawDescription: input.merchant ?? BANK_MERCHANT,
      transactionDate: ORDER_DATE,
      postedDate: ORDER_DATE,
    });
    await createPurchaseEventRecords(
      ctx.db,
      "FinancialTransactionAllocation",
      [
        {
          transactionId: txRow.id,
          purchaseId: bankPurchase.id,
          amountMinor: input.amountMinor,
          confirmsMerchant: true,
        },
      ],
      ctx.actor,
    );
    const lump = await insertWithShortcode(ctx.db, "expense", {
      purchaseId: bankPurchase.id,
      name: input.merchant ?? BANK_MERCHANT,
      cost: input.amountMinor,
      date: ORDER_DATE,
      costType: "services",
      trade: "other",
      lineKind: "principal",
      lineBasis: "allocation",
      economicRole: "vendor",
      future: false,
      bookingTransactionCode:
        input.bookingTransactionCode === undefined
          ? txRow.shortcode
          : input.bookingTransactionCode,
    });
    return { purchase: bankPurchase, tx: txRow, lump };
  }

  it("merges exact totals across stores without teaching the order store or adding vendor aliases", async () => {
    const world = await seedWorld();
    const donorVendorAccount = await insertWithShortcode(
      ctx.db,
      "vendorAccount",
      { vendorId: world.bankStore.id, ledgerPartyId: world.party.id },
    );
    const order = await seedOrder(world, {
      orderId: "SYN-EXACT-1",
      lines: [
        { name: "Widget A", costMinor: 3500n },
        { name: "Shipping", costMinor: 500n, lineKind: "shipping" },
      ],
    });
    const donor = await seedBankDonor(world, {
      amountMinor: 4000n,
      vendorAccountId: donorVendorAccount.id,
    });

    expect(await totalLiveSpendMinor(ctx.db)).toBe(8000n);
    await merge(order.purchase, [donor.purchase]);
    expect(await totalLiveSpendMinor(ctx.db)).toBe(4000n);
    await assertNoOrphanedLiveExpenses(ctx.db);

    const [kept] = await getDb(ctx.db)
      .select()
      .from(purchase)
      .where(eq(purchase.id, order.purchase.id));
    expect(kept?.vendorId).toBe(world.orderStore.id);
    expect(kept?.vendorAccountId).toBeNull();

    const [txRow] = await getDb(ctx.db)
      .select()
      .from(financialTransaction)
      .where(eq(financialTransaction.id, donor.tx.id));
    expect(txRow?.merchant).toBe(BANK_MERCHANT);

    expect(await liveAllocationsFor(ctx.db, [donor.tx.id])).toEqual([
      {
        transactionId: donor.tx.id,
        purchaseId: order.purchase.id,
        amountMinor: 4000n,
        confirmsMerchant: false,
      },
    ]);

    const vendors = await getDb(ctx.db)
      .select({ id: vendor.id, aliases: vendor.aliases })
      .from(vendor)
      .where(inArray(vendor.id, [world.orderStore.id, world.bankStore.id]));
    expect(vendors.every((v) => v.aliases.length === 0)).toBe(true);

    const inferred = await merchantVendorInferenceFor(ctx.db, BANK_MERCHANT);
    expect(
      inferred.candidates.some(
        (c) => c.vendorId === world.orderStore.shortcode,
      ),
    ).toBe(false);
  });

  it("plans booking folds before reconciling cross-store donors (Blocker 1 in both directions)", async () => {
    const world = await seedWorld();
    const keep = await seedOrder(world, {
      orderId: "SYN-FOLD-B1",
      lines: [{ name: "Tool", costMinor: 5000n }],
    });
    const dup = await seedOrder(world, {
      orderId: null,
      lines: [{ name: "Tool", costMinor: 5000n }],
    });
    const bank100 = await seedBankDonor(world, { amountMinor: 10000n });

    // Direction 1: two $50 same-store itemizations + $100 cross-store donor refuses.
    expect(await totalLiveSpendMinor(ctx.db)).toBe(20000n);
    await expect(
      merge(keep.purchase, [dup.purchase, bank100.purchase], {
        sameOrder: true,
      }),
    ).rejects.toThrow(/exceeds.*settlement tolerance/i);
    expect(await totalLiveSpendMinor(ctx.db)).toBe(20000n);
    expect(await liveAllocationsFor(ctx.db, [bank100.tx.id])).toMatchObject([
      { purchaseId: bank100.purchase.id, amountMinor: 10000n },
    ]);

    // Direction 2: two $50 same-store itemizations + $50 cross-store donor succeeds.
    const bank50 = await seedBankDonor(world, { amountMinor: 5000n });
    await merge(keep.purchase, [dup.purchase, bank50.purchase], {
      sameOrder: true,
    });
    await assertNoOrphanedLiveExpenses(ctx.db);
    expect(await totalLiveSpendMinor(ctx.db)).toBe(15000n);
    const keptExpenses = await getDb(ctx.db)
      .select({ cost: expense.cost })
      .from(expense)
      .where(
        and(eq(expense.purchaseId, keep.purchase.id), notDeleted(expense)),
      );
    expect(keptExpenses.reduce((s, r) => s + (r.cost ?? 0n), 0n)).toBe(5000n);
    expect(await liveAllocationsFor(ctx.db, [bank50.tx.id])).toMatchObject([
      {
        purchaseId: keep.purchase.id,
        amountMinor: 5000n,
        confirmsMerchant: false,
      },
    ]);
  });

  it("keeps same-store automatic same-order-number convergence unchanged", async () => {
    const world = await seedWorld();
    const order = await seedOrder(world, {
      orderId: "SYN-CONV-1",
      lines: [{ name: "Ceramic Mug", costMinor: 4200n }],
    });
    const donorPurchase = await insertRawWithShortcode(ctx.db, "purchase", {
      vendorId: world.orderStore.id,
      orderId: null,
      date: ORDER_DATE,
      statedTotal: 4200n,
    });
    await getDb(ctx.db)
      .update(purchase)
      .set({ orderId: "syn-conv-1" })
      .where(eq(purchase.id, donorPurchase.id));
    const txRow = await seedBankTransaction(ctx.db, {
      accountId: world.cardAccount.id,
      amount: 4200n,
      kind: "purchase",
      status: "posted",
      merchant: world.orderStore.name,
      rawDescription: world.orderStore.name,
      transactionDate: ORDER_DATE,
      postedDate: ORDER_DATE,
    });
    await createPurchaseEventRecords(
      ctx.db,
      "FinancialTransactionAllocation",
      [
        {
          transactionId: txRow.id,
          purchaseId: donorPurchase.id,
          amountMinor: 4200n,
          confirmsMerchant: true,
        },
      ],
      ctx.actor,
    );
    await insertWithShortcode(ctx.db, "expense", {
      purchaseId: donorPurchase.id,
      name: world.orderStore.name,
      cost: 4200n,
      date: ORDER_DATE,
      costType: "services",
      trade: "other",
      lineKind: "principal",
      lineBasis: "allocation",
      economicRole: "vendor",
      future: false,
      bookingTransactionCode: txRow.shortcode,
    });

    expect(await totalLiveSpendMinor(ctx.db)).toBe(8400n);
    const page = await convergeFinanceDuplicatesPage(ctx.db, { maxMerges: 10 });
    expect(page.merged).toBe(1);
    expect(await totalLiveSpendMinor(ctx.db)).toBe(4200n);
    await assertNoOrphanedLiveExpenses(ctx.db);
    expect(await liveAllocationsFor(ctx.db, [txRow.id])).toMatchObject([
      { purchaseId: order.purchase.id, amountMinor: 4200n },
    ]);
  });

  it("books signed USD ±1¢ adjustments and refuses larger unexplained gaps", async () => {
    const world = await seedWorld();
    for (const [label, bankMinor, expectedDelta] of [
      ["PLUS", 2501n, 1n],
      ["MINUS", 2499n, -1n],
    ] as const) {
      const order = await seedOrder(world, {
        orderId: `SYN-USD-${label}`,
        lines: [{ name: "Parts", costMinor: 2500n }],
      });
      const donor = await seedBankDonor(world, { amountMinor: bankMinor });
      await merge(order.purchase, [donor.purchase]);
      const lines = await getDb(ctx.db)
        .select({ cost: expense.cost, lineKind: expense.lineKind })
        .from(expense)
        .where(
          and(eq(expense.purchaseId, order.purchase.id), notDeleted(expense)),
        );
      expect(lines.reduce((s, r) => s + (r.cost ?? 0n), 0n)).toBe(bankMinor);
      expect(lines.filter((l) => l.lineKind === "other_adjustment")).toEqual([
        { cost: expectedDelta, lineKind: "other_adjustment" },
      ]);
    }

    const bigOrder = await seedOrder(world, {
      orderId: "SYN-USD-BIG",
      lines: [{ name: "Parts", costMinor: 2500n }],
    });
    const bigDonor = await seedBankDonor(world, { amountMinor: 3000n });
    const before = await totalLiveSpendMinor(ctx.db);
    await expect(merge(bigOrder.purchase, [bigDonor.purchase])).rejects.toThrow(
      /exceeds.*settlement tolerance/i,
    );
    expect(await totalLiveSpendMinor(ctx.db)).toBe(before);
    await assertNoOrphanedLiveExpenses(ctx.db);
  });

  it("snaps foreign non-manual FX in-transaction (and rolls back on mismatch) and adjusts manual FX within FX tolerance", async () => {
    const world = await seedWorld();
    const eurAuto = await seedOrder(world, {
      orderId: "SYN-EUR-AUTO",
      sourceCurrency: "EUR",
      sourceStatedTotalMinor: 5000,
      fxStatus: "estimated",
      fxRate: 1.1,
      fxRateDate: ORDER_DATE,
      statedTotalMinor: 5500n,
      lines: [
        {
          name: "Foreign Item 1",
          costMinor: 3300n,
          sourceCurrency: "EUR",
          sourceCostMinor: 3000,
        },
        {
          name: "Foreign Item 2",
          costMinor: 2200n,
          sourceCurrency: "EUR",
          sourceCostMinor: 2000,
        },
      ],
    });
    const eurBank = await seedBankDonor(world, { amountMinor: 5620n });
    await merge(eurAuto.purchase, [eurBank.purchase]);

    const [snapped] = await getDb(ctx.db)
      .select()
      .from(purchase)
      .where(eq(purchase.id, eurAuto.purchase.id));
    expect(snapped?.fxStatus).toBe("settled");
    expect(snapped?.statedTotal).toBe(5620n);
    const snappedLines = await getDb(ctx.db)
      .select({ cost: expense.cost, lineKind: expense.lineKind })
      .from(expense)
      .where(
        and(eq(expense.purchaseId, eurAuto.purchase.id), notDeleted(expense)),
      );
    expect(snappedLines).toHaveLength(2);
    expect(snappedLines.some((l) => l.lineKind === "other_adjustment")).toBe(
      false,
    );
    expect(snappedLines.reduce((s, r) => s + (r.cost ?? 0n), 0n)).toBe(5620n);

    // Non-manual FX outside sanity band -> snap cannot balance -> refuses & rolls back.
    const eurFail = await seedOrder(world, {
      orderId: "SYN-EUR-FAIL",
      sourceCurrency: "EUR",
      sourceStatedTotalMinor: 5000,
      fxStatus: "estimated",
      fxRate: 1.1,
      fxRateDate: ORDER_DATE,
      statedTotalMinor: 5500n,
      lines: [
        {
          name: "Foreign Item",
          costMinor: 5500n,
          sourceCurrency: "EUR",
          sourceCostMinor: 5000,
        },
      ],
    });
    const eurTooHigh = await seedBankDonor(world, { amountMinor: 10000n });
    const beforeRollback = await totalLiveSpendMinor(ctx.db);
    await expect(
      merge(eurFail.purchase, [eurTooHigh.purchase]),
    ).rejects.toThrow(/final spending.*does not match payments/i);
    expect(await totalLiveSpendMinor(ctx.db)).toBe(beforeRollback);
    expect(await liveAllocationsFor(ctx.db, [eurTooHigh.tx.id])).toMatchObject([
      { purchaseId: eurTooHigh.purchase.id, amountMinor: 10000n },
    ]);

    // Manual FX: outside FX tolerance refuses; inside books one adjustment line.
    const eurManual = await seedOrder(world, {
      orderId: "SYN-EUR-MANUAL",
      sourceCurrency: "EUR",
      sourceStatedTotalMinor: 5000,
      fxStatus: "manual",
      fxRate: 1.1,
      statedTotalMinor: 5500n,
      lines: [
        {
          name: "Manual Foreign Item",
          costMinor: 5500n,
          sourceCurrency: "EUR",
          sourceCostMinor: 5000,
        },
      ],
    });
    const eurManualOutside = await seedBankDonor(world, { amountMinor: 6000n });
    await expect(
      merge(eurManual.purchase, [eurManualOutside.purchase]),
    ).rejects.toThrow(/FX tolerance/i);

    const eurManualInside = await seedBankDonor(world, { amountMinor: 5620n });
    await merge(eurManual.purchase, [eurManualInside.purchase]);
    const manualLines = await getDb(ctx.db)
      .select({ cost: expense.cost, lineKind: expense.lineKind })
      .from(expense)
      .where(
        and(eq(expense.purchaseId, eurManual.purchase.id), notDeleted(expense)),
      );
    expect(manualLines.reduce((s, r) => s + (r.cost ?? 0n), 0n)).toBe(5620n);
    expect(
      manualLines.filter((l) => l.lineKind === "other_adjustment"),
    ).toEqual([{ cost: 120n, lineKind: "other_adjustment" }]);
    await assertNoOrphanedLiveExpenses(ctx.db);
  });

  it("explains a gift-card gap from recorded evidence without creating a transaction or touching unallocated gift-card debits", async () => {
    const world = await seedWorld();
    const giftAccount = await insertWithShortcode(ctx.db, "financialAccount", {
      name: "Synthetic Store Gift Card",
      providerVendorId: world.orderStore.id,
      ledgerPartyId: world.party.id,
      identity: { kind: "stored_value" },
      notes: null,
    });
    const existingGiftTx = await seedBankTransaction(ctx.db, {
      accountId: giftAccount.id,
      amount: 1500n,
      kind: "purchase",
      status: "posted",
      merchant: world.orderStore.name,
      rawDescription: "Gift card spend",
      transactionDate: ORDER_DATE,
      postedDate: ORDER_DATE,
    });

    const order = await seedOrder(world, {
      orderId: "SYN-GIFT-1",
      lines: [{ name: "Jacket", costMinor: 5000n }],
    });
    await getDb(ctx.db)
      .insert(purchasePaymentEvidence)
      .values([
        {
          purchaseId: order.purchase.id,
          amountMinor: 1500n,
          tender: "stored_value",
          description: "Store gift card",
          evidenceIndex: 0,
        },
        {
          purchaseId: order.purchase.id,
          amountMinor: 3500n,
          tender: "card",
          cardLastFour: "4242",
          description: "Visa 4242",
          evidenceIndex: 1,
        },
      ]);
    const bankDonor = await seedBankDonor(world, { amountMinor: 3500n });

    const countTxs = async () =>
      (
        await getDb(ctx.db)
          .select({ id: financialTransaction.id })
          .from(financialTransaction)
          .where(notDeleted(financialTransaction))
      ).length;
    const txCountBefore = await countTxs();

    await merge(order.purchase, [bankDonor.purchase]);

    expect(await countTxs()).toBe(txCountBefore);
    expect(await liveAllocationsFor(ctx.db, [existingGiftTx.id])).toEqual([]);
    expect(await liveAllocationsFor(ctx.db, [bankDonor.tx.id])).toMatchObject([
      {
        purchaseId: order.purchase.id,
        amountMinor: 3500n,
        confirmsMerchant: false,
      },
    ]);
    expect(await totalLiveSpendMinor(ctx.db)).toBe(5000n);
    const lines = await getDb(ctx.db)
      .select({ lineKind: expense.lineKind })
      .from(expense)
      .where(
        and(eq(expense.purchaseId, order.purchase.id), notDeleted(expense)),
      );
    expect(lines.some((l) => l.lineKind === "other_adjustment")).toBe(false);
    await assertNoOrphanedLiveExpenses(ctx.db);
  });

  it("merges two cross-store bank charges into one order atomically", async () => {
    const world = await seedWorld();
    const order = await seedOrder(world, {
      orderId: "SYN-SPLIT-2",
      lines: [
        { name: "Item One", costMinor: 3000n },
        { name: "Item Two", costMinor: 2000n },
      ],
    });
    const c1 = await seedBankDonor(world, { amountMinor: 3000n });
    const c2 = await seedBankDonor(world, { amountMinor: 2000n });

    expect(await totalLiveSpendMinor(ctx.db)).toBe(10000n);
    await merge(order.purchase, [c1.purchase, c2.purchase]);
    expect(await totalLiveSpendMinor(ctx.db)).toBe(5000n);
    await assertNoOrphanedLiveExpenses(ctx.db);

    const allocs = await liveAllocationsFor(ctx.db, [c1.tx.id, c2.tx.id]);
    expect(allocs).toHaveLength(2);
    expect(allocs.every((a) => a.purchaseId === order.purchase.id)).toBe(true);
    expect(allocs.every((a) => !a.confirmsMerchant)).toBe(true);
  });

  it("refuses stored-value, cash, wrong booking code, inbound offset, sourced inventory, edited line, order number, and incompatible account donors", async () => {
    const world = await seedWorld();
    const order = await seedOrder(world, {
      orderId: "SYN-REFUSE-DONORS",
      lines: [{ name: "Supply", costMinor: 3000n }],
    });

    const svAcct = await insertWithShortcode(ctx.db, "financialAccount", {
      name: "Stored Value",
      ledgerPartyId: world.party.id,
      identity: { kind: "stored_value" },
      notes: null,
    });
    const cashAcct = await insertWithShortcode(ctx.db, "financialAccount", {
      name: "Cash Wallet",
      ledgerPartyId: world.party.id,
      identity: { kind: "cash" },
      notes: null,
    });
    const otherParty = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Other Member",
      kind: "member",
    });
    const otherCard = await insertWithShortcode(ctx.db, "financialAccount", {
      name: "Other Card",
      ledgerPartyId: otherParty.id,
      identity: { kind: "credit_card", network: "mastercard" },
      notes: null,
    });

    const svDonor = await seedBankDonor(world, {
      amountMinor: 3000n,
      accountId: svAcct.id,
    });
    const cashDonor = await seedBankDonor(world, {
      amountMinor: 3000n,
      accountId: cashAcct.id,
    });
    const wrongCodeDonor = await seedBankDonor(world, {
      amountMinor: 3000n,
      bookingTransactionCode: "FT-UNRELATED",
    });
    const offsetDonor = await seedBankDonor(world, { amountMinor: 3000n });
    const otherOrder = await seedOrder(world, {
      orderId: "SYN-OTHER-OFFSET",
      lines: [],
    });
    await insertWithShortcode(ctx.db, "expense", {
      purchaseId: otherOrder.purchase.id,
      name: "Offsetting credit",
      cost: -3000n,
      date: ORDER_DATE,
      costType: "services",
      trade: "other",
      lineKind: "principal",
      lineBasis: "item_line",
      economicRole: "vendor",
      future: false,
      offsetsExpenseId: offsetDonor.lump.id,
    });
    const invDonor = await seedBankDonor(world, { amountMinor: 3000n });
    const productRow = await insertWithShortcode(ctx.db, "product", {
      name: "Synthetic Supply Item",
    });
    const locRow = await insertWithShortcode(ctx.db, "location", {
      name: "Synthetic Shelf",
      type: "shelf",
    });
    await insertRawWithShortcode(ctx.db, "inventory", {
      productId: productRow.id,
      locationId: locRow.id,
      amountValue: 1,
      amountUnit: "each",
      sourcePurchaseId: invDonor.purchase.id,
      sourceExpenseId: invDonor.lump.id,
    });
    const editedDonor = await seedBankDonor(world, { amountMinor: 3000n });
    await updateExpense(
      ctx.db,
      parseShortcodeFor("expense", editedDonor.lump.shortcode),
      { notes: "Member note" },
      ctx.actor,
    );
    const orderDonor = await seedBankDonor(world, {
      amountMinor: 3000n,
      orderId: "SYN-DONOR-ORD",
    });
    const conflictDonor = await seedBankDonor(world, {
      amountMinor: 3000n,
      accountId: otherCard.id,
    });

    for (const [donor, pattern] of [
      [svDonor.purchase, /not a bank or card account/i],
      [cashDonor.purchase, /not a bank or card account/i],
      [wrongCodeDonor.purchase, /provenance/i],
      [offsetDonor.purchase, /linked records/i],
      [invDonor.purchase, /linked records/i],
      [editedDonor.purchase, /edited or non-placeholder/i],
      [orderDonor.purchase, /separate transactions|order id/i],
      [conflictDonor.purchase, /cannot settle/i],
    ] as const) {
      await expect(merge(order.purchase, [donor])).rejects.toThrow(pattern);
    }
  });

  it("refuses empty, cancelled, unpriced, and unproven keepers (Blocker 3)", async () => {
    const world = await seedWorld();
    const donor = await seedBankDonor(world, { amountMinor: 2500n });

    const cases = [
      [
        await seedOrder(world, {
          orderId: "SYN-EMPTY",
          lines: [],
          statedTotalMinor: 2500n,
        }),
        /no recorded order spending/i,
      ],
      [
        await seedOrder(world, {
          orderId: "SYN-CANCELLED",
          lifecycleDisposition: "cancelled",
          lines: [{ name: "Item", costMinor: 2500n }],
        }),
        /cancelled/i,
      ],
      [
        await seedOrder(world, {
          orderId: "SYN-UNPRICED",
          lines: [{ name: "Item", costMinor: null }],
        }),
        /unpriced/i,
      ],
      [
        await seedOrder(world, {
          orderId: null,
          lines: [{ name: "Manual Line", costMinor: 2500n }],
        }),
        /order number or accepted order source/i,
      ],
    ] as const;

    for (const [badKeeper, pattern] of cases) {
      await expect(merge(badKeeper.purchase, [donor.purchase])).rejects.toThrow(
        pattern,
      );
    }
  });

  it("a refusal on the last donor leaves every row unchanged", async () => {
    const world = await seedWorld();
    const otherParty = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Second Member",
      kind: "member",
    });
    const order = await seedOrder(world, {
      orderId: "SYN-THREE-DONORS",
      purchaserOverrideId: null,
      lines: [{ name: "Bundle", costMinor: 6000n }],
    });
    const d1 = await seedBankDonor(world, {
      amountMinor: 2000n,
      purchaserOverrideId: world.party.id,
    });
    const d2 = await seedBankDonor(world, { amountMinor: 2000n });
    const d3 = await seedBankDonor(world, {
      amountMinor: 2000n,
      purchaserOverrideId: otherParty.id,
    });

    const spendBefore = await totalLiveSpendMinor(ctx.db);
    await expect(
      merge(order.purchase, [d1.purchase, d2.purchase, d3.purchase]),
    ).rejects.toThrow(/conflicting purchaser overrides/i);

    expect(await totalLiveSpendMinor(ctx.db)).toBe(spendBefore);
    const allocs = await liveAllocationsFor(ctx.db, [
      d1.tx.id,
      d2.tx.id,
      d3.tx.id,
    ]);
    expect(allocs).toHaveLength(3);
    expect(allocs.every((a) => a.purchaseId !== order.purchase.id)).toBe(true);
    expect(allocs.every((a) => a.confirmsMerchant)).toBe(true);
    await assertNoOrphanedLiveExpenses(ctx.db);
  });

  it("survives statement re-import, order re-import, payment-disagreement guard, and protects attached/attributed adjustment lines", async () => {
    const world = await seedWorld();
    const orderKey = sourceOrderKey({
      vendorId: world.orderStore.id,
      orderId: "SYN-REIMPORT-1",
    });
    const makeObsInput = (
      externalKey: string,
      checksum: string,
      payments: {
        amount: number;
        tender: "card" | "stored_value";
        cardLastFour?: string;
        chargedAt?: string;
        description?: string;
      }[],
    ) => ({
      orderKey,
      input: {
        vendorId: world.orderStore.id,
        vendorAccountId: null,
        ledgerPartyId: world.party.id,
        runId: null,
        source: { kind: "vendor_export" as const, externalKey, checksum },
        primaryDocumentImageId: null,
        screenshotImageId: null,
        extraction: {
          status: "ready" as const,
          candidate: {
            merchant: world.orderStore.name,
            orderId: "SYN-REIMPORT-1",
            orderedAt: ORDER_DATE,
            currency: "USD",
            printedGrandTotal: 30,
            sourceEvent: "confirmation" as const,
            lines: [
              {
                title: "Starter Pack",
                amount: 30,
                costType: "materials" as const,
                lineKind: "principal" as const,
              },
            ],
            payments,
          },
        },
      },
    });

    const [initialObs] = await appendOrderEvidence(ctx.db, [
      makeObsInput("export:syn-reimport-1", "a".repeat(64), [
        {
          amount: 30,
          tender: "card",
          cardLastFour: "4242",
          chargedAt: `${ORDER_DATE}T12:00:00.000Z`,
        },
      ]),
    ]);
    const booked = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: initialObs!.id },
      { actor: ctx.actor },
    );
    expect(booked.kind).toBe("created_from_order");
    const orderId =
      booked.kind === "created_from_order"
        ? parseEntityId("purchase", booked.purchaseId)
        : null;
    const [orderRow] = await getDb(ctx.db)
      .select({ id: purchase.id, shortcode: purchase.shortcode })
      .from(purchase)
      .where(eq(purchase.id, orderId!));

    const stmtRow = {
      rowPosition: 1,
      providerTransactionId: "syn-reimport-tx-1",
      providerAccountId: "synthetic-card-acct",
      accountDescriptor: "Synthetic Card",
      statementDate: ORDER_DATE,
      providerAmount: -29.99,
      merchant: BANK_MERCHANT,
      rawDescription: BANK_MERCHANT,
      sourceCategory: "Shopping",
      providerStatus: "posted" as const,
      providerNotes: null,
      providerData: {
        transaction: {
          id: "syn-reimport-tx-1",
          account_id: "synthetic-card-acct",
        },
        account: { id: "synthetic-card-acct" },
      },
    };
    const recordStmt = (fingerprint: string, label: string) =>
      recordSourceTransactionRecords(
        ctx.db,
        recordSourceTransactionRecordsInput.parse({
          import: {
            source: "monarch",
            label,
            fingerprint,
            dateKind: "posted",
            rowCountDeclared: 1,
            observedAt: "2026-09-11T10:00:00.000Z",
            notes: null,
          },
          rows: [stmtRow],
        }),
        ctx.actor,
      );

    await recordStmt("syn-reimport-stmt-1", "stmt-1.json");
    const [firstStr] = await getDb(ctx.db)
      .select()
      .from(sourceTransactionRecord)
      .where(
        eq(sourceTransactionRecord.providerTransactionId, "syn-reimport-tx-1"),
      );
    await reconcileBankTransaction(ctx.db, firstStr!.id, { actor: ctx.actor });
    const [reloadedStr] = await getDb(ctx.db)
      .select()
      .from(sourceTransactionRecord)
      .where(eq(sourceTransactionRecord.id, firstStr!.id));
    const bankTxId = reloadedStr!.acceptedTransactionId!;
    const [bankTxRow] = await getDb(ctx.db)
      .select()
      .from(financialTransaction)
      .where(eq(financialTransaction.id, bankTxId));
    const donorPurchase = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: world.bankStore.id,
      orderId: null,
      date: ORDER_DATE,
      statedTotal: 2999n,
    });
    await createPurchaseEventRecords(ctx.db, "expense", [
      {
        purchaseId: donorPurchase.id,
        name: BANK_MERCHANT,
        cost: 2999n,
        date: ORDER_DATE,
        lineBasis: "allocation",
        lineKind: "principal",
        economicRole: "vendor",
        costType: "services",
        trade: "other",
        bookingTransactionCode: bankTxRow!.shortcode,
        future: false,
      },
    ]);
    await createPurchaseEventRecords(ctx.db, "FinancialTransactionAllocation", [
      {
        transactionId: bankTxId,
        purchaseId: donorPurchase.id,
        amountMinor: 2999n,
        confirmsMerchant: true,
      },
    ]);

    await foldPurchasePair(ctx.db, {
      primary: {
        id: donorPurchase.id,
        shortcode: donorPurchase.shortcode,
        orderId: null,
      },
      secondary: {
        id: orderRow!.id,
        shortcode: orderRow!.shortcode,
        orderId: "SYN-REIMPORT-1",
      },
      actor: ctx.actor,
    });

    expect(await totalLiveSpendMinor(ctx.db)).toBe(2999n);
    const [adjState] = await getDb(ctx.db)
      .select({ value: decisionCurrentState.value })
      .from(decisionCurrentState)
      .where(
        and(
          eq(decisionCurrentState.channel, "assignment"),
          eq(decisionCurrentState.subject, `purchase:${orderRow!.id}`),
          eq(decisionCurrentState.slot, SETTLEMENT_ADJUSTMENT_FIELD),
          eq(decisionCurrentState.kind, "set"),
        ),
      );
    expect(adjState?.value).toBeTruthy();

    // 1. Statement re-import neither recreates the donor nor changes the store.
    await recordStmt("syn-reimport-stmt-2", "stmt-2.json");
    const allStrs = await getDb(ctx.db)
      .select()
      .from(sourceTransactionRecord)
      .where(
        eq(sourceTransactionRecord.providerTransactionId, "syn-reimport-tx-1"),
      );
    for (const str of allStrs) {
      await reconcileBankTransaction(ctx.db, str.id, { actor: ctx.actor });
    }
    expect(
      await getDb(ctx.db)
        .select({ id: purchase.id, vendorId: purchase.vendorId })
        .from(purchase)
        .where(notDeleted(purchase)),
    ).toEqual([{ id: orderRow!.id, vendorId: world.orderStore.id }]);

    // 2. Order re-import replays cleanly without adding another adjustment line.
    expect(
      (
        await reconcilePurchaseOrder(
          ctx.db,
          { kind: "order", observationId: initialObs!.id },
          { actor: ctx.actor },
        )
      ).kind,
    ).toBe("noop");
    expect(await totalLiveSpendMinor(ctx.db)).toBe(2999n);

    // 3. Attachment/attribution on the adjustment line blocks retiring it.
    const adjExpenseId = parseEntityId("expense", String(adjState!.value));
    const img = await insertWithShortcode(ctx.db, "image", {
      key: "synthetic/adj-receipt.png",
      filename: "adj-receipt.png",
      contentType: "image/png",
      size: 128,
      status: "UPLOADED",
    });
    await getDb(ctx.db).insert(entityAttachment).values({
      entityId: adjExpenseId,
      entityKind: "expense",
      role: "attachment",
      imageId: img.id,
      sortOrder: 0,
    });
    await getDb(ctx.db).insert(expenseAttribution).values({
      expenseId: adjExpenseId,
      role: "beneficiary",
      ledgerPartyId: world.party.id,
      weight: 1,
    });
    const pennyDonor = await seedBankDonor(world, { amountMinor: 1n });
    await expect(merge(orderRow!, [pennyDonor.purchase])).rejects.toThrow(
      /attachments or attributions/i,
    );

    // 4. Case E4 payment-disagreement guard sees the adjustment-excluded total ($30).
    const [conflictObs] = await appendOrderEvidence(ctx.db, [
      makeObsInput("export:syn-reimport-1-conflict", "b".repeat(64), [
        { amount: 30, tender: "stored_value", description: "Gift" },
      ]),
    ]);
    const conflictResult = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: conflictObs!.id },
      { actor: ctx.actor },
    );
    expect(conflictResult).toMatchObject({
      kind: "conflict",
      gaps: expect.arrayContaining([
        expect.objectContaining({ cause: expect.stringContaining("payment") }),
      ]),
    });

    const obsCount = (
      await getDb(ctx.db)
        .select({ id: sourceOrderObservation.id })
        .from(sourceOrderObservation)
        .where(eq(sourceOrderObservation.purchaseId, orderRow!.id))
    ).length;
    expect(obsCount).toBeGreaterThanOrEqual(1);
    await assertNoOrphanedLiveExpenses(ctx.db);
  });

  it("refuses void, expected, or deleted-account keeper allocations and allows pending keeper charges only on exact totals", async () => {
    const world = await seedWorld();
    const attachKeeperCharge = async (
      orderId: typeof purchase.$inferSelect.id,
      amountMinor: bigint,
      status: "void" | "expected" | "pending" | "posted",
      accountId = world.cardAccount.id,
    ) => {
      const txRow = await seedBankTransaction(ctx.db, {
        accountId,
        amount: amountMinor,
        kind: "purchase",
        status,
        merchant: world.orderStore.name,
        rawDescription: world.orderStore.name,
        transactionDate: ORDER_DATE,
        postedDate: status === "posted" ? ORDER_DATE : null,
      });
      await createPurchaseEventRecords(
        ctx.db,
        "FinancialTransactionAllocation",
        [
          {
            transactionId: txRow.id,
            purchaseId: orderId,
            amountMinor,
            confirmsMerchant: false,
          },
        ],
        ctx.actor,
      );
      return txRow;
    };

    // 1. Voided $40 charge + $60 posted donor on $100 order MUST refuse.
    const voidOrder = await seedOrder(world, {
      orderId: "SYN-VOID-1",
      lines: [{ name: "Coat", costMinor: 10000n }],
    });
    await attachKeeperCharge(voidOrder.purchase.id, 4000n, "void");
    const donor60 = await seedBankDonor(world, { amountMinor: 6000n });
    await expect(merge(voidOrder.purchase, [donor60.purchase])).rejects.toThrow(
      /void, expected, deleted-account, or broken/i,
    );

    // 2. Expected $40 charge + $60 posted donor on $100 order MUST refuse.
    const expectedOrder = await seedOrder(world, {
      orderId: "SYN-EXP-1",
      lines: [{ name: "Coat", costMinor: 10000n }],
    });
    await attachKeeperCharge(expectedOrder.purchase.id, 4000n, "expected");
    await expect(
      merge(expectedOrder.purchase, [donor60.purchase]),
    ).rejects.toThrow(/void, expected, deleted-account, or broken/i);

    // 3. Deleted-account $40 charge + $60 posted donor MUST refuse.
    const deadAcct = await insertWithShortcode(ctx.db, "financialAccount", {
      name: "Deleted Card",
      ledgerPartyId: world.party.id,
      identity: { kind: "credit_card", network: "visa" },
      notes: null,
    });
    const deadAcctOrder = await seedOrder(world, {
      orderId: "SYN-DEAD-ACCT",
      lines: [{ name: "Coat", costMinor: 10000n }],
    });
    await attachKeeperCharge(
      deadAcctOrder.purchase.id,
      4000n,
      "posted",
      deadAcct.id,
    );
    await getDb(ctx.db)
      .update(financialAccount)
      .set({ deletedAt: new Date() })
      .where(eq(financialAccount.id, deadAcct.id));
    await expect(
      merge(deadAcctOrder.purchase, [donor60.purchase]),
    ).rejects.toThrow(/void, expected, deleted-account, or broken/i);

    // 4. Pending $40 keeper charge + $60.01 donor (+1¢) MUST refuse adjustment.
    const pendingOrder = await seedOrder(world, {
      orderId: "SYN-PEND-1",
      lines: [{ name: "Coat", costMinor: 10000n }],
    });
    const pendingTx = await attachKeeperCharge(
      pendingOrder.purchase.id,
      4000n,
      "pending",
    );
    const donor6001 = await seedBankDonor(world, { amountMinor: 6001n });
    await expect(
      merge(pendingOrder.purchase, [donor6001.purchase]),
    ).rejects.toThrow(/still pending/i);

    // 5. Pending $40 keeper charge + $60.00 donor (exact match) SUCCEEDS without adjustment.
    await merge(pendingOrder.purchase, [donor60.purchase]);
    expect(
      await liveAllocationsFor(ctx.db, [pendingTx.id, donor60.tx.id]),
    ).toHaveLength(2);
    const pendingLines = await getDb(ctx.db)
      .select({ cost: expense.cost, lineKind: expense.lineKind })
      .from(expense)
      .where(
        and(
          eq(expense.purchaseId, pendingOrder.purchase.id),
          notDeleted(expense),
        ),
      );
    expect(pendingLines.reduce((s, r) => s + (r.cost ?? 0n), 0n)).toBe(10000n);
    expect(pendingLines.some((l) => l.lineKind === "other_adjustment")).toBe(
      false,
    );
    await assertNoOrphanedLiveExpenses(ctx.db);
  });

  it("does not let income on a paid order make room for another store's charge", async () => {
    const world = await seedWorld();
    const paid = await seedOrder(world, {
      orderId: "SYN-INCOME-1",
      lines: [{ name: "Coat", costMinor: 10000n }],
    });
    for (const [kind, amountMinor] of [
      ["purchase", 10000n],
      ["income", -4000n],
    ] as const) {
      const txRow = await seedBankTransaction(ctx.db, {
        accountId: world.cardAccount.id,
        amount: amountMinor,
        kind,
        status: "posted",
        merchant: world.orderStore.name,
        rawDescription: world.orderStore.name,
        transactionDate: ORDER_DATE,
        postedDate: ORDER_DATE,
      });
      await createPurchaseEventRecords(
        ctx.db,
        "FinancialTransactionAllocation",
        [
          {
            transactionId: txRow.id,
            purchaseId: paid.purchase.id,
            amountMinor,
            confirmsMerchant: false,
          },
        ],
        ctx.actor,
      );
    }
    const extra = await seedBankDonor(world, { amountMinor: 4000n });
    await expect(merge(paid.purchase, [extra.purchase])).rejects.toThrow(
      /exceeds the .* settlement tolerance/i,
    );
  });

  it("checks settlement conflicts against the final post-fold keeper when a same-store duplicate brings in a purchaser override", async () => {
    const world = await seedWorld();
    const memberB = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic Member B",
      kind: "member",
    });
    const memberBCard = await insertWithShortcode(ctx.db, "financialAccount", {
      name: "Member B Exclusive Card",
      ledgerPartyId: memberB.id,
      identity: { kind: "credit_card", network: "mastercard" },
      notes: null,
    });
    // Keeper has no purchaser yet; same-store duplicate carries Member A;
    // cross-store donor is charged on Member B's exclusive card.
    const keeper = await seedOrder(world, {
      orderId: "SYN-POSTFOLD-CONF",
      purchaserOverrideId: null,
      lines: [{ name: "Desk Lamp", costMinor: 5000n }],
    });
    const sameStoreDup = await seedOrder(world, {
      orderId: null,
      purchaserOverrideId: world.party.id,
      lines: [{ name: "Desk Lamp", costMinor: 5000n }],
    });
    const donorB = await seedBankDonor(world, {
      amountMinor: 5000n,
      accountId: memberBCard.id,
    });

    const spendBefore = await totalLiveSpendMinor(ctx.db);
    await expect(
      merge(keeper.purchase, [sameStoreDup.purchase, donorB.purchase], {
        sameOrder: true,
      }),
    ).rejects.toThrow(/cannot settle/i);

    expect(await totalLiveSpendMinor(ctx.db)).toBe(spendBefore);
    expect(await liveAllocationsFor(ctx.db, [donorB.tx.id])).toMatchObject([
      { purchaseId: donorB.purchase.id, amountMinor: 5000n },
    ]);
    await assertNoOrphanedLiveExpenses(ctx.db);
  });

  it("deduplicates identical gift-card evidence across legacy sourceClaims instead of double-counting it", async () => {
    const world = await seedWorld();
    const order = await seedOrder(world, {
      orderId: "SYN-LEGACY-GIFT",
      lines: [{ name: "Backpack", costMinor: 5000n }],
    });
    const runRow = await insertRawWithShortcode(ctx.db, "run", {
      ledgerPartyId: world.party.id,
      actorLedgerPartyShortcode: world.party.shortcode,
      purpose: "mail_discovery",
      actorUserId: ctx.actor.userId,
      actorName: "Synthetic actor",
      actorEmail: "synthetic@example.test",
      trigger: "manual",
      status: "completed",
    });
    const [claim1, claim2] = await getDb(ctx.db)
      .insert(importSourceClaim)
      .values([
        {
          ledgerPartyId: world.party.id,
          kind: "mail_message",
          externalKey: "mail:legacy-gift-1",
          checksum: "c".repeat(64),
          firstRunId: runRow.id,
          lastRunId: runRow.id,
        },
        {
          ledgerPartyId: world.party.id,
          kind: "mail_message",
          externalKey: "mail:legacy-gift-2",
          checksum: "d".repeat(64),
          firstRunId: runRow.id,
          lastRunId: runRow.id,
        },
      ])
      .returning();
    // Two legacy sources both record the same $15 gift card + $35 card.
    await getDb(ctx.db)
      .insert(purchasePaymentEvidence)
      .values([
        {
          purchaseId: order.purchase.id,
          sourceClaimId: claim1!.id,
          amountMinor: 1500n,
          tender: "stored_value",
          description: "Gift card",
          evidenceIndex: 0,
        },
        {
          purchaseId: order.purchase.id,
          sourceClaimId: claim1!.id,
          amountMinor: 3500n,
          tender: "card",
          cardLastFour: "4242",
          evidenceIndex: 1,
        },
        {
          purchaseId: order.purchase.id,
          sourceClaimId: claim2!.id,
          amountMinor: 1500n,
          tender: "stored_value",
          description: "Gift card",
          evidenceIndex: 0,
        },
        {
          purchaseId: order.purchase.id,
          sourceClaimId: claim2!.id,
          amountMinor: 3500n,
          tender: "card",
          cardLastFour: "4242",
          evidenceIndex: 1,
        },
      ]);

    // $20 bank charge would falsely balance if the two $15 rows added up to $30; must refuse.
    const donor20 = await seedBankDonor(world, { amountMinor: 2000n });
    await expect(merge(order.purchase, [donor20.purchase])).rejects.toThrow(
      /exceeds.*settlement tolerance/i,
    );

    // $35 bank charge + $15 deduplicated gift card = $50 -> succeeds cleanly.
    const donor35 = await seedBankDonor(world, { amountMinor: 3500n });
    await merge(order.purchase, [donor35.purchase]);
    expect(await liveAllocationsFor(ctx.db, [donor35.tx.id])).toMatchObject([
      {
        purchaseId: order.purchase.id,
        amountMinor: 3500n,
        confirmsMerchant: false,
      },
    ]);
    await assertNoOrphanedLiveExpenses(ctx.db);
  });

  it("enforces keep-separate rulings across merged-away purchase redirects and between donors", async () => {
    const world = await seedWorld();
    const keeper = await seedOrder(world, {
      orderId: "SYN-DISTINCT-KEEP",
      lines: [{ name: "Headphones", costMinor: 5000n }],
    });
    const oldDup = await seedOrder(world, {
      orderId: null,
      lines: [{ name: "Headphones", costMinor: 5000n }],
    });
    const donorA = await seedBankDonor(world, { amountMinor: 5000n });

    // Record keep-separate between oldDup and donorA, then merge oldDup into keeper.
    await getDb(ctx.db)
      .insert(decision)
      .values({
        channel: "identity",
        subject: `purchase:${oldDup.purchase.id}`,
        slot: `purchase:${donorA.purchase.id}`,
        field: `purchase:${donorA.purchase.id}`,
        kind: "distinct",
        other: `purchase:${donorA.purchase.id}`,
        actorKind: "member",
        actorId: ctx.actor.userId,
      });
    await merge(keeper.purchase, [oldDup.purchase], { sameOrder: true });

    // Redirected distinct decision now blocks merging donorA into keeper.
    await expect(merge(keeper.purchase, [donorA.purchase])).rejects.toThrow(
      /marked distinct/i,
    );

    // Keep-separate between two donors blocks merging them together into keeper.
    const donor1 = await seedBankDonor(world, { amountMinor: 3000n });
    const donor2 = await seedBankDonor(world, { amountMinor: 2000n });
    await getDb(ctx.db)
      .insert(decision)
      .values({
        channel: "identity",
        subject: `purchase:${donor1.purchase.id}`,
        slot: `purchase:${donor2.purchase.id}`,
        field: `purchase:${donor2.purchase.id}`,
        kind: "distinct",
        other: `purchase:${donor2.purchase.id}`,
        actorKind: "member",
        actorId: ctx.actor.userId,
      });
    await expect(
      merge(keeper.purchase, [donor1.purchase, donor2.purchase]),
    ).rejects.toThrow(/marked distinct/i);
    await assertNoOrphanedLiveExpenses(ctx.db);
  });

  it("handles unnumbered legacy orders in foldPurchasePair, refund-paired lines, and partly paid orders", async () => {
    const world = await seedWorld();
    // 1. Unnumbered legacy order (importSourceOrder, orderId: null) beats bank placeholder in foldPurchasePair.
    const legacyOrder = await seedOrder(world, {
      orderId: null,
      lines: [{ name: "Legacy Item", costMinor: 2800n }],
    });
    const runRow = await insertRawWithShortcode(ctx.db, "run", {
      ledgerPartyId: world.party.id,
      actorLedgerPartyShortcode: world.party.shortcode,
      purpose: "mail_discovery",
      actorUserId: ctx.actor.userId,
      actorName: "Synthetic actor",
      actorEmail: "synthetic@example.test",
      trigger: "manual",
      status: "completed",
    });
    const [legacyClaim] = await getDb(ctx.db)
      .insert(importSourceClaim)
      .values({
        ledgerPartyId: world.party.id,
        kind: "mail_message",
        externalKey: "mail:legacy-unnumbered-1",
        checksum: "e".repeat(64),
        firstRunId: runRow.id,
        lastRunId: runRow.id,
      })
      .returning();
    await getDb(ctx.db)
      .insert(importSourceOrder)
      .values({
        sourceClaimId: legacyClaim!.id,
        orderKey: `${world.orderStore.id}/SYN-LEGACY-UNNUM`,
        purchaseId: legacyOrder.purchase.id,
        checksum: "e".repeat(64),
        outputFingerprint: "syn-legacy-fp",
      });
    // Also remove item_line distinction by giving both 0 item_lines? Even with allocation basis
    // or equal item_line count, shared accepted-source lookup picks the legacy order over the bank placeholder.
    await getDb(ctx.db)
      .update(expense)
      .set({ lineBasis: "allocation" })
      .where(eq(expense.purchaseId, legacyOrder.purchase.id));
    const legacyBank = await seedBankDonor(world, { amountMinor: 2800n });
    const pair = await foldPurchasePair(ctx.db, {
      primary: {
        id: legacyBank.purchase.id,
        shortcode: legacyBank.purchase.shortcode,
        orderId: null,
      },
      secondary: {
        id: legacyOrder.purchase.id,
        shortcode: legacyOrder.purchase.shortcode,
        orderId: null,
      },
      actor: ctx.actor,
    });
    expect(pair.keeper.id).toBe(legacyOrder.purchase.id);
    expect(await liveAllocationsFor(ctx.db, [legacyBank.tx.id])).toMatchObject([
      {
        purchaseId: legacyOrder.purchase.id,
        amountMinor: 2800n,
        confirmsMerchant: false,
      },
    ]);

    // 2. Refund-paired lines on keeper: $100 order with paired -$20 refund credit + -$20 refund tx,
    // settled by a $100 cross-store bank charge.
    const refundedOrder = await seedOrder(world, {
      orderId: "SYN-REFUND-PAIR",
      lines: [{ name: "Monitor", costMinor: 10000n }],
    });
    const refundTx = await seedBankTransaction(ctx.db, {
      accountId: world.cardAccount.id,
      amount: -2000n,
      kind: "refund",
      status: "posted",
      merchant: world.orderStore.name,
      rawDescription: "Partial refund",
      transactionDate: ORDER_DATE,
      postedDate: ORDER_DATE,
    });
    await createPurchaseEventRecords(
      ctx.db,
      "FinancialTransactionAllocation",
      [
        {
          transactionId: refundTx.id,
          purchaseId: refundedOrder.purchase.id,
          amountMinor: -2000n,
          confirmsMerchant: false,
        },
      ],
      ctx.actor,
    );
    await insertWithShortcode(ctx.db, "expense", {
      purchaseId: refundedOrder.purchase.id,
      name: "Partial refund credit",
      cost: -2000n,
      date: ORDER_DATE,
      costType: "materials",
      trade: "other",
      lineKind: "principal",
      lineBasis: "allocation",
      economicRole: "vendor",
      future: false,
      bookingTransactionCode: refundTx.shortcode,
    });
    const charge100 = await seedBankDonor(world, { amountMinor: 10000n });
    await merge(refundedOrder.purchase, [charge100.purchase]);
    const refundedLines = await getDb(ctx.db)
      .select({ cost: expense.cost })
      .from(expense)
      .where(
        and(
          eq(expense.purchaseId, refundedOrder.purchase.id),
          notDeleted(expense),
        ),
      );
    expect(refundedLines.reduce((s, r) => s + (r.cost ?? 0n), 0n)).toBe(8000n);
    expect(
      await liveAllocationsFor(ctx.db, [refundTx.id, charge100.tx.id]),
    ).toHaveLength(2);

    // 3. Donor completing an order already partly paid ($40 posted on keeper + $60 cross-store donor).
    const partialOrder = await seedOrder(world, {
      orderId: "SYN-PARTIAL-PAID",
      lines: [{ name: "Chair", costMinor: 10000n }],
    });
    const firstCharge = await seedBankTransaction(ctx.db, {
      accountId: world.cardAccount.id,
      amount: 4000n,
      kind: "purchase",
      status: "posted",
      merchant: world.orderStore.name,
      rawDescription: world.orderStore.name,
      transactionDate: ORDER_DATE,
      postedDate: ORDER_DATE,
    });
    await createPurchaseEventRecords(
      ctx.db,
      "FinancialTransactionAllocation",
      [
        {
          transactionId: firstCharge.id,
          purchaseId: partialOrder.purchase.id,
          amountMinor: 4000n,
          confirmsMerchant: false,
        },
      ],
      ctx.actor,
    );
    const secondCharge = await seedBankDonor(world, { amountMinor: 6000n });
    await merge(partialOrder.purchase, [secondCharge.purchase]);
    const partialAllocs = await liveAllocationsFor(ctx.db, [
      firstCharge.id,
      secondCharge.tx.id,
    ]);
    expect(partialAllocs).toHaveLength(2);
    expect(partialAllocs.reduce((s, a) => s + a.amountMinor, 0n)).toBe(10000n);
    const partialLines = await getDb(ctx.db)
      .select({ cost: expense.cost })
      .from(expense)
      .where(
        and(
          eq(expense.purchaseId, partialOrder.purchase.id),
          notDeleted(expense),
        ),
      );
    expect(partialLines.reduce((s, r) => s + (r.cost ?? 0n), 0n)).toBe(10000n);
    await assertNoOrphanedLiveExpenses(ctx.db);
  });
});
