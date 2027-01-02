import { moneyToMinor } from "@cubby/schemas/values/money";
import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { seedBankTransaction } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import { createPurchaseEventRecord } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { hasNoPaymentFound } from "~/lib/settlement-summary";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";

import { readNoPaymentFound } from "./no-payment-found";
import { loadPurchaseSettlements } from "./purchase";

describe("spending with no payment found", () => {
  const ctx = withTestDb();

  it("sums only the in-scope lines of orders without bank evidence", async () => {
    const parent = await insertFieldsFixture(ctx.db, "spendingCategory", {
      name: "Synthetic parent",
    });
    const category = await insertFieldsFixture(ctx.db, "spendingCategory", {
      name: "Synthetic child",
      parentId: parent.id,
    });
    const otherCategory = await insertFieldsFixture(
      ctx.db,
      "spendingCategory",
      { name: "Synthetic other" },
    );
    const vendor = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic merchant",
    });
    const account = await insertFieldsFixture(ctx.db, "financialAccount", {
      name: "Synthetic card",
      identity: { kind: "credit_card", network: "visa" },
    });
    const date = "2031-06-12";
    const makeOrder = async (name: string, orderDate = date) =>
      createRepoEntity(ctx, "purchase", {
        vendorId: vendor.output.id,
        date: orderDate,
        displayLabel: name,
      });
    const open = await makeOrder("Synthetic unmatched");
    const forecast = await makeOrder("Synthetic forecast");
    const pending = await makeOrder("Synthetic pending");
    const posted = await makeOrder("Synthetic partial match");
    const expected = await makeOrder("Synthetic expected");
    const later = await makeOrder("Synthetic later", "2031-07-03");

    for (const [order, cost, future, spendingCategoryId, day] of [
      [open, 12.34, false, category.shortcode, date],
      [open, -2, false, category.shortcode, date],
      [open, 90, true, category.shortcode, date],
      [open, 10, false, otherCategory.shortcode, date],
      [forecast, 65, true, category.shortcode, date],
      [pending, 15, false, category.shortcode, date],
      [posted, 20, false, category.shortcode, date],
      [expected, 8.19, false, category.shortcode, date],
      [later, 33, false, category.shortcode, "2031-07-03"],
    ] as const) {
      await createRepoEntity(ctx, "expense", {
        name: "Synthetic line",
        purchaseId: order.output.id,
        date: day,
        cost,
        future,
        lineKind: "principal",
        trade: "other",
        spendingCategoryId,
      });
    }
    for (const [order, status] of [
      [pending, "pending"],
      [posted, "posted"],
      [expected, "expected"],
    ] as const) {
      const transaction = await seedBankTransaction(ctx.db, {
        accountId: account.id,
        kind: "purchase",
        status,
        transactionDate: date,
        ...(status === "posted" && { postedDate: date }),
        amount: moneyToMinor(1),
      });
      await createPurchaseEventRecord(
        ctx.db,
        "FinancialTransactionAllocation",
        {
          transactionId: transaction.id,
          purchaseId: order.entityId,
          amountMinor: moneyToMinor(1),
        },
      );
    }

    const scope = {
      dateFrom: "2031-06-01",
      dateTo: "2031-06-30",
      filters: { spendingCategoryParent: parent.shortcode },
    };
    const summary = await readNoPaymentFound(ctx.db, scope);
    const drill = await readNoPaymentFound(ctx.db, { ...scope, page: 1 });
    expect(summary).toEqual({ count: 2, totalCents: 1853, orders: [] });
    expect(drill.count).toBe(summary.count);
    expect(drill.totalCents).toBe(summary.totalCents);
    expect(drill.orders.map(({ id, cents }) => [id, cents])).toEqual(
      expect.arrayContaining([
        [open.output.id, 1034],
        [expected.output.id, 819],
      ]),
    );
    expect(drill.orders).toHaveLength(2);
    expect(drill.orders.reduce((sum, order) => sum + order.cents, 0)).toBe(
      summary.totalCents,
    );

    const detail = await loadPurchaseSettlements(ctx.db, [
      open.entityId,
      pending.entityId,
      posted.entityId,
      expected.entityId,
    ]);
    expect(hasNoPaymentFound(detail.get(open.entityId)!)).toBe(true);
    expect(hasNoPaymentFound(detail.get(pending.entityId)!)).toBe(false);
    expect(hasNoPaymentFound(detail.get(posted.entityId)!)).toBe(false);
    expect(hasNoPaymentFound(detail.get(expected.entityId)!)).toBe(true);
  });
});
