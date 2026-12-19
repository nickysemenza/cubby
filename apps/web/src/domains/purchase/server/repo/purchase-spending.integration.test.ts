import { eq, sql } from "drizzle-orm";
import { createRepoIdentity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { expenseMonthlySummary } from "~/domains/expense/server/repo/analytics";
import { vendorExpenseAggregate } from "~/domains/financial-transaction/server/repo/financial-reconciliation";
import { insertPurchaseEventRows } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { partitionExpensesBySide } from "~/domains/fx/server/policy/fx-snap-policy";
import { getDb } from "~/server/db/helpers/core";
import { financialTransaction } from "~/server/db/schema";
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
});
