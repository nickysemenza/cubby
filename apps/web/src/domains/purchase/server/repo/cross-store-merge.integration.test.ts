import {
  type FinancialTransactionId,
  parseEntityId,
  parseShortcodeFor,
  type PurchaseId,
} from "@cubby/schemas/identifiers";
import { recordSourceTransactionRecordsInput } from "@cubby/schemas/source-transaction-record";
import { and, eq, inArray, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { updateExpense } from "~/domains/expense/server/repo/crud";
import { seedBankTransaction } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import { createPurchaseEventRecords } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { reconcileBankTransaction } from "~/domains/financial-transaction/server/repo/reconcile-bank-transaction";
import { appendOrderEvidence } from "~/domains/purchase-money/server/repo/order-evidence";
import {
  reconcilePurchaseOrder,
  reconcilePurchaseSettlementAdjustment,
  SETTLEMENT_ADJUSTMENT_FIELD,
} from "~/domains/purchase-money/server/repo/reconcile-purchase-order";
import { sourceOrderKey } from "~/domains/purchase-money/server/repo/source-order-key";
import { recordSourceTransactionRecords } from "~/domains/transaction-import/server/repo/source-transaction-record";
import { merchantVendorInferenceFor } from "~/domains/vendor/server/repo/merchant-vendor-inference";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  expense,
  financialTransaction,
  financialTransactionAllocation,
  purchase,
  purchasePaymentEvidence,
  sourceOrderObservation,
  sourceTransactionRecord,
} from "~/server/db/schema";
import { decisionCurrentState } from "~/server/db/tables/field-provenance";

import { foldPurchasePair, mergePurchases, readPurchaseById } from "./purchase";

const ORDER_DATE = "2026-09-10";
const BANK_MERCHANT = "SYNTHETIC PAY GATEWAY 901";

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
      id: financialTransactionAllocation.id,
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
    .select({ id: expense.id, purchaseId: expense.purchaseId })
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

describe("cross-store purchase merge and whole-set settlement booking", () => {
  const ctx = withTestDb();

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

  async function seedItemizedOrder(
    world: Awaited<ReturnType<typeof seedWorld>>,
    input: {
      orderId: string | null;
      lines: readonly {
        name: string;
        costMinor: bigint;
        lineKind?: "principal" | "tax" | "shipping" | "discount";
      }[];
      statedTotalMinor?: bigint | null;
      vendorAccountId?: PurchaseId extends never ? never : string | null;
      sourceCurrency?: string | null;
      sourceStatedTotalMinor?: number | null;
      fxStatus?: "estimated" | "settled" | "manual" | null;
    },
  ) {
    const sum = input.lines.reduce((s, l) => s + l.costMinor, 0n);
    const p = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: world.orderStore.id,
      orderId: input.orderId,
      date: ORDER_DATE,
      statedTotal:
        input.statedTotalMinor === undefined ? sum : input.statedTotalMinor,
      purchaserOverrideId: world.party.id,
      ...(input.sourceCurrency
        ? {
            sourceCurrency: input.sourceCurrency,
            sourceStatedTotalMinor: input.sourceStatedTotalMinor ?? null,
            fxStatus: input.fxStatus ?? "estimated",
          }
        : {}),
    });
    const createdLines = await createPurchaseEventRecords(
      ctx.db,
      "expense",
      input.lines.map((line) => ({
        purchaseId: p.id,
        name: line.name,
        cost: line.costMinor,
        date: ORDER_DATE,
        lineBasis: "item_line" as const,
        lineKind: line.lineKind ?? ("principal" as const),
        economicRole: "vendor" as const,
        costType: "materials" as const,
        trade: "other" as const,
        future: false,
      })),
    );
    return { purchase: p, expenses: createdLines };
  }

  async function seedBankOnlyPurchase(
    world: Awaited<ReturnType<typeof seedWorld>>,
    input: {
      amountMinor: bigint;
      merchant?: string;
      vendorId?: typeof world.bankStore.id;
      orderId?: string | null;
      status?: "posted" | "pending";
      vendorAccountId?: typeof purchase.$inferInsert.vendorAccountId;
    },
  ) {
    const merchant = input.merchant ?? BANK_MERCHANT;
    const txRow = await seedBankTransaction(ctx.db, {
      accountId: world.cardAccount.id,
      merchant,
      rawDescription: merchant,
      kind: "purchase",
      status: input.status ?? "posted",
      transactionDate: ORDER_DATE,
      postedDate: input.status === "pending" ? null : ORDER_DATE,
      amount: input.amountMinor,
    });
    const p = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: input.vendorId ?? world.bankStore.id,
      orderId: input.orderId ?? null,
      date: ORDER_DATE,
      statedTotal: null,
      vendorAccountId: input.vendorAccountId ?? null,
      purchaserOverrideId: world.party.id,
    });
    const [lump] = await createPurchaseEventRecords(ctx.db, "expense", [
      {
        purchaseId: p.id,
        name: merchant,
        cost: input.amountMinor,
        date: ORDER_DATE,
        lineBasis: "allocation",
        lineKind: "principal",
        economicRole: "vendor",
        costType: "materials",
        trade: "other",
        bookingTransactionCode: txRow.shortcode,
        future: false,
      },
    ]);
    await createPurchaseEventRecords(ctx.db, "FinancialTransactionAllocation", [
      {
        transactionId: txRow.id,
        purchaseId: p.id,
        amountMinor: input.amountMinor,
        confirmsMerchant: true,
      },
    ]);
    return { purchase: p, expense: lump!, transaction: txRow };
  }

  it("merges across two stores with exact totals, keeps order store, drops store account, and does not teach merchant inference", async () => {
    const world = await seedWorld();
    const donorAccount = await insertWithShortcode(ctx.db, "vendorAccount", {
      vendorId: world.bankStore.id,
      ledgerPartyId: world.party.id,
    });
    const order = await seedItemizedOrder(world, {
      orderId: "SYN-EXACT-1",
      lines: [
        { name: "Synthetic Widget", costMinor: 4500n },
        { name: "Tax", costMinor: 500n, lineKind: "tax" },
      ],
    });
    const bank = await seedBankOnlyPurchase(world, {
      amountMinor: 5000n,
      vendorAccountId: donorAccount.id,
    });

    expect(await totalLiveSpendMinor(ctx.db)).toBe(10000n);

    const result = await mergePurchases(
      ctx.db,
      {
        keepId: parseShortcodeFor("purchase", order.purchase.shortcode),
        mergeIds: [parseShortcodeFor("purchase", bank.purchase.shortcode)],
      },
      ctx.actor,
    );

    expect(result.mergeSummary.merged).toBe(1);
    expect(result.purchase.vendorId).toBe(world.orderStore.shortcode);
    expect(result.purchase.vendorAccountId).toBeNull();
    expect(result.purchase.orderId).toBe("SYN-EXACT-1");
    expect(result.purchase.financialReconciliation.status).toBe("match");
    expect(result.purchase.financialReconciliation.delta).toBe(0);

    expect(await totalLiveSpendMinor(ctx.db)).toBe(5000n);
    const allocs = await liveAllocationsFor(ctx.db, [bank.transaction.id]);
    expect(allocs).toHaveLength(1);
    expect(allocs[0]).toMatchObject({
      transactionId: bank.transaction.id,
      purchaseId: order.purchase.id,
      amountMinor: 5000n,
      confirmsMerchant: false,
    });

    const [savedTx] = await getDb(ctx.db)
      .select({
        merchant: financialTransaction.merchant,
        rawDescription: financialTransaction.rawDescription,
      })
      .from(financialTransaction)
      .where(eq(financialTransaction.id, bank.transaction.id));
    expect(savedTx?.merchant).toBe(BANK_MERCHANT);
    expect(savedTx?.rawDescription).toBe(BANK_MERCHANT);

    const inferred = await merchantVendorInferenceFor(ctx.db, BANK_MERCHANT);
    expect(inferred.status).toBe("none");

    await assertNoOrphanedLiveExpenses(ctx.db);
  });

  it("merges one cent apart in each direction via a single signed adjustment Expense with stable provenance", async () => {
    const world = await seedWorld();

    // Direction 1: order $80.01, bank $80.00 -> -$0.01 adjustment -> spend $80.00
    const orderOver = await seedItemizedOrder(world, {
      orderId: "SYN-CENT-DOWN",
      lines: [
        { name: "Synthetic Item A", costMinor: 7500n },
        { name: "Estimated tax", costMinor: 501n, lineKind: "tax" },
      ],
    });
    const bankLess = await seedBankOnlyPurchase(world, {
      amountMinor: 8000n,
      merchant: "SYNTHETIC PAY DOWN",
    });

    expect(await totalLiveSpendMinor(ctx.db)).toBe(16001n);
    const mergedDown = await mergePurchases(
      ctx.db,
      {
        keepId: parseShortcodeFor("purchase", orderOver.purchase.shortcode),
        mergeIds: [parseShortcodeFor("purchase", bankLess.purchase.shortcode)],
      },
      ctx.actor,
    );
    expect(mergedDown.purchase.vendorId).toBe(world.orderStore.shortcode);
    expect(mergedDown.purchase.financialReconciliation.status).toBe("match");
    expect(mergedDown.purchase.financialReconciliation.delta).toBe(0);
    expect(mergedDown.purchase.reconciliation).toBe("match");
    expect(await totalLiveSpendMinor(ctx.db)).toBe(8000n);

    const downLines = await getDb(ctx.db)
      .select()
      .from(expense)
      .where(
        and(eq(expense.purchaseId, orderOver.purchase.id), notDeleted(expense)),
      );
    const downAdj = downLines.filter((e) => e.lineKind === "other_adjustment");
    expect(downAdj).toHaveLength(1);
    expect(downAdj[0]?.cost).toBe(-1n);
    const [downProv] = await getDb(ctx.db)
      .select({ value: decisionCurrentState.value })
      .from(decisionCurrentState)
      .where(
        and(
          eq(decisionCurrentState.channel, "assignment"),
          eq(decisionCurrentState.subject, `purchase:${orderOver.purchase.id}`),
          eq(decisionCurrentState.slot, SETTLEMENT_ADJUSTMENT_FIELD),
          eq(decisionCurrentState.kind, "set"),
        ),
      );
    expect(downProv?.value).toBe(downAdj[0]?.id);
    const downAllocs = await liveAllocationsFor(ctx.db, [
      bankLess.transaction.id,
    ]);
    expect(downAllocs).toHaveLength(1);
    expect(downAllocs[0]).toMatchObject({
      purchaseId: orderOver.purchase.id,
      amountMinor: 8000n,
      confirmsMerchant: false,
    });

    // Direction 2: order $80.00, bank $80.01 -> +$0.01 adjustment -> spend $80.01
    const orderUnder = await seedItemizedOrder(world, {
      orderId: "SYN-CENT-UP",
      lines: [
        { name: "Synthetic Item B", costMinor: 7500n },
        { name: "Estimated tax", costMinor: 500n, lineKind: "tax" },
      ],
    });
    const bankMore = await seedBankOnlyPurchase(world, {
      amountMinor: 8001n,
      merchant: "SYNTHETIC PAY UP",
    });

    expect(await totalLiveSpendMinor(ctx.db)).toBe(8000n + 8000n + 8001n);
    const mergedUp = await mergePurchases(
      ctx.db,
      {
        keepId: parseShortcodeFor("purchase", orderUnder.purchase.shortcode),
        mergeIds: [parseShortcodeFor("purchase", bankMore.purchase.shortcode)],
      },
      ctx.actor,
    );
    expect(mergedUp.purchase.financialReconciliation.status).toBe("match");
    expect(mergedUp.purchase.financialReconciliation.delta).toBe(0);
    expect(mergedUp.purchase.reconciliation).toBe("match");
    expect(await totalLiveSpendMinor(ctx.db)).toBe(8000n + 8001n);

    const upLines = await getDb(ctx.db)
      .select()
      .from(expense)
      .where(
        and(
          eq(expense.purchaseId, orderUnder.purchase.id),
          notDeleted(expense),
        ),
      );
    const upAdj = upLines.filter((e) => e.lineKind === "other_adjustment");
    expect(upAdj).toHaveLength(1);
    expect(upAdj[0]?.cost).toBe(1n);
    const upAllocs = await liveAllocationsFor(ctx.db, [
      bankMore.transaction.id,
    ]);
    expect(upAllocs).toHaveLength(1);
    expect(upAllocs[0]).toMatchObject({
      purchaseId: orderUnder.purchase.id,
      amountMinor: 8001n,
      confirmsMerchant: false,
    });
    await assertNoOrphanedLiveExpenses(ctx.db);
  });

  it("explains a gift card gap before any adjustment and records the stored-value payment", async () => {
    const world = await seedWorld();
    const giftCardAccount = await insertWithShortcode(
      ctx.db,
      "financialAccount",
      {
        name: "Synthetic Store Gift Card",
        ledgerPartyId: world.party.id,
        providerVendorId: world.orderStore.id,
        identity: { kind: "stored_value" },
        cardNumbers: [],
        sourceAliases: [],
        notes: null,
      },
    );
    const order = await seedItemizedOrder(world, {
      orderId: "SYN-GC-100",
      lines: [{ name: "Synthetic Jacket", costMinor: 10000n }],
    });
    await getDb(ctx.db)
      .insert(purchasePaymentEvidence)
      .values([
        {
          purchaseId: order.purchase.id,
          amountMinor: 2500n,
          tender: "stored_value",
          description: "Gift card",
          evidenceIndex: 0,
        },
        {
          purchaseId: order.purchase.id,
          amountMinor: 7500n,
          tender: "card",
          cardLastFour: "4242",
          description: "Visa 4242",
          evidenceIndex: 1,
        },
      ]);
    const bank = await seedBankOnlyPurchase(world, {
      amountMinor: 7500n,
      merchant: "SYNTHETIC PAY GC",
    });

    expect(await totalLiveSpendMinor(ctx.db)).toBe(17500n);

    const merged = await mergePurchases(
      ctx.db,
      {
        keepId: parseShortcodeFor("purchase", order.purchase.shortcode),
        mergeIds: [parseShortcodeFor("purchase", bank.purchase.shortcode)],
      },
      ctx.actor,
    );

    // Total spending stays $100.00 (never reduced by gift card), no adjustment line created.
    expect(await totalLiveSpendMinor(ctx.db)).toBe(10000n);
    const liveLines = await getDb(ctx.db)
      .select()
      .from(expense)
      .where(
        and(eq(expense.purchaseId, order.purchase.id), notDeleted(expense)),
      );
    expect(liveLines).toHaveLength(1);
    expect(liveLines.some((e) => e.lineKind === "other_adjustment")).toBe(
      false,
    );

    // Stored-value payment is recorded on the gift card account + card allocation moved over.
    expect(merged.purchase.financialReconciliation.status).toBe("match");
    expect(merged.purchase.financialReconciliation.delta).toBe(0);
    expect(merged.purchase.financialReconciliation.postedTotal).toBe(100);

    const orderAllocs = await getDb(ctx.db)
      .select({
        transactionId: financialTransactionAllocation.transactionId,
        amountMinor: financialTransactionAllocation.amountMinor,
        confirmsMerchant: financialTransactionAllocation.confirmsMerchant,
        accountId: financialTransaction.accountId,
      })
      .from(financialTransactionAllocation)
      .innerJoin(
        financialTransaction,
        eq(
          financialTransaction.id,
          financialTransactionAllocation.transactionId,
        ),
      )
      .where(
        and(
          eq(financialTransactionAllocation.purchaseId, order.purchase.id),
          notDeleted(financialTransactionAllocation),
        ),
      );
    expect(orderAllocs).toHaveLength(2);
    const cardAlloc = orderAllocs.find(
      (a) => a.transactionId === bank.transaction.id,
    );
    const gcAlloc = orderAllocs.find((a) => a.accountId === giftCardAccount.id);
    expect(cardAlloc).toMatchObject({
      amountMinor: 7500n,
      confirmsMerchant: false,
    });
    expect(gcAlloc).toMatchObject({
      amountMinor: 2500n,
    });
    // One live allocation per charge.
    const allChargeAllocs = await liveAllocationsFor(ctx.db, [
      bank.transaction.id,
      gcAlloc!.transactionId,
    ]);
    expect(allChargeAllocs).toHaveLength(2);
    await assertNoOrphanedLiveExpenses(ctx.db);
  });

  it("merges two bank-only charges for one order together in a single booking plan", async () => {
    const world = await seedWorld();
    const order = await seedItemizedOrder(world, {
      orderId: "SYN-TWO-CHARGES",
      lines: [
        { name: "Synthetic Ticket 1", costMinor: 6000n },
        { name: "Synthetic Ticket 2", costMinor: 4000n },
      ],
    });
    const bank1 = await seedBankOnlyPurchase(world, {
      amountMinor: 6000n,
      merchant: "SYNTHETIC GATEWAY PART 1",
    });
    const bank2 = await seedBankOnlyPurchase(world, {
      amountMinor: 4000n,
      merchant: "SYNTHETIC GATEWAY PART 2",
    });

    expect(await totalLiveSpendMinor(ctx.db)).toBe(20000n);

    const merged = await mergePurchases(
      ctx.db,
      {
        keepId: parseShortcodeFor("purchase", order.purchase.shortcode),
        mergeIds: [
          parseShortcodeFor("purchase", bank1.purchase.shortcode),
          parseShortcodeFor("purchase", bank2.purchase.shortcode),
        ],
      },
      ctx.actor,
    );

    expect(merged.mergeSummary.merged).toBe(2);
    expect(merged.purchase.vendorId).toBe(world.orderStore.shortcode);
    expect(merged.purchase.financialReconciliation.status).toBe("match");
    expect(merged.purchase.financialReconciliation.delta).toBe(0);
    expect(await totalLiveSpendMinor(ctx.db)).toBe(10000n);

    const allocs = await liveAllocationsFor(ctx.db, [
      bank1.transaction.id,
      bank2.transaction.id,
    ]);
    expect(allocs).toHaveLength(2);
    for (const alloc of allocs) {
      expect(alloc.purchaseId).toBe(order.purchase.id);
      expect(alloc.confirmsMerchant).toBe(false);
    }
    await assertNoOrphanedLiveExpenses(ctx.db);
  });

  it("refuses cross-store merge when the donor has a member-edited line and leaves all money untouched", async () => {
    const world = await seedWorld();
    const order = await seedItemizedOrder(world, {
      orderId: "SYN-EDITED-DONOR",
      lines: [{ name: "Synthetic Lamp", costMinor: 5000n }],
    });
    const bank = await seedBankOnlyPurchase(world, { amountMinor: 5000n });

    await updateExpense(
      ctx.db,
      parseShortcodeFor("expense", bank.expense.shortcode),
      { name: "Member edited description" },
      ctx.actor,
    );

    expect(await totalLiveSpendMinor(ctx.db)).toBe(10000n);

    await expect(
      mergePurchases(
        ctx.db,
        {
          keepId: parseShortcodeFor("purchase", order.purchase.shortcode),
          mergeIds: [parseShortcodeFor("purchase", bank.purchase.shortcode)],
        },
        ctx.actor,
      ),
    ).rejects.toThrow(/edited or non-placeholder/i);

    expect(await totalLiveSpendMinor(ctx.db)).toBe(10000n);
    const allocs = await liveAllocationsFor(ctx.db, [bank.transaction.id]);
    expect(allocs).toHaveLength(1);
    expect(allocs[0]?.purchaseId).toBe(bank.purchase.id);
    await assertNoOrphanedLiveExpenses(ctx.db);
  });

  it("refuses when the donor carries an order number or an accepted order source", async () => {
    const world = await seedWorld();
    const order = await seedItemizedOrder(world, {
      orderId: "SYN-ORDER-A",
      lines: [{ name: "Synthetic Chair", costMinor: 5000n }],
    });
    const bankWithOrderId = await seedBankOnlyPurchase(world, {
      amountMinor: 5000n,
      orderId: "SYN-ORDER-B",
    });

    expect(await totalLiveSpendMinor(ctx.db)).toBe(10000n);

    await expect(
      mergePurchases(
        ctx.db,
        {
          keepId: parseShortcodeFor("purchase", order.purchase.shortcode),
          mergeIds: [
            parseShortcodeFor("purchase", bankWithOrderId.purchase.shortcode),
          ],
        },
        ctx.actor,
      ),
    ).rejects.toThrow(/separate transactions|order id/i);

    // Donor without orderId on keeper, but donor itself has an order number -> still refuses.
    const unnumberedOrder = await seedItemizedOrder(world, {
      orderId: null,
      lines: [{ name: "Synthetic Stool", costMinor: 5000n }],
    });
    await expect(
      mergePurchases(
        ctx.db,
        {
          keepId: parseShortcodeFor(
            "purchase",
            unnumberedOrder.purchase.shortcode,
          ),
          mergeIds: [
            parseShortcodeFor("purchase", bankWithOrderId.purchase.shortcode),
          ],
        },
        ctx.actor,
      ),
    ).rejects.toThrow(/has an order number/i);

    // Donor with an accepted order source (even with orderId: null) -> refuses.
    const bankWithSource = await seedBankOnlyPurchase(world, {
      amountMinor: 5000n,
    });
    await getDb(ctx.db)
      .insert(sourceOrderObservation)
      .values({
        orderKey: `${world.bankStore.id}/synthetic-src`,
        purchaseId: bankWithSource.purchase.id,
        vendorId: world.bankStore.id,
        ledgerPartyId: world.party.id,
        sourceKind: "vendor_export",
        sourceExternalKey: "synthetic-src-ext",
        checksum: "a".repeat(64),
        contentFingerprint: "b".repeat(64),
        extraction: {
          status: "ready",
          candidate: {
            orderId: null,
            currency: "USD",
            merchant: "Synthetic Pay Gateway",
            orderedAt: ORDER_DATE,
            printedGrandTotal: 50,
            lines: [
              {
                title: "Synthetic",
                amount: 50,
                costType: "materials",
                lineKind: "principal",
              },
            ],
            payments: [],
          },
        },
        productBindings: [],
      });
    await expect(
      mergePurchases(
        ctx.db,
        {
          keepId: parseShortcodeFor("purchase", order.purchase.shortcode),
          mergeIds: [
            parseShortcodeFor("purchase", bankWithSource.purchase.shortcode),
          ],
        },
        ctx.actor,
      ),
    ).rejects.toThrow(/accepted order source/i);

    expect(await totalLiveSpendMinor(ctx.db)).toBe(20000n);
    const allocs = await liveAllocationsFor(ctx.db, [
      bankWithOrderId.transaction.id,
      bankWithSource.transaction.id,
    ]);
    expect(allocs).toHaveLength(2);
    await assertNoOrphanedLiveExpenses(ctx.db);
  });

  it("refuses a large unexplained gap beyond RECONCILIATION_TOLERANCE and leaves money untouched", async () => {
    const world = await seedWorld();
    const order = await seedItemizedOrder(world, {
      orderId: "SYN-LARGE-GAP",
      lines: [{ name: "Synthetic Table", costMinor: 10000n }],
    });
    const bank = await seedBankOnlyPurchase(world, { amountMinor: 8000n });

    expect(await totalLiveSpendMinor(ctx.db)).toBe(18000n);

    await expect(
      mergePurchases(
        ctx.db,
        {
          keepId: parseShortcodeFor("purchase", order.purchase.shortcode),
          mergeIds: [parseShortcodeFor("purchase", bank.purchase.shortcode)],
        },
        ctx.actor,
      ),
    ).rejects.toThrow(/exceeds the .* settlement tolerance/i);

    expect(await totalLiveSpendMinor(ctx.db)).toBe(18000n);
    const allocs = await liveAllocationsFor(ctx.db, [bank.transaction.id]);
    expect(allocs).toHaveLength(1);
    expect(allocs[0]?.purchaseId).toBe(bank.purchase.id);
    await assertNoOrphanedLiveExpenses(ctx.db);
  });

  it("survives statement re-import and order re-import after cross-store merge without recreating donor or changing store", async () => {
    const world = await seedWorld();
    const orderId = "SYN-REIMPORT-1";
    const checksum = "c".repeat(64);
    const [observation] = await appendOrderEvidence(ctx.db, [
      {
        orderKey: sourceOrderKey({ vendorId: world.orderStore.id, orderId }),
        input: {
          runId: null,
          vendorId: world.orderStore.id,
          vendorAccountId: null,
          ledgerPartyId: world.party.id,
          source: {
            kind: "vendor_export",
            externalKey: "synthetic-order-reimport",
            checksum,
          },
          primaryDocumentImageId: null,
          screenshotImageId: null,
          extraction: {
            status: "ready",
            candidate: {
              orderId,
              currency: "USD",
              merchant: world.orderStore.name,
              orderedAt: ORDER_DATE,
              printedGrandTotal: 60.01,
              sourceEvent: "confirmation",
              lines: [
                {
                  title: "Synthetic Kettle",
                  amount: 55,
                  costType: "materials",
                  lineKind: "principal",
                },
                {
                  title: "Tax",
                  amount: 5.01,
                  costType: "services",
                  lineKind: "tax",
                },
              ],
              payments: [
                {
                  amount: 60.01,
                  tender: "card",
                  cardLastFour: "4242",
                  chargedAt: `${ORDER_DATE}T12:00:00.000Z`,
                },
              ],
            },
          },
        },
      },
    ]);
    const settledOrder = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: observation!.id },
      { actor: ctx.actor },
    );
    expect(settledOrder.kind).toBe("created_from_order");
    const orderPurchaseId =
      settledOrder.kind === "created_from_order"
        ? settledOrder.purchaseId
        : null;
    expect(orderPurchaseId).toBeTruthy();

    // Import a real statement row under the bank store.
    const stmtRow = {
      rowPosition: 1,
      providerTransactionId: "syn-reimport-tx-1",
      providerAccountId: "synthetic-card-acct",
      accountDescriptor: "Synthetic Card",
      statementDate: ORDER_DATE,
      providerAmount: -60,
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
    await recordSourceTransactionRecords(
      ctx.db,
      recordSourceTransactionRecordsInput.parse({
        import: {
          source: "monarch",
          label: "stmt-1.json",
          fingerprint: "syn-reimport-stmt-1",
          dateKind: "posted",
          rowCountDeclared: 1,
          observedAt: "2026-09-11T10:00:00.000Z",
          notes: null,
        },
        rows: [stmtRow],
      }),
      ctx.actor,
    );
    const [firstStr] = await getDb(ctx.db)
      .select()
      .from(sourceTransactionRecord)
      .where(
        eq(sourceTransactionRecord.providerTransactionId, "syn-reimport-tx-1"),
      );
    const firstBankRec = await reconcileBankTransaction(ctx.db, firstStr!.id, {
      actor: ctx.actor,
    });
    expect(firstBankRec.kind).not.toBe("skipped");
    const [reloadedStr] = await getDb(ctx.db)
      .select()
      .from(sourceTransactionRecord)
      .where(eq(sourceTransactionRecord.id, firstStr!.id));
    const bankTxId = reloadedStr!.acceptedTransactionId!;
    expect(bankTxId).toBeTruthy();

    // Ensure the bank charge has a bank-only Purchase under bankStore.
    const [bankTxRow] = await getDb(ctx.db)
      .select()
      .from(financialTransaction)
      .where(eq(financialTransaction.id, bankTxId));
    const bankPurchase = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: world.bankStore.id,
      orderId: null,
      date: ORDER_DATE,
      statedTotal: null,
      purchaserOverrideId: world.party.id,
    });
    await createPurchaseEventRecords(ctx.db, "expense", [
      {
        purchaseId: bankPurchase.id,
        name: BANK_MERCHANT,
        cost: 6000n,
        date: ORDER_DATE,
        lineBasis: "allocation",
        lineKind: "principal",
        economicRole: "vendor",
        costType: "materials",
        trade: "other",
        bookingTransactionCode: bankTxRow!.shortcode,
        future: false,
      },
    ]);
    await createPurchaseEventRecords(ctx.db, "FinancialTransactionAllocation", [
      {
        transactionId: bankTxId,
        purchaseId: bankPurchase.id,
        amountMinor: 6000n,
        confirmsMerchant: true,
      },
    ]);

    const [orderRow] = await getDb(ctx.db)
      .select({ id: purchase.id, shortcode: purchase.shortcode })
      .from(purchase)
      .where(eq(purchase.id, parseEntityId("purchase", orderPurchaseId!)));

    expect(await totalLiveSpendMinor(ctx.db)).toBe(12001n);

    // Cross-store merge with 1-cent difference ($60.01 order vs $60.00 card charge).
    await mergePurchases(
      ctx.db,
      {
        keepId: parseShortcodeFor("purchase", orderRow!.shortcode),
        mergeIds: [parseShortcodeFor("purchase", bankPurchase.shortcode)],
      },
      ctx.actor,
    );

    expect(await totalLiveSpendMinor(ctx.db)).toBe(6000n);
    const livePurchasesAfterMerge = await getDb(ctx.db)
      .select({ id: purchase.id, vendorId: purchase.vendorId })
      .from(purchase)
      .where(notDeleted(purchase));
    expect(livePurchasesAfterMerge).toEqual([
      { id: orderRow!.id, vendorId: world.orderStore.id },
    ]);

    // Statement re-import of the same transaction -> neither recreates donor nor changes store.
    await recordSourceTransactionRecords(
      ctx.db,
      recordSourceTransactionRecordsInput.parse({
        import: {
          source: "monarch",
          label: "stmt-2.json",
          fingerprint: "syn-reimport-stmt-2",
          dateKind: "posted",
          rowCountDeclared: 1,
          observedAt: "2026-09-12T10:00:00.000Z",
          notes: null,
        },
        rows: [stmtRow],
      }),
      ctx.actor,
    );
    const allStrs = await getDb(ctx.db)
      .select()
      .from(sourceTransactionRecord)
      .where(
        eq(sourceTransactionRecord.providerTransactionId, "syn-reimport-tx-1"),
      );
    for (const str of allStrs) {
      await reconcileBankTransaction(ctx.db, str.id, { actor: ctx.actor });
    }

    // Order re-import of the same observation -> noop, preserves store and adjustment line.
    const reimportedOrder = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: observation!.id },
      { actor: ctx.actor },
    );
    expect(reimportedOrder.kind).toBe("noop");

    const livePurchasesAfterReimports = await getDb(ctx.db)
      .select({ id: purchase.id, vendorId: purchase.vendorId })
      .from(purchase)
      .where(notDeleted(purchase));
    expect(livePurchasesAfterReimports).toEqual([
      { id: orderRow!.id, vendorId: world.orderStore.id },
    ]);
    expect(await totalLiveSpendMinor(ctx.db)).toBe(6000n);

    const allocs = await liveAllocationsFor(ctx.db, [bankTxId]);
    expect(allocs).toHaveLength(1);
    expect(allocs[0]).toMatchObject({
      purchaseId: orderRow!.id,
      amountMinor: 6000n,
      confirmsMerchant: false,
    });
    expect(
      (await merchantVendorInferenceFor(ctx.db, BANK_MERCHANT)).status,
    ).toBe("none");
    await assertNoOrphanedLiveExpenses(ctx.db);
  });

  it("is idempotent on a second run: re-running adjustment adds nothing and updates in place, and re-merging fails cleanly without adding anything", async () => {
    const world = await seedWorld();
    const order = await seedItemizedOrder(world, {
      orderId: "SYN-IDEMPOTENT-1",
      lines: [{ name: "Synthetic Mug", costMinor: 2501n }],
    });
    const bank = await seedBankOnlyPurchase(world, { amountMinor: 2500n });

    expect(await totalLiveSpendMinor(ctx.db)).toBe(5001n);

    // Also verify `foldPurchasePair` (which calls `preparePurchasePairMerge` -> `mergePurchases`)
    // keeps the order side even when the bank-only Purchase is passed as `primary`.
    const pair = await foldPurchasePair(ctx.db, {
      primary: {
        id: bank.purchase.id,
        shortcode: bank.purchase.shortcode,
        orderId: bank.purchase.orderId,
      },
      secondary: {
        id: order.purchase.id,
        shortcode: order.purchase.shortcode,
        orderId: order.purchase.orderId,
      },
      actor: ctx.actor,
    });
    expect(pair.keeper.id).toBe(order.purchase.id);
    expect(pair.loser.id).toBe(bank.purchase.id);
    expect(await totalLiveSpendMinor(ctx.db)).toBe(2500n);

    const linesAfterFirst = await getDb(ctx.db)
      .select()
      .from(expense)
      .where(
        and(eq(expense.purchaseId, order.purchase.id), notDeleted(expense)),
      );
    const adjFirst = linesAfterFirst.filter(
      (e) => e.lineKind === "other_adjustment",
    );
    expect(adjFirst).toHaveLength(1);
    expect(adjFirst[0]?.cost).toBe(-1n);

    // Second run of adjustment reconciliation adds nothing.
    const secondRun = await reconcilePurchaseSettlementAdjustment(
      ctx.db,
      order.purchase.id,
      ctx.actor,
    );
    expect(secondRun).toEqual({
      status: "unchanged",
      expenseId: adjFirst[0]!.id,
    });

    // Second call to mergePurchases on the already-merged pair refuses and adds nothing.
    await expect(
      mergePurchases(
        ctx.db,
        {
          keepId: parseShortcodeFor("purchase", order.purchase.shortcode),
          mergeIds: [parseShortcodeFor("purchase", bank.purchase.shortcode)],
        },
        ctx.actor,
      ),
    ).rejects.toThrow(/already merged|not found|no longer exists/i);

    // If the retained order line shifts by 2 cents ($25.01 -> $24.99 vs $25.00 paid),
    // re-running updates the SAME provenance-owned adjustment line from -1c to +1c without adding another.
    await getDb(ctx.db)
      .update(expense)
      .set({ cost: 2499n })
      .where(eq(expense.id, order.expenses[0]!.id));
    const updatedRun = await reconcilePurchaseSettlementAdjustment(
      ctx.db,
      order.purchase.id,
      ctx.actor,
    );
    expect(updatedRun).toEqual({
      status: "updated",
      expenseId: adjFirst[0]!.id,
    });
    const linesAfterUpdate = await getDb(ctx.db)
      .select()
      .from(expense)
      .where(
        and(eq(expense.purchaseId, order.purchase.id), notDeleted(expense)),
      );
    const adjAfterUpdate = linesAfterUpdate.filter(
      (e) => e.lineKind === "other_adjustment",
    );
    expect(adjAfterUpdate).toHaveLength(1);
    expect(adjAfterUpdate[0]?.id).toBe(adjFirst[0]?.id);
    expect(adjAfterUpdate[0]?.cost).toBe(1n);
    expect(await totalLiveSpendMinor(ctx.db)).toBe(2500n);

    const allocs = await liveAllocationsFor(ctx.db, [bank.transaction.id]);
    expect(allocs).toHaveLength(1);
    expect(allocs[0]).toMatchObject({
      purchaseId: order.purchase.id,
      amountMinor: 2500n,
      confirmsMerchant: false,
    });
    const kept = await readPurchaseById(ctx.db, order.purchase.id);
    expect(kept.vendorId).toBe(world.orderStore.shortcode);
    expect(kept.financialReconciliation.status).toBe("match");
    await assertNoOrphanedLiveExpenses(ctx.db);
  });

  it("never alters or drops a member-edited settlement adjustment line on re-run", async () => {
    const world = await seedWorld();
    const order = await seedItemizedOrder(world, {
      orderId: "SYN-PROT-ADJ",
      lines: [{ name: "Synthetic Cup", costMinor: 3001n }],
    });
    const bank = await seedBankOnlyPurchase(world, { amountMinor: 3000n });

    await mergePurchases(
      ctx.db,
      {
        keepId: parseShortcodeFor("purchase", order.purchase.shortcode),
        mergeIds: [parseShortcodeFor("purchase", bank.purchase.shortcode)],
      },
      ctx.actor,
    );

    const [adj] = await getDb(ctx.db)
      .select()
      .from(expense)
      .where(
        and(
          eq(expense.purchaseId, order.purchase.id),
          eq(expense.lineKind, "other_adjustment"),
          notDeleted(expense),
        ),
      );
    expect(adj?.cost).toBe(-1n);

    // Member edits the adjustment line.
    await updateExpense(
      ctx.db,
      parseShortcodeFor("expense", adj!.shortcode),
      { name: "Member reviewed tax rounding" },
      ctx.actor,
    );

    // If the retained order line shifts so a different adjustment would be needed,
    // reconciliation refuses rather than modifying the protected line.
    await getDb(ctx.db)
      .update(expense)
      .set({ cost: 3000n })
      .where(eq(expense.id, order.expenses[0]!.id));
    await expect(
      reconcilePurchaseSettlementAdjustment(
        ctx.db,
        order.purchase.id,
        ctx.actor,
      ),
    ).rejects.toThrow(/edited by a member/i);

    const [stillThere] = await getDb(ctx.db)
      .select()
      .from(expense)
      .where(and(eq(expense.id, adj!.id), notDeleted(expense)));
    expect(stillThere?.name).toBe("Member reviewed tax rounding");
    expect(stillThere?.cost).toBe(-1n);
    expect(await totalLiveSpendMinor(ctx.db)).toBe(2999n);
    const allocs = await liveAllocationsFor(ctx.db, [bank.transaction.id]);
    expect(allocs).toHaveLength(1);
    await assertNoOrphanedLiveExpenses(ctx.db);
  });

  it("explains a gift card gap plus 1-cent rounding without booking the gift card as an adjustment", async () => {
    const world = await seedWorld();
    const order = await seedItemizedOrder(world, {
      orderId: "SYN-GC-PLUS-CENT",
      lines: [{ name: "Synthetic Backpack", costMinor: 10001n }],
    });
    // No stored_value FinancialAccount exists yet; PurchasePaymentEvidence still
    // explains the $25.00 gift card before the -$0.01 rounding adjustment.
    await getDb(ctx.db)
      .insert(purchasePaymentEvidence)
      .values([
        {
          purchaseId: order.purchase.id,
          amountMinor: 2500n,
          tender: "stored_value",
          description: "Store credit",
          evidenceIndex: 0,
        },
        {
          purchaseId: order.purchase.id,
          amountMinor: 7500n,
          tender: "card",
          cardLastFour: "4242",
          description: "Visa 4242",
          evidenceIndex: 1,
        },
      ]);
    const bank = await seedBankOnlyPurchase(world, { amountMinor: 7500n });

    expect(await totalLiveSpendMinor(ctx.db)).toBe(17501n);

    await mergePurchases(
      ctx.db,
      {
        keepId: parseShortcodeFor("purchase", order.purchase.shortcode),
        mergeIds: [parseShortcodeFor("purchase", bank.purchase.shortcode)],
      },
      ctx.actor,
    );

    // Spend becomes $100.00 ($75 card + $25 store credit), with only a -$0.01 adjustment.
    expect(await totalLiveSpendMinor(ctx.db)).toBe(10000n);
    const adjs = await getDb(ctx.db)
      .select()
      .from(expense)
      .where(
        and(
          eq(expense.purchaseId, order.purchase.id),
          eq(expense.lineKind, "other_adjustment"),
          notDeleted(expense),
        ),
      );
    expect(adjs).toHaveLength(1);
    expect(adjs[0]?.cost).toBe(-1n);
    const allocs = await liveAllocationsFor(ctx.db, [bank.transaction.id]);
    expect(allocs).toHaveLength(1);
    expect(allocs[0]).toMatchObject({
      purchaseId: order.purchase.id,
      amountMinor: 7500n,
      confirmsMerchant: false,
    });
    await assertNoOrphanedLiveExpenses(ctx.db);
  });
});
