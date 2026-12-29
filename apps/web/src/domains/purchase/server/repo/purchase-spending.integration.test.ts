import { financialBookingInput } from "@cubby/schemas/financial-booking";
import { eq, isNull, and, sql } from "drizzle-orm";
import { createRepoIdentity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { expenseMonthlySummary } from "~/domains/expense/server/repo/analytics";
import { vendorExpenseAggregate } from "~/domains/financial-transaction/server/repo/financial-reconciliation";
import { insertPurchaseEventRows } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { partitionExpensesBySide } from "~/domains/fx/server/policy/fx-snap-policy";
import { snapForeignPurchasesFxInTransaction } from "~/domains/fx/server/repo/fx-snap";
import {
  bookFinancialTransaction,
  previewFinancialBooking,
} from "~/domains/purchase-money/server/repo/financial-booking";
import { getDb } from "~/server/db/helpers/core";
import {
  exchangeRate,
  expense,
  externalSource,
  financialTransaction,
  ledgerSourceClaim,
  purchase,
} from "~/server/db/schema";
import { findUnsettledOrdersWithBankDuplicatesDetailed } from "~/server/generic/problems/repo/unsettled-order-duplicates";
import { insertWithShortcode as insert } from "~/server/generic/shortcode/repo/shortcode-utils";

import { loadPurchaseSpending } from "./purchase-spending";

describe("loadPurchaseSpending charge/refund side parity (M5 & M3)", () => {
  const ctx = withTestDb();

  it("agrees across Calendar, Monthly, partitionExpensesBySide, and vendorExpenseAggregate for a receipt-first other_adjustment refund", async () => {
    const account = await createRepoIdentity(ctx, "financialAccount", {
      name: "Synthetic Checking",
      identity: { kind: "credit_card", network: "visa" },
    });
    const vendor = await insert(ctx.db, "vendor", {
      name: "Synthetic Cedar Market",
    });

    // Jan 15 $100 Purchase settled by a Jan 15 $100 charge, with a receipt-first
    // refund booked as `lineKind: "other_adjustment"` on Feb 28 whose bank
    // refund posts on Mar 2.
    const order = await insert(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-01-15",
      statedTotal: 10_000n,
    });
    const charge = await insert(ctx.db, "financialTransaction", {
      accountId: account.entityId,
      amount: 10_000n,
      kind: "purchase",
      status: "posted",
      transactionDate: "2026-01-15",
      postedDate: "2026-01-15",
      merchant: "Synthetic Cedar Market",
    });
    const refundTx = await insert(ctx.db, "financialTransaction", {
      accountId: account.entityId,
      amount: -2_000n,
      kind: "refund",
      status: "posted",
      transactionDate: null,
      postedDate: "2026-03-02",
      merchant: "Synthetic Cedar Market",
    });
    await insertPurchaseEventRows(ctx.db, "FinancialTransactionAllocation", {
      transactionId: charge.id,
      purchaseId: order.id,
      amountMinor: 10_000n,
    });
    await insertPurchaseEventRows(ctx.db, "FinancialTransactionAllocation", {
      transactionId: refundTx.id,
      purchaseId: order.id,
      amountMinor: -2_000n,
    });

    const itemLine = await insert(ctx.db, "expense", {
      purchaseId: order.id,
      date: "2026-01-15",
      name: "Synthetic coat",
      cost: 10_000n,
      costType: "materials",
      lineKind: "principal",
      economicRole: "vendor",
      lineBasis: "item_line",
      trade: "other",
    });
    const refundLine = await insert(ctx.db, "expense", {
      purchaseId: order.id,
      date: "2026-02-28",
      name: "Synthetic partial refund",
      cost: -2_000n,
      costType: "materials",
      lineKind: "other_adjustment",
      economicRole: "vendor",
      lineBasis: "item_line",
      trade: "other",
      bookingTransactionCode: refundTx.shortcode,
    });

    // 1. Calendar (`loadPurchaseSpending`): Jan $100 original gross + Feb 28 -$20 refund.
    const calendarEvents = await loadPurchaseSpending(ctx.db, {
      startDate: "2026-01-01",
      endDateExclusive: "2026-04-01",
    });
    expect(
      calendarEvents.map((event) => ({
        occurrence: event.occurrence,
        date: event.date,
        amount: event.amount,
        ledgerAmount: event.ledgerAmount,
        dateBasis: event.dateBasis,
        lines: event.lines.map(({ line }) => line.id),
        settlements: event.settlements.map(({ id }) => id),
        ambiguities: event.ambiguities,
      })),
    ).toEqual([
      {
        occurrence: "original",
        date: "2026-01-15",
        amount: 100,
        ledgerAmount: 100,
        dateBasis: "purchase",
        lines: [itemLine.shortcode],
        settlements: [],
        ambiguities: [],
      },
      {
        occurrence: "refund",
        date: "2026-02-28",
        amount: -20,
        ledgerAmount: -20,
        dateBasis: "expense_line",
        lines: [refundLine.shortcode],
        settlements: [],
        ambiguities: [],
      },
    ]);

    // 2. Monthly (`expenseMonthlySummary`): Jan $100 net, Feb $20 credit (-$20 net).
    const monthly = await expenseMonthlySummary(ctx.db, {});
    expect(monthly).toEqual([
      expect.objectContaining({
        month: "2026-01",
        actual: 100,
        credits: 0,
        net: 100,
      }),
      expect.objectContaining({
        month: "2026-02",
        actual: 0,
        credits: 20,
        net: -20,
      }),
    ]);

    // 3. Account (`FinancialTransaction`): bank refund remains dated Mar 2.
    const [accountTx] = await getDb(ctx.db)
      .select({ postedDate: financialTransaction.postedDate })
      .from(financialTransaction)
      .where(eq(financialTransaction.id, refundTx.id));
    expect(accountTx?.postedDate).toBe("2026-03-02");

    // 4. `partitionExpensesBySide` (pure policy) & `vendorExpenseAggregate` (SQL):
    // both classify itemLine as charge ($100 gross) and refundLine as refund (-$20).
    const partitioned = partitionExpensesBySide(
      {
        date: "2026-01-15",
        sourceCurrency: null,
        sourceStatedTotalMinor: null,
        statedTotalMinor: 10_000n,
        fxStatus: null,
        fxRate: null,
        fxRateDate: null,
      },
      "USD",
      [
        {
          id: itemLine.id,
          sourceCurrency: null,
          sourceCostMinor: null,
          costMinor: 10_000n,
          lineKind: "principal",
          lineBasis: "item_line",
          economicRole: "vendor",
          date: "2026-01-15",
          bookingTransactionKind: null,
          productId: null,
          canRetireLump: false,
        },
        {
          id: refundLine.id,
          sourceCurrency: null,
          sourceCostMinor: null,
          costMinor: -2_000n,
          lineKind: "other_adjustment",
          lineBasis: "item_line",
          economicRole: "vendor",
          date: "2026-02-28",
          bookingTransactionKind: "refund",
          productId: null,
          canRetireLump: false,
        },
      ],
      [
        {
          amountMinor: 10_000n,
          transactionStatus: "posted",
          transactionKind: "purchase",
        },
        {
          amountMinor: -2_000n,
          transactionStatus: "posted",
          transactionKind: "refund",
        },
      ],
    );
    expect(partitioned.charge.map((line) => line.id)).toEqual([itemLine.id]);
    expect(partitioned.refund.map((line) => line.id)).toEqual([refundLine.id]);

    const aggResult = await getDb(ctx.db).execute<{
      vendorGrossTotal: number;
      vendorTotal: number;
      vendorRefundCount: number;
    }>(vendorExpenseAggregate((id) => sql`${id} = ${order.id}`));
    expect(aggResult.rows[0]).toMatchObject({
      vendorGrossTotal: 100,
      vendorTotal: 80,
      vendorRefundCount: 1,
    });
  });

  it("matches vendorExpenseAggregate SQL and Calendar even when a refund-booked other_adjustment shares the purchase date", async () => {
    const account = await createRepoIdentity(ctx, "financialAccount", {
      name: "Synthetic Gift Card",
      identity: { kind: "stored_value" },
    });
    const vendor = await insert(ctx.db, "vendor", {
      name: "Synthetic Maple Store",
    });

    const order = await insert(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-02-10",
      statedTotal: 10_000n,
    });
    const refundTx = await insert(ctx.db, "financialTransaction", {
      accountId: account.entityId,
      amount: -2_500n,
      kind: "refund",
      status: "posted",
      transactionDate: "2026-02-18",
      postedDate: "2026-02-19",
      merchant: "Synthetic Maple Store",
    });
    await insertPurchaseEventRows(ctx.db, "FinancialTransactionAllocation", {
      transactionId: refundTx.id,
      purchaseId: order.id,
      amountMinor: -2_500n,
    });
    const itemLine = await insert(ctx.db, "expense", {
      purchaseId: order.id,
      date: "2026-02-10",
      name: "Synthetic lamp",
      cost: 10_000n,
      costType: "materials",
      lineKind: "principal",
      economicRole: "vendor",
      lineBasis: "item_line",
      trade: "other",
    });
    const sameDayRefundLine = await insert(ctx.db, "expense", {
      purchaseId: order.id,
      date: "2026-02-10",
      name: "Synthetic adjustment refund",
      cost: -2_500n,
      costType: "materials",
      lineKind: "other_adjustment",
      economicRole: "vendor",
      lineBasis: "item_line",
      trade: "other",
      bookingTransactionCode: refundTx.shortcode,
    });

    const events = await loadPurchaseSpending(ctx.db, {
      startDate: "2026-02-01",
      endDateExclusive: "2026-03-01",
    });
    expect(
      events.map((event) => ({
        occurrence: event.occurrence,
        date: event.date,
        amount: event.amount,
        ledgerAmount: event.ledgerAmount,
        lines: event.lines.map(({ line }) => line.id),
      })),
    ).toEqual([
      {
        occurrence: "original",
        date: "2026-02-10",
        amount: 100,
        ledgerAmount: 100,
        lines: [itemLine.shortcode],
      },
      {
        occurrence: "refund",
        date: "2026-02-18",
        amount: -25,
        ledgerAmount: -25,
        lines: [sameDayRefundLine.shortcode],
      },
    ]);

    const aggResult = await getDb(ctx.db).execute<{
      vendorGrossTotal: number;
      vendorTotal: number;
      vendorRefundCount: number;
    }>(vendorExpenseAggregate((id) => sql`${id} = ${order.id}`));
    expect(aggResult.rows[0]).toMatchObject({
      vendorGrossTotal: 100,
      vendorTotal: 75,
      vendorRefundCount: 1,
    });
  });

  it("proves real fx-snap loader parity with Calendar and vendorExpenseAggregate for paired negative adjustment and later source-claim refunds", async () => {
    const account = await createRepoIdentity(ctx, "financialAccount", {
      name: "Synthetic Euro Card",
      identity: { kind: "credit_card", network: "visa" },
    });
    const vendor = await insert(ctx.db, "vendor", {
      name: "Synthetic Alpine Atelier",
    });

    // Case A: Foreign EUR Purchase with an exact refund-paired negative
    // `adjustment` allocation (`bookingTransactionCode` = `adjTx.shortcode`,
    // `kind = "adjustment"`, NOT `"refund"`). The real `fx-snap.ts` DB loader
    // MUST load `bookingTransactionCode` + allocation `transactionCode` so
    // `snapForeignPurchasesFxInTransaction` keeps the EUR item priced at the
    // full $110 posted charge and leaves the paired -$22 adjustment on the
    // refund side, matching Calendar and `vendorExpenseAggregate` SQL.
    const order = await insert(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-03-01",
      sourceCurrency: "EUR",
      sourceStatedTotalMinor: 10_000,
    });
    const charge = await insert(ctx.db, "financialTransaction", {
      accountId: account.entityId,
      amount: 11_000n,
      kind: "purchase",
      status: "posted",
      transactionDate: "2026-03-01",
      postedDate: "2026-03-02",
      merchant: "Synthetic Alpine Atelier",
    });
    const pairedAdjustment = await insert(ctx.db, "financialTransaction", {
      accountId: account.entityId,
      amount: -2_200n,
      kind: "adjustment",
      status: "posted",
      transactionDate: "2026-03-10",
      postedDate: "2026-03-11",
      merchant: "Synthetic Alpine Atelier",
    });
    await insertPurchaseEventRows(ctx.db, "FinancialTransactionAllocation", {
      transactionId: charge.id,
      purchaseId: order.id,
      amountMinor: 11_000n,
    });
    await insertPurchaseEventRows(ctx.db, "FinancialTransactionAllocation", {
      transactionId: pairedAdjustment.id,
      purchaseId: order.id,
      amountMinor: -2_200n,
    });

    const itemLine = await insert(ctx.db, "expense", {
      purchaseId: order.id,
      date: "2026-03-01",
      name: "Synthetic alpine sweater",
      cost: null,
      sourceCurrency: "EUR",
      sourceCostMinor: 10_000,
      costType: "materials",
      lineKind: "principal",
      economicRole: "vendor",
      lineBasis: "item_line",
      trade: "other",
    });
    const pairedAdjLine = await insert(ctx.db, "expense", {
      purchaseId: order.id,
      date: "2026-03-01",
      name: "Synthetic adjustment credit",
      cost: -2_200n,
      sourceCurrency: "EUR",
      sourceCostMinor: -2_000,
      costType: "materials",
      lineKind: "other_adjustment",
      economicRole: "vendor",
      lineBasis: "item_line",
      trade: "other",
      bookingTransactionCode: pairedAdjustment.shortcode,
    });

    // The Sunday purchase reads Friday's reference to validate the posted charge.
    await getDb(ctx.db).insert(exchangeRate).values({
      rateDate: "2026-02-27",
      baseCurrency: "EUR",
      quoteCurrency: "USD",
      rate: 1.08,
      source: "synthetic-ecb",
    });
    expect(await snapForeignPurchasesFxInTransaction(ctx.db, [order.id])).toBe(
      1,
    );
    const [snappedOrder] = await getDb(ctx.db)
      .select({
        fxStatus: purchase.fxStatus,
        fxRate: purchase.fxRate,
        statedTotalMinor: purchase.statedTotal,
      })
      .from(purchase)
      .where(eq(purchase.id, order.id));
    expect(snappedOrder).toEqual({
      fxStatus: "settled",
      fxRate: 1.1,
      statedTotalMinor: 11_000n,
    });

    const snappedLines = await getDb(ctx.db)
      .select({ id: expense.id, cost: expense.cost })
      .from(expense)
      .where(eq(expense.purchaseId, order.id));
    const costById = new Map(snappedLines.map((row) => [row.id, row.cost]));
    // Item keeps the full $110.00 charge (not distorted by -$20 EUR credit);
    // paired adjustment keeps -$22.00 on the refund side.
    expect(costById.get(itemLine.id)).toBe(11_000n);
    expect(costById.get(pairedAdjLine.id)).toBe(-2_200n);

    // Calendar and SQL `vendorExpenseAggregate` agree on the same rows!
    const calEvents = await loadPurchaseSpending(ctx.db, {
      startDate: "2026-03-01",
      endDateExclusive: "2026-04-01",
    });
    expect(
      calEvents.map((event) => ({
        occurrence: event.occurrence,
        ledgerAmount: event.ledgerAmount,
        lines: event.lines.map(({ line }) => line.id),
      })),
    ).toEqual([
      {
        occurrence: "original",
        ledgerAmount: 110,
        lines: [itemLine.shortcode],
      },
      {
        occurrence: "refund",
        ledgerAmount: -22,
        lines: [pairedAdjLine.shortcode],
      },
    ]);

    const aggA = await getDb(ctx.db).execute<{
      vendorGrossTotal: number;
      vendorTotal: number;
      vendorRefundCount: number;
    }>(vendorExpenseAggregate((id) => sql`${id} = ${order.id}`));
    expect(aggA.rows[0]).toMatchObject({
      vendorGrossTotal: 110,
      vendorTotal: 88,
      vendorRefundCount: 1,
    });

    // Case B: Unbooked negative line sharing purchase.date with a later
    // `LedgerSourceClaim` `occurredOn` date (no refund allocation yet, no
    // statedTotal): Calendar (`expense-side.ts`) and SQL `vendorExpenseAggregate`
    // both classify it as refund-side.
    const claimOrder = await insert(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-04-01",
      statedTotal: null,
    });
    const claimItem = await insert(ctx.db, "expense", {
      purchaseId: claimOrder.id,
      date: "2026-04-01",
      name: "Synthetic boots",
      cost: 9_000n,
      costType: "materials",
      lineKind: "principal",
      economicRole: "vendor",
      lineBasis: "item_line",
      trade: "other",
    });
    const claimedReturn = await insert(ctx.db, "expense", {
      purchaseId: claimOrder.id,
      date: "2026-04-01",
      name: "Synthetic partial credit",
      cost: -1_500n,
      costType: "materials",
      lineKind: "other_adjustment",
      economicRole: "vendor",
      lineBasis: "item_line",
      trade: "other",
    });
    await getDb(ctx.db)
      .insert(externalSource)
      .values({
        slug: "synthetic-claim-source",
        label: "Synthetic claim source",
      })
      .onConflictDoNothing();
    await getDb(ctx.db)
      .insert(ledgerSourceClaim)
      .values({
        expenseId: claimedReturn.id,
        source: "synthetic-claim-source",
        sourceKey: "synthetic-claim-return-1",
        sourceKeyVersion: 1,
        normalizedEvidence: {
          amount: -15,
          occurredOn: "2026-04-12",
          description: "Synthetic return email",
          context: null,
          disambiguator: null,
        },
        targetAmountMinor: -1_500n,
        reconciliationDecision: "amounts_match",
      });

    const claimCalEvents = await loadPurchaseSpending(ctx.db, {
      startDate: "2026-04-01",
      endDateExclusive: "2026-05-01",
    });
    expect(
      claimCalEvents.map((event) => ({
        occurrence: event.occurrence,
        date: event.date,
        ledgerAmount: event.ledgerAmount,
        lines: event.lines.map(({ line }) => line.id),
      })),
    ).toEqual([
      {
        occurrence: "original",
        date: "2026-04-01",
        ledgerAmount: 90,
        lines: [claimItem.shortcode],
      },
      {
        occurrence: "refund",
        date: "2026-04-12",
        ledgerAmount: -15,
        lines: [claimedReturn.shortcode],
      },
    ]);

    const aggB = await getDb(ctx.db).execute<{
      vendorGrossTotal: number;
      vendorTotal: number;
      vendorRefundCount: number;
    }>(vendorExpenseAggregate((id) => sql`${id} = ${claimOrder.id}`));
    expect(aggB.rows[0]).toMatchObject({
      vendorGrossTotal: 90,
      vendorTotal: 75,
      vendorRefundCount: 1,
    });
  });

  it("links a -$20 refund transaction via previewFinancialBooking and bookFinancialTransaction against a later-claimed -$20 adjustment without duplicating Expenses", async () => {
    const account = await createRepoIdentity(ctx, "financialAccount", {
      name: "Synthetic Booking Card",
      identity: { kind: "credit_card", network: "visa" },
    });
    const vendor = await insert(ctx.db, "vendor", {
      name: "Synthetic Summit Supply",
    });

    const order = await insert(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-01-15",
      statedTotal: 10_000n,
    });
    const charge = await insert(ctx.db, "financialTransaction", {
      accountId: account.entityId,
      amount: 10_000n,
      kind: "purchase",
      status: "posted",
      transactionDate: "2026-01-15",
      postedDate: "2026-01-16",
      merchant: "Synthetic Summit Supply",
    });
    await insertPurchaseEventRows(ctx.db, "FinancialTransactionAllocation", {
      transactionId: charge.id,
      purchaseId: order.id,
      amountMinor: 10_000n,
    });

    const itemLine = await insert(ctx.db, "expense", {
      purchaseId: order.id,
      date: "2026-01-15",
      name: "Synthetic parka",
      cost: 10_000n,
      costType: "materials",
      lineKind: "principal",
      economicRole: "vendor",
      lineBasis: "item_line",
      trade: "other",
    });
    const claimedAdjustment = await insert(ctx.db, "expense", {
      purchaseId: order.id,
      date: "2026-01-15",
      name: "Synthetic claimed adjustment",
      cost: -2_000n,
      costType: "materials",
      lineKind: "other_adjustment",
      economicRole: "vendor",
      lineBasis: "item_line",
      trade: "other",
    });
    await getDb(ctx.db)
      .insert(externalSource)
      .values({
        slug: "synthetic-booking-claim",
        label: "Synthetic booking claim",
      })
      .onConflictDoNothing();
    await getDb(ctx.db)
      .insert(ledgerSourceClaim)
      .values({
        expenseId: claimedAdjustment.id,
        source: "synthetic-booking-claim",
        sourceKey: "synthetic-booking-claim-1",
        sourceKeyVersion: 1,
        normalizedEvidence: {
          amount: -20,
          occurredOn: "2026-02-10",
          description: "Synthetic return notice",
          context: null,
          disambiguator: null,
        },
        targetAmountMinor: -2_000n,
        reconciliationDecision: "amounts_match",
      });

    const refundTx = await insert(ctx.db, "financialTransaction", {
      accountId: account.entityId,
      amount: -2_000n,
      kind: "refund",
      status: "posted",
      transactionDate: "2026-02-11",
      postedDate: "2026-02-12",
      merchant: "Synthetic Summit Supply",
    });

    const bookingInput = financialBookingInput.parse({
      transactionId: refundTx.shortcode,
      purchaseId: order.shortcode,
      economicRole: "vendor",
      costType: "materials",
      trade: "other",
    });

    const preview = await previewFinancialBooking(ctx.db, bookingInput);
    expect(preview).toMatchObject({
      action: "link_existing",
      existingBookedAmount: -20,
      remainingBookedAmount: -20,
    });

    const booked = await bookFinancialTransaction(
      ctx.db,
      bookingInput,
      ctx.actor,
    );
    expect(booked).toMatchObject({
      purchaseId: order.shortcode,
      expenseId: null,
    });

    // Zero duplicate Expense rows created: only the original $100 item and
    // the existing -$20 claimed adjustment remain.
    const liveExpenses = await getDb(ctx.db)
      .select({ id: expense.id, cost: expense.cost })
      .from(expense)
      .where(and(eq(expense.purchaseId, order.id), isNull(expense.deletedAt)));
    expect(liveExpenses).toHaveLength(2);
    expect(liveExpenses).toEqual(
      expect.arrayContaining([
        { id: itemLine.id, cost: 10_000n },
        { id: claimedAdjustment.id, cost: -2_000n },
      ]),
    );
  });

  it("refuses grouped duplicate reconciliation for a Jan $100 order with a Feb -$20 principal instead of matching an $80 bank lump", async () => {
    const account = await createRepoIdentity(ctx, "financialAccount", {
      name: "Synthetic Grouped Card",
      identity: { kind: "credit_card", network: "visa" },
    });
    const vendor = await insert(ctx.db, "vendor", {
      name: "Synthetic Ridge Goods",
    });

    const order = await insert(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-01-15",
      orderId: "SYN-JAN-FEB-1",
      statedTotal: 10_000n,
    });
    const itemLine = await insert(ctx.db, "expense", {
      purchaseId: order.id,
      date: "2026-01-15",
      name: "Synthetic jacket",
      cost: 10_000n,
      costType: "materials",
      lineKind: "principal",
      economicRole: "vendor",
      lineBasis: "item_line",
      trade: "other",
    });
    const febReturnLine = await insert(ctx.db, "expense", {
      purchaseId: order.id,
      date: "2026-02-10",
      name: "Synthetic return credit",
      cost: -2_000n,
      costType: "materials",
      lineKind: "principal",
      economicRole: "vendor",
      lineBasis: "item_line",
      trade: "other",
    });

    // A competing $80 bank lump on Jan 16 must NOT match the Jan $100 order as
    // an $80 net grouped duplicate when the -$20 line is a Feb refund.
    const lump = await insert(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-01-16",
      statedTotal: 8_000n,
    });
    const lumpTx = await insert(ctx.db, "financialTransaction", {
      accountId: account.entityId,
      amount: 8_000n,
      kind: "purchase",
      status: "posted",
      transactionDate: "2026-01-16",
      postedDate: "2026-01-17",
      merchant: "Synthetic Ridge Goods",
    });
    await insertPurchaseEventRows(ctx.db, "FinancialTransactionAllocation", {
      transactionId: lumpTx.id,
      purchaseId: lump.id,
      amountMinor: 8_000n,
    });
    await insert(ctx.db, "expense", {
      purchaseId: lump.id,
      date: "2026-01-16",
      name: "Synthetic Ridge Goods",
      cost: 8_000n,
      costType: "materials",
      lineKind: "principal",
      economicRole: "vendor",
      lineBasis: "allocation",
      trade: "other",
      bookingTransactionCode: lumpTx.shortcode,
    });

    const groups = await findUnsettledOrdersWithBankDuplicatesDetailed(ctx.db, {
      orderPurchaseId: order.id,
    });
    expect(groups).toEqual([]);

    // Calendar retains $100 gross on Jan 15 and -$20 refund on Feb 10.
    const calEvents = await loadPurchaseSpending(ctx.db, {
      startDate: "2026-01-01",
      endDateExclusive: "2026-03-01",
    });
    const orderEvents = calEvents.filter(
      (event) => event.purchase.id === order.shortcode,
    );
    expect(
      orderEvents.map((event) => ({
        occurrence: event.occurrence,
        date: event.date,
        ledgerAmount: event.ledgerAmount,
        lines: event.lines.map(({ line }) => line.id),
      })),
    ).toEqual([
      {
        occurrence: "original",
        date: "2026-01-15",
        ledgerAmount: 100,
        lines: [itemLine.shortcode],
      },
      {
        occurrence: "refund",
        date: "2026-02-10",
        ledgerAmount: -20,
        lines: [febReturnLine.shortcode],
      },
    ]);
  });
});
