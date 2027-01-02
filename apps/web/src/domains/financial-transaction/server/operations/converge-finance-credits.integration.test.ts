import { parseEntityId } from "@cubby/schemas/identifiers";
import { and, eq, isNull, lt } from "drizzle-orm";
import { createRepoIdentity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import * as financeDuplicateConvergence from "~/domains/financial-transaction/server/repo/finance-duplicate-convergence";
import { insertPurchaseEventRows } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import * as splitOrderPaymentsModule from "~/domains/financial-transaction/server/repo/split-order-payments";
import * as financialBooking from "~/domains/purchase-money/server/repo/financial-booking";
import { getDb } from "~/server/db/helpers/core";
import * as moneyLock from "~/server/db/money-lock";
import { expense, financialTransactionAllocation } from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";
import {
  insertManyWithShortcode,
  insertWithShortcode as insert,
} from "~/server/generic/shortcode/repo/shortcode-utils";

import {
  convergeP2pReimbursementsPage,
  convergeRefundsPage,
  convergeTargetedFinance,
} from "./converge-finance-duplicates";

describe("finance credit convergence", () => {
  const ctx = withTestDb();

  it.each([
    { kind: "refund", converge: convergeRefundsPage },
    { kind: "income", converge: convergeP2pReimbursementsPage },
  ] as const)(
    "pages same-day $kind credits past refused bookings",
    async ({ kind, converge }) => {
      const purchaseDate = "2026-10-01";
      const creditDate = "2026-10-05";
      const merchant = "Synthetic lodge";
      const account = await createRepoIdentity(ctx, "financialAccount", {
        name: "Synthetic wallet",
        identity: { kind: kind === "income" ? "stored_value" : "cash" },
      });
      const vendor = await insert(ctx.db, "vendor", { name: merchant });
      const order = await insert(ctx.db, "purchase", {
        vendorId: vendor.id,
        date: purchaseDate,
      });
      // Leave enough paid capacity for every matching refund on the page.
      const charge = await insert(ctx.db, "financialTransaction", {
        accountId: account.entityId,
        amount: 10000n,
        kind: "purchase",
        status: "posted",
        postedDate: purchaseDate,
        merchant,
      });
      await insertPurchaseEventRows(ctx.db, "FinancialTransactionAllocation", {
        transactionId: charge.id,
        purchaseId: order.id,
        amountMinor: 10000n,
      });
      await insert(ctx.db, "expense", {
        purchaseId: order.id,
        date: purchaseDate,
        name: merchant,
        cost: 10000n,
        costType: "services",
        lineKind: "principal",
        economicRole: "vendor",
        lineBasis: "allocation",
        trade: "other",
        bookingTransactionCode: charge.shortcode,
      });

      // Fixed UUID order puts every matching credit beyond the first 200 rows.
      const credits = await insertManyWithShortcode(
        ctx.db,
        "financialTransaction",
        Array.from({ length: 210 }, (_, index) => ({
          id: parseEntityId(
            "financialTransaction",
            `7bcc2ec5-0db6-4049-b462-${index.toString(16).padStart(12, "0")}`,
          ),
          accountId: account.entityId,
          amount: -500n,
          kind,
          status: "posted" as const,
          postedDate: creditDate,
          merchant: index < 200 ? null : merchant,
          notes: index < 200 ? null : "Robin Example — Synthetic lodge",
        })),
      );
      const refused = credits.slice(200, 209).map((row) => row.shortcode);
      const valid = credits[209]!;
      const book = financialBooking.bookFinancialTransaction;
      const spy = vi
        .spyOn(financialBooking, "bookFinancialTransaction")
        .mockImplementation(async (db, input, actor) => {
          if (refused.some((code) => code === input.transactionId)) {
            throw createAppError(
              "CONSTRAINT_VIOLATION",
              "Synthetic booking refusal",
            );
          }
          return book(db, input, actor);
        });
      const attempted = () =>
        spy.mock.calls.map(([, input]) => input.transactionId);

      try {
        const first = await converge(ctx.db);
        expect(first).toEqual({
          booked: 0,
          skipped: 0,
          remaining: 0,
          next: `${creditDate}:${credits[199]!.id}`,
        });
        expect(attempted()).toEqual([]);

        const second = await converge(ctx.db, { after: first.next });
        expect(second).toEqual({
          booked: 0,
          skipped: 8,
          remaining: 2,
          next: `${creditDate}:${credits[207]!.id}`,
        });
        expect(attempted()).toEqual(refused.slice(0, 8));

        expect(await converge(ctx.db, { after: second.next })).toEqual({
          booked: 1,
          skipped: 1,
          remaining: 0,
          next: null,
        });
        expect(attempted()).toEqual([...refused, valid.shortcode]);

        spy.mockClear();
        // Replaying the same cursor can retry the refusal, but must skip the
        // already booked credit.
        expect(await converge(ctx.db, { after: second.next })).toEqual({
          booked: 0,
          skipped: 1,
          remaining: 0,
          next: null,
        });
        expect(attempted()).toEqual(refused.slice(8));
      } finally {
        spy.mockRestore();
      }

      const allocation = financialTransactionAllocation;
      expect(
        await getDb(ctx.db)
          .select({
            transactionId: allocation.transactionId,
            amountMinor: allocation.amountMinor,
          })
          .from(allocation)
          .where(
            and(
              eq(allocation.purchaseId, order.id),
              lt(allocation.amountMinor, 0n),
              isNull(allocation.deletedAt),
            ),
          ),
      ).toEqual([{ transactionId: valid.id, amountMinor: -500n }]);
    },
  );

  it.each([
    {
      label: "single $100 charge on one account",
      legs: [{ account: "cardA" as const, amountMinor: 10_000n }],
      refundAccount: "cardA" as const,
    },
    {
      label: "two $50 charges on the same account",
      legs: [
        { account: "cardA" as const, amountMinor: 5_000n },
        { account: "cardA" as const, amountMinor: 5_000n },
      ],
      refundAccount: "cardA" as const,
    },
    {
      label: "two $50 charges across two accounts with cross-account refund",
      legs: [
        { account: "cardA" as const, amountMinor: 5_000n },
        { account: "cardB" as const, amountMinor: 5_000n },
      ],
      refundAccount: "cardC" as const,
    },
  ])(
    "matches a 60-dollar refund identically across Purchase-level capacity ($label)",
    async ({ legs, refundAccount }) => {
      const merchant = "Synthetic Harbor Goods";
      const cardA = await createRepoIdentity(ctx, "financialAccount", {
        name: "Synthetic Card A",
        identity: { kind: "credit_card", network: "visa" },
      });
      const cardB = await createRepoIdentity(ctx, "financialAccount", {
        name: "Synthetic Card B",
        identity: { kind: "stored_value" },
      });
      const cardC = await createRepoIdentity(ctx, "financialAccount", {
        name: "Synthetic Card C",
        identity: { kind: "credit_card", network: "mastercard" },
      });
      const accounts = {
        cardA: cardA.entityId,
        cardB: cardB.entityId,
        cardC: cardC.entityId,
      };
      const vendor = await insert(ctx.db, "vendor", { name: merchant });
      const order = await insert(ctx.db, "purchase", {
        vendorId: vendor.id,
        date: "2026-03-01",
        statedTotal: 10_000n,
      });
      await insert(ctx.db, "expense", {
        purchaseId: order.id,
        date: "2026-03-01",
        name: "Synthetic parka",
        cost: 10_000n,
        costType: "materials",
        lineKind: "principal",
        economicRole: "vendor",
        lineBasis: "item_line",
        trade: "other",
      });

      for (const leg of legs) {
        const charge = await insert(ctx.db, "financialTransaction", {
          accountId: accounts[leg.account],
          amount: leg.amountMinor,
          kind: "purchase",
          status: "posted",
          postedDate: "2026-03-01",
          merchant,
        });
        await insertPurchaseEventRows(
          ctx.db,
          "FinancialTransactionAllocation",
          {
            transactionId: charge.id,
            purchaseId: order.id,
            amountMinor: leg.amountMinor,
          },
        );
      }

      const refund = await insert(ctx.db, "financialTransaction", {
        accountId: accounts[refundAccount],
        amount: -6_000n,
        kind: "refund",
        status: "posted",
        postedDate: "2026-03-10",
        merchant,
      });

      const result = await convergeRefundsPage(ctx.db);
      expect(result).toEqual({
        booked: 1,
        skipped: 0,
        remaining: 0,
        next: null,
      });

      const refundAllocations = await getDb(ctx.db)
        .select({
          transactionId: financialTransactionAllocation.transactionId,
          purchaseId: financialTransactionAllocation.purchaseId,
          amountMinor: financialTransactionAllocation.amountMinor,
        })
        .from(financialTransactionAllocation)
        .where(
          and(
            eq(financialTransactionAllocation.transactionId, refund.id),
            isNull(financialTransactionAllocation.deletedAt),
          ),
        );
      expect(refundAllocations).toEqual([
        {
          transactionId: refund.id,
          purchaseId: order.id,
          amountMinor: -6_000n,
        },
      ]);
    },
  );

  it("excludes void, unposted, and transfer charge legs from capacity and restores capacity when a refund is voided", async () => {
    const merchant = "Synthetic Ridge Outfitters";
    const card = await createRepoIdentity(ctx, "financialAccount", {
      name: "Synthetic Ridge Card",
      identity: { kind: "credit_card", network: "visa" },
    });
    const vendor = await insert(ctx.db, "vendor", { name: merchant });
    const order = await insert(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-04-01",
      statedTotal: 10_000n,
    });
    await insert(ctx.db, "expense", {
      purchaseId: order.id,
      date: "2026-04-01",
      name: "Synthetic jacket",
      cost: 10_000n,
      costType: "materials",
      lineKind: "principal",
      economicRole: "vendor",
      lineBasis: "item_line",
      trade: "other",
    });

    // Only $50 is a live posted non-transfer charge; $50 pending, $50 void, and
    // $50 transfer-linked charges must NOT add refundable capacity.
    const postedCharge = await insert(ctx.db, "financialTransaction", {
      accountId: card.entityId,
      amount: 5_000n,
      kind: "purchase",
      status: "posted",
      postedDate: "2026-04-01",
      merchant,
    });
    const pendingCharge = await insert(ctx.db, "financialTransaction", {
      accountId: card.entityId,
      amount: 5_000n,
      kind: "purchase",
      status: "pending",
      transactionDate: "2026-04-01",
      merchant,
    });
    const voidCharge = await insert(ctx.db, "financialTransaction", {
      accountId: card.entityId,
      amount: 5_000n,
      kind: "purchase",
      status: "void",
      postedDate: "2026-04-01",
      merchant,
    });
    const memberA = await insert(ctx.db, "ledgerParty", {
      name: "Synthetic Member A",
      kind: "member",
    });
    const memberB = await insert(ctx.db, "ledgerParty", {
      name: "Synthetic Member B",
      kind: "member",
    });
    const transfer = await insert(ctx.db, "ledgerTransfer", {
      fromPartyId: memberA.id,
      toPartyId: memberB.id,
      amount: 5_000n,
      date: "2026-04-01",
    });
    const transferCharge = await insert(ctx.db, "financialTransaction", {
      accountId: card.entityId,
      amount: 5_000n,
      kind: "purchase",
      status: "posted",
      postedDate: "2026-04-01",
      merchant,
      ledgerTransferId: transfer.id,
    });
    for (const tx of [
      postedCharge,
      pendingCharge,
      voidCharge,
      transferCharge,
    ]) {
      await insertPurchaseEventRows(ctx.db, "FinancialTransactionAllocation", {
        transactionId: tx.id,
        purchaseId: order.id,
        amountMinor: 5_000n,
      });
    }

    // A $60 refund exceeds the $50 posted non-transfer capacity, so it stays unallocated.
    const overCapacityRefund = await insert(ctx.db, "financialTransaction", {
      accountId: card.entityId,
      amount: -6_000n,
      kind: "refund",
      status: "posted",
      postedDate: "2026-04-08",
      merchant,
    });
    expect(await convergeRefundsPage(ctx.db)).toEqual({
      booked: 0,
      skipped: 0,
      remaining: 0,
      next: null,
    });

    // Now add a second $50 posted charge (bringing capacity to $100) AND a
    // voided -$60 refund allocation (which must NOT reduce capacity).
    const secondPostedCharge = await insert(ctx.db, "financialTransaction", {
      accountId: card.entityId,
      amount: 5_000n,
      kind: "purchase",
      status: "posted",
      postedDate: "2026-04-02",
      merchant,
    });
    const voidedRefund = await insert(ctx.db, "financialTransaction", {
      accountId: card.entityId,
      amount: -6_000n,
      kind: "refund",
      status: "void",
      postedDate: "2026-04-05",
      merchant,
    });
    await insertPurchaseEventRows(ctx.db, "FinancialTransactionAllocation", {
      transactionId: secondPostedCharge.id,
      purchaseId: order.id,
      amountMinor: 5_000n,
    });
    await insertPurchaseEventRows(ctx.db, "FinancialTransactionAllocation", {
      transactionId: voidedRefund.id,
      purchaseId: order.id,
      amountMinor: -6_000n,
    });

    expect(await convergeRefundsPage(ctx.db)).toEqual({
      booked: 1,
      skipped: 0,
      remaining: 0,
      next: null,
    });

    const bookedAllocations = await getDb(ctx.db)
      .select({
        transactionId: financialTransactionAllocation.transactionId,
        purchaseId: financialTransactionAllocation.purchaseId,
        amountMinor: financialTransactionAllocation.amountMinor,
      })
      .from(financialTransactionAllocation)
      .where(
        and(
          eq(
            financialTransactionAllocation.transactionId,
            overCapacityRefund.id,
          ),
          isNull(financialTransactionAllocation.deletedAt),
        ),
      );
    expect(bookedAllocations).toEqual([
      {
        transactionId: overCapacityRefund.id,
        purchaseId: order.id,
        amountMinor: -6_000n,
      },
    ]);
  });

  it("holds ambiguous refunds when a $60 order and $80 order at the same merchant compete for a $60 refund (locked policy)", async () => {
    const merchant = "Synthetic Pine Supply";
    const card = await createRepoIdentity(ctx, "financialAccount", {
      name: "Synthetic Pine Card",
      identity: { kind: "credit_card", network: "visa" },
    });
    const vendor = await insert(ctx.db, "vendor", { name: merchant });

    for (const [date, total] of [
      ["2026-05-01", 6_000n],
      ["2026-05-03", 8_000n],
    ] as const) {
      const order = await insert(ctx.db, "purchase", {
        vendorId: vendor.id,
        date,
        statedTotal: total,
      });
      await insert(ctx.db, "expense", {
        purchaseId: order.id,
        date,
        name: `Synthetic item ${total}`,
        cost: total,
        costType: "materials",
        lineKind: "principal",
        economicRole: "vendor",
        lineBasis: "item_line",
        trade: "other",
      });
      const charge = await insert(ctx.db, "financialTransaction", {
        accountId: card.entityId,
        amount: total,
        kind: "purchase",
        status: "posted",
        postedDate: date,
        merchant,
      });
      await insertPurchaseEventRows(ctx.db, "FinancialTransactionAllocation", {
        transactionId: charge.id,
        purchaseId: order.id,
        amountMinor: total,
      });
    }

    const refund = await insert(ctx.db, "financialTransaction", {
      accountId: card.entityId,
      amount: -6_000n,
      kind: "refund",
      status: "posted",
      postedDate: "2026-05-10",
      merchant,
    });

    // Exact amount ($60) must NOT break the tie while the $80 order remains a
    // plausible partial-return candidate: hold both and leave the refund unallocated.
    expect(await convergeRefundsPage(ctx.db)).toEqual({
      booked: 0,
      skipped: 0,
      remaining: 0,
      next: null,
    });

    const refundAllocations = await getDb(ctx.db)
      .select({ id: financialTransactionAllocation.id })
      .from(financialTransactionAllocation)
      .where(
        and(
          eq(financialTransactionAllocation.transactionId, refund.id),
          isNull(financialTransactionAllocation.deletedAt),
        ),
      );
    expect(refundAllocations).toEqual([]);

    const refundExpenses = await getDb(ctx.db)
      .select({ id: expense.id })
      .from(expense)
      .where(
        and(
          eq(expense.bookingTransactionCode, refund.shortcode),
          isNull(expense.deletedAt),
        ),
      );
    expect(refundExpenses).toEqual([]);
  });

  it("enforces Purchase-level refund capacity under withMoneyLock so two $60 credits never over-allocate a $100 order and refused bookings do not consume capacity", async () => {
    const merchant = "Synthetic Birch Supply";
    const card = await createRepoIdentity(ctx, "financialAccount", {
      name: "Synthetic Birch Card",
      identity: { kind: "credit_card", network: "visa" },
    });
    const vendor = await insert(ctx.db, "vendor", { name: merchant });
    const order = await insert(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-06-01",
      statedTotal: 10_000n,
    });
    await insert(ctx.db, "expense", {
      purchaseId: order.id,
      date: "2026-06-01",
      name: "Synthetic tent",
      cost: 10_000n,
      costType: "materials",
      lineKind: "principal",
      economicRole: "vendor",
      lineBasis: "item_line",
      trade: "other",
    });
    const charge = await insert(ctx.db, "financialTransaction", {
      accountId: card.entityId,
      amount: 10_000n,
      kind: "purchase",
      status: "posted",
      postedDate: "2026-06-01",
      merchant,
    });
    await insertPurchaseEventRows(ctx.db, "FinancialTransactionAllocation", {
      transactionId: charge.id,
      purchaseId: order.id,
      amountMinor: 10_000n,
    });

    const refundA = await insert(ctx.db, "financialTransaction", {
      accountId: card.entityId,
      amount: -6_000n,
      kind: "refund",
      status: "posted",
      postedDate: "2026-06-10",
      merchant,
    });
    const refundB = await insert(ctx.db, "financialTransaction", {
      accountId: card.entityId,
      amount: -6_000n,
      kind: "refund",
      status: "posted",
      postedDate: "2026-06-09",
      merchant,
    });

    // Simulate refundA being refused on its booking attempt: because capacity is
    // never pre-decremented before commit, refundB still sees full $100
    // capacity under withMoneyLock and commits cleanly.
    const realBook = financialBooking.bookFinancialTransaction;
    const spy = vi
      .spyOn(financialBooking, "bookFinancialTransaction")
      .mockImplementation(async (db, input, actor) => {
        if (input.transactionId === refundA.shortcode) {
          throw createAppError(
            "CONSTRAINT_VIOLATION",
            "Synthetic refusal on refundA",
          );
        }
        return realBook(db, input, actor);
      });
    try {
      const firstPass = await convergeRefundsPage(ctx.db);
      expect(firstPass).toEqual({
        booked: 1,
        skipped: 1,
        remaining: 0,
        next: null,
      });
    } finally {
      spy.mockRestore();
    }

    // Now refundA is no longer refused, and a third $60 refundC arrives.
    // A later convergence pass sees $40 remaining and leaves both unallocated.
    await insert(ctx.db, "financialTransaction", {
      accountId: card.entityId,
      amount: -6_000n,
      kind: "refund",
      status: "posted",
      postedDate: "2026-06-11",
      merchant,
    });
    expect((await convergeRefundsPage(ctx.db)).booked).toBe(0);

    const committedRefunds = await getDb(ctx.db)
      .select({
        transactionId: financialTransactionAllocation.transactionId,
        amountMinor: financialTransactionAllocation.amountMinor,
      })
      .from(financialTransactionAllocation)
      .where(
        and(
          eq(financialTransactionAllocation.purchaseId, order.id),
          lt(financialTransactionAllocation.amountMinor, 0n),
          isNull(financialTransactionAllocation.deletedAt),
        ),
      );
    expect(committedRefunds).toEqual([
      { transactionId: refundB.id, amountMinor: -6_000n },
    ]);
  });

  it("refuses a May 1 refund against a Purchase with only Jan 1 and Jul 1 posted charge legs even when another refund widens the page date window", async () => {
    const merchant = "Synthetic Gap Outfitters";
    const card = await createRepoIdentity(ctx, "financialAccount", {
      name: "Synthetic Gap Card",
      identity: { kind: "credit_card", network: "visa" },
    });
    const vendor = await insert(ctx.db, "vendor", { name: merchant });
    const order = await insert(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-01-01",
      statedTotal: 10_000n,
    });
    await insert(ctx.db, "expense", {
      purchaseId: order.id,
      date: "2026-01-01",
      name: "Synthetic split item",
      cost: 10_000n,
      costType: "materials",
      lineKind: "principal",
      economicRole: "vendor",
      lineBasis: "item_line",
      trade: "other",
    });
    for (const postedDate of ["2026-01-01", "2026-07-01"] as const) {
      const leg = await insert(ctx.db, "financialTransaction", {
        accountId: card.entityId,
        amount: 5_000n,
        kind: "purchase",
        status: "posted",
        postedDate,
        merchant,
      });
      await insertPurchaseEventRows(ctx.db, "FinancialTransactionAllocation", {
        transactionId: leg.id,
        purchaseId: order.id,
        amountMinor: 5_000n,
      });
    }

    // An unrelated Feb 15 refund on the same page widens [chargeFrom, chargeTo]
    // to include 2026-01-01, forcing the gap Purchase into initialCandidates.
    await insert(ctx.db, "financialTransaction", {
      accountId: card.entityId,
      amount: -2_000n,
      kind: "refund",
      status: "posted",
      postedDate: "2026-02-15",
      merchant: "Unrelated Merchant",
    });
    const mayRefund = await insert(ctx.db, "financialTransaction", {
      accountId: card.entityId,
      amount: -6_000n,
      kind: "refund",
      status: "posted",
      postedDate: "2026-05-01",
      merchant,
    });

    expect(await convergeRefundsPage(ctx.db)).toEqual({
      booked: 0,
      skipped: 0,
      remaining: 0,
      next: null,
    });

    const allocated = await getDb(ctx.db)
      .select({ id: financialTransactionAllocation.id })
      .from(financialTransactionAllocation)
      .where(
        and(
          eq(financialTransactionAllocation.transactionId, mayRefund.id),
          isNull(financialTransactionAllocation.deletedAt),
        ),
      );
    expect(allocated).toEqual([]);
  });

  it("subtracts live negative adjustment allocations from Purchase refund capacity", async () => {
    const merchant = "Synthetic Willow Goods";
    const card = await createRepoIdentity(ctx, "financialAccount", {
      name: "Synthetic Willow Card",
      identity: { kind: "credit_card", network: "visa" },
    });
    const vendor = await insert(ctx.db, "vendor", { name: merchant });
    const order = await insert(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-07-01",
      statedTotal: 10_000n,
    });
    await insert(ctx.db, "expense", {
      purchaseId: order.id,
      date: "2026-07-01",
      name: "Synthetic backpack",
      cost: 10_000n,
      costType: "materials",
      lineKind: "principal",
      economicRole: "vendor",
      lineBasis: "item_line",
      trade: "other",
    });
    const charge = await insert(ctx.db, "financialTransaction", {
      accountId: card.entityId,
      amount: 10_000n,
      kind: "purchase",
      status: "posted",
      postedDate: "2026-07-01",
      merchant,
    });
    const negativeAdj = await insert(ctx.db, "financialTransaction", {
      accountId: card.entityId,
      amount: -6_000n,
      kind: "adjustment",
      status: "posted",
      postedDate: "2026-07-05",
      merchant,
    });
    await insertPurchaseEventRows(ctx.db, "FinancialTransactionAllocation", {
      transactionId: charge.id,
      purchaseId: order.id,
      amountMinor: 10_000n,
    });
    await insertPurchaseEventRows(ctx.db, "FinancialTransactionAllocation", {
      transactionId: negativeAdj.id,
      purchaseId: order.id,
      amountMinor: -6_000n,
    });
    await insert(ctx.db, "expense", {
      purchaseId: order.id,
      date: "2026-07-05",
      name: "Synthetic paired adjustment",
      cost: -6_000n,
      costType: "materials",
      lineKind: "other_adjustment",
      economicRole: "vendor",
      lineBasis: "item_line",
      trade: "other",
      bookingTransactionCode: negativeAdj.shortcode,
    });

    // Only $40 refund capacity remains after the -$60 paired adjustment, so
    // a -$60 refund must stay unallocated while a -$40 refund commits.
    const tooLargeRefund = await insert(ctx.db, "financialTransaction", {
      accountId: card.entityId,
      amount: -6_000n,
      kind: "refund",
      status: "posted",
      postedDate: "2026-07-10",
      merchant,
    });
    expect(await convergeRefundsPage(ctx.db)).toEqual({
      booked: 0,
      skipped: 0,
      remaining: 0,
      next: null,
    });

    const fittingRefund = await insert(ctx.db, "financialTransaction", {
      accountId: card.entityId,
      amount: -4_000n,
      kind: "refund",
      status: "posted",
      postedDate: "2026-07-11",
      merchant,
    });
    expect(await convergeRefundsPage(ctx.db)).toEqual({
      booked: 1,
      skipped: 0,
      remaining: 0,
      next: null,
    });

    const negativeAllocs = await getDb(ctx.db)
      .select({
        transactionId: financialTransactionAllocation.transactionId,
        amountMinor: financialTransactionAllocation.amountMinor,
      })
      .from(financialTransactionAllocation)
      .where(
        and(
          eq(financialTransactionAllocation.purchaseId, order.id),
          lt(financialTransactionAllocation.amountMinor, 0n),
          isNull(financialTransactionAllocation.deletedAt),
        ),
      );
    expect(negativeAllocs).toHaveLength(2);
    expect(negativeAllocs).toEqual(
      expect.arrayContaining([
        { transactionId: negativeAdj.id, amountMinor: -6_000n },
        { transactionId: fittingRefund.id, amountMinor: -4_000n },
      ]),
    );
    expect(negativeAllocs.map((row) => row.transactionId)).not.toContain(
      tooLargeRefund.id,
    );
  });

  it("serializes truly concurrent convergeRefundsPage runs racing into withMoneyLock against a fresh $100 order with two $60 refunds", async () => {
    const merchant = "Synthetic Cedar Outdoors";
    const card = await createRepoIdentity(ctx, "financialAccount", {
      name: "Synthetic Cedar Card",
      identity: { kind: "credit_card", network: "visa" },
    });
    const vendor = await insert(ctx.db, "vendor", { name: merchant });
    const order = await insert(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-08-01",
      statedTotal: 10_000n,
    });
    await insert(ctx.db, "expense", {
      purchaseId: order.id,
      date: "2026-08-01",
      name: "Synthetic sleeping bag",
      cost: 10_000n,
      costType: "materials",
      lineKind: "principal",
      economicRole: "vendor",
      lineBasis: "item_line",
      trade: "other",
    });
    const charge = await insert(ctx.db, "financialTransaction", {
      accountId: card.entityId,
      amount: 10_000n,
      kind: "purchase",
      status: "posted",
      postedDate: "2026-08-01",
      merchant,
    });
    await insertPurchaseEventRows(ctx.db, "FinancialTransactionAllocation", {
      transactionId: charge.id,
      purchaseId: order.id,
      amountMinor: 10_000n,
    });

    // Fresh $100 Purchase with TWO unallocated $60 refunds: BOTH pass the
    // unlocked prefilter ($100 >= $60) and race concurrently into withMoneyLock.
    const refund1 = await insert(ctx.db, "financialTransaction", {
      accountId: card.entityId,
      amount: -6_000n,
      kind: "refund",
      status: "posted",
      postedDate: "2026-08-09",
      merchant,
    });
    const refund2 = await insert(ctx.db, "financialTransaction", {
      accountId: card.entityId,
      amount: -6_000n,
      kind: "refund",
      status: "posted",
      postedDate: "2026-08-10",
      merchant,
    });

    const released = Promise.withResolvers<void>();
    const lock = moneyLock.withMoneyLock;
    let arrivals = 0;
    const enter = async (
      db: Parameters<typeof lock>[0],
      run: Parameters<typeof lock>[1],
    ) => {
      if (++arrivals === 2) released.resolve();
      await released.promise;
      return lock(db, run);
    };
    const barrier = vi
      .spyOn(moneyLock, "withMoneyLock")
      .mockImplementationOnce(enter)
      .mockImplementationOnce(enter);

    try {
      const [run1, run2] = await Promise.all([
        convergeRefundsPage(ctx.db),
        convergeRefundsPage(ctx.db),
      ]);
      expect(arrivals).toBe(2);
      expect(run1.booked + run2.booked).toBe(1);
    } finally {
      released.resolve();
      barrier.mockRestore();
    }

    const committedRefunds = await getDb(ctx.db)
      .select({
        transactionId: financialTransactionAllocation.transactionId,
        amountMinor: financialTransactionAllocation.amountMinor,
      })
      .from(financialTransactionAllocation)
      .where(
        and(
          eq(financialTransactionAllocation.purchaseId, order.id),
          lt(financialTransactionAllocation.amountMinor, 0n),
          isNull(financialTransactionAllocation.deletedAt),
        ),
      );
    expect(committedRefunds).toHaveLength(1);
    expect(committedRefunds[0]!.amountMinor).toBe(-6_000n);
    expect([refund1.id, refund2.id]).toContain(
      committedRefunds[0]!.transactionId,
    );
  });

  it("converges split-order payments from vendor-only hints and ignores soft-deleted purchase hints", async () => {
    const vendor = await insert(ctx.db, "vendor", {
      name: "Synthetic Targeted Airline",
    });
    const unpaidOrder = await insert(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-10-04",
      orderId: "SYN-SPLIT-VENDOR-1",
      statedTotal: 8_000n,
    });
    const deletedOrder = await insert(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-10-04",
      deletedAt: new Date(),
    });

    const spy = vi
      .spyOn(splitOrderPaymentsModule, "splitOrderPayments")
      .mockResolvedValue([]);
    try {
      // A soft-deleted Purchase hint must not widen the scan to same-vendor unpaid orders.
      await convergeTargetedFinance(ctx.db, {
        purchaseIds: [deletedOrder.id],
      });
      expect(spy).not.toHaveBeenCalled();

      // Vendor-only hints (empty purchaseIds/transactionIds) must still scan unpaid orders.
      await convergeTargetedFinance(ctx.db, {
        vendorIds: [vendor.id],
      });
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy).toHaveBeenCalledWith(ctx.db, unpaidOrder.id);

      // Even with > 100 unallocated Purchases at a single vendor, purchase +
      // vendor hints must invoke splitOrderPayments once per vendor and must
      // not mark the targeted pass incomplete.
      spy.mockClear();
      for (let i = 0; i < 102; i++) {
        await insert(ctx.db, "purchase", {
          vendorId: vendor.id,
          date: "2026-10-04",
          statedTotal: 1_000n,
        });
      }
      const wideResult = await convergeTargetedFinance(ctx.db, {
        purchaseIds: [unpaidOrder.id],
        vendorIds: [vendor.id],
      });
      expect(wideResult.incomplete).toBe(false);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy).toHaveBeenCalledWith(ctx.db, unpaidOrder.id);
    } finally {
      spy.mockRestore();
    }
  });

  it("ignores planned future expenses when computing fallback purchase totals in both targeted scope and candidate loader", async () => {
    const vendor = await insert(ctx.db, "vendor", {
      name: "Synthetic Future Fallback Vendor",
    });
    const account = await createRepoIdentity(ctx, "financialAccount", {
      name: "Synthetic Future Fallback Card",
      identity: { kind: "cash" },
    });

    const unpaidWithFuture = await insert(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-06-15",
      statedTotal: null,
    });
    await insert(ctx.db, "expense", {
      purchaseId: unpaidWithFuture.id,
      date: "2026-06-15",
      name: "Synthetic Future Fallback Vendor",
      cost: 10_000n,
      costType: "materials",
      lineKind: "principal",
      economicRole: "vendor",
      lineBasis: "allocation",
      trade: "other",
      future: false,
    });
    // Planned future installment on the unpaid purchase must not inflate total_minor.
    await insert(ctx.db, "expense", {
      purchaseId: unpaidWithFuture.id,
      date: "2026-07-15",
      name: "Planned future installment",
      cost: 5_000n,
      costType: "materials",
      lineKind: "principal",
      economicRole: "vendor",
      lineBasis: "item_line",
      trade: "other",
      future: true,
    });

    // Settled twin on the same day with 10,000 actual total must match the unpaid
    // purchase in loadDuplicatePurchaseCandidates.
    const settledTwin = await insert(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-06-15",
      statedTotal: 10_000n,
    });
    const tx = await insert(ctx.db, "financialTransaction", {
      accountId: account.entityId,
      postedDate: "2026-06-15",
      amount: 10_000n,
      kind: "purchase",
      status: "posted",
      merchant: "Synthetic Future Fallback Vendor",
    });
    await insertPurchaseEventRows(ctx.db, "FinancialTransactionAllocation", {
      transactionId: tx.id,
      purchaseId: settledTwin.id,
      amountMinor: 10_000n,
    });

    const loaded =
      await financeDuplicateConvergence.loadDuplicatePurchaseCandidates(
        ctx.db,
        {
          total: 10_000n,
          from: "2026-06-13",
          to: "2026-06-17",
        },
      );
    expect(loaded.map((c) => c.id).sort()).toEqual(
      [settledTwin.id, unpaidWithFuture.id].sort(),
    );
    const unpaidCandidate = loaded.find((c) => c.id === unpaidWithFuture.id);
    expect(unpaidCandidate?.statedTotalMinor).toBe(10_000n);
    expect(unpaidCandidate?.itemizedVendorSumMinor).toBe(10_000n);

    // Targeted convergence calls the real loader with the 10_000n scope and
    // finds both purchases.
    const spy = vi.spyOn(
      financeDuplicateConvergence,
      "loadDuplicatePurchaseCandidates",
    );
    try {
      await convergeTargetedFinance(ctx.db, {
        purchaseIds: [unpaidWithFuture.id],
      });
      expect(spy).toHaveBeenCalledWith(
        ctx.db,
        expect.objectContaining({ total: 10_000n }),
      );
    } finally {
      spy.mockRestore();
    }
  });
});
