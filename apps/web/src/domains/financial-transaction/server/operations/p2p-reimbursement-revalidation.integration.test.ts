import { eq } from "drizzle-orm";
import { createRepoIdentity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { expect, it, vi } from "vite-plus/test";

import { insertPurchaseEventRows } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import * as financialBooking from "~/domains/purchase-money/server/repo/financial-booking";
import { getDb } from "~/server/db/helpers/core";
import * as moneyLock from "~/server/db/money-lock";
import { financialTransactionAllocation } from "~/server/db/schema";
import { insertWithShortcode as insert } from "~/server/generic/shortcode/repo/shortcode-utils";

import { convergeP2pReimbursementsPage } from "./converge-finance-duplicates";

const ctx = withTestDb();

async function setup() {
  const date = "2026-01-01";
  const merchant = "Synthetic Lodge";
  const wallet = await createRepoIdentity(ctx, "financialAccount", {
    name: "Synthetic wallet",
    identity: { kind: "stored_value" },
  });
  const vendor = await insert(ctx.db, "vendor", { name: merchant });
  const credit = await insert(ctx.db, "financialTransaction", {
    accountId: wallet.entityId,
    kind: "income",
    status: "posted",
    postedDate: "2026-01-04",
    notes: "Robin Example — Synthetic Lodge",
    amount: -2_500n,
  });
  const addOrder = async (status: "posted" | "void") => {
    const order = await insert(ctx.db, "purchase", {
      date,
      vendorId: vendor.id,
    });
    const charge = await insert(ctx.db, "financialTransaction", {
      accountId: wallet.entityId,
      kind: "purchase",
      status,
      postedDate: date,
      amount: 10_000n,
    });
    await insertPurchaseEventRows(ctx.db, "FinancialTransactionAllocation", {
      transactionId: charge.id,
      purchaseId: order.id,
      amountMinor: 10_000n,
    });
    await insert(ctx.db, "expense", {
      purchaseId: order.id,
      date,
      name: merchant,
      cost: 10_000n,
      costType: "services",
      lineKind: "principal",
      economicRole: "vendor",
      lineBasis: "item_line",
      trade: "other",
    });
  };
  const allocation = financialTransactionAllocation;
  const read = () =>
    getDb(ctx.db)
      .select()
      .from(allocation)
      .where(eq(allocation.transactionId, credit.id));
  return { addOrder, read };
}

it("requires a live posted charge before accepting a reimbursement match", async () => {
  const { addOrder, read } = await setup();
  await addOrder("void");
  expect(await convergeP2pReimbursementsPage(ctx.db)).toMatchObject({
    booked: 0,
    skipped: 0,
  });
  expect(await read()).toEqual([]);
});

it("holds a match when another paid order appears before the money lock", async () => {
  const { addOrder, read } = await setup();
  await addOrder("posted");
  const lock = moneyLock.withMoneyLock;
  const spy = vi
    .spyOn(moneyLock, "withMoneyLock")
    .mockImplementationOnce(async (db, run) => {
      await addOrder("posted");
      return lock(db, run);
    });
  try {
    expect(await convergeP2pReimbursementsPage(ctx.db)).toMatchObject({
      booked: 0,
      skipped: 1,
    });
    expect(spy).toHaveBeenCalled();
    expect(await read()).toEqual([]);
  } finally {
    spy.mockRestore();
  }
});

it("retries a credit after a failed write without leaving an allocation", async () => {
  const { addOrder, read } = await setup();
  await addOrder("posted");
  const spy = vi
    .spyOn(financialBooking, "bookFinancialTransaction")
    .mockRejectedValueOnce(new Error("Synthetic database disconnect"));
  try {
    await expect(convergeP2pReimbursementsPage(ctx.db)).rejects.toThrow(
      "Synthetic database disconnect",
    );
    expect(await read()).toEqual([]);
    expect(await convergeP2pReimbursementsPage(ctx.db)).toMatchObject({
      booked: 1,
    });
    expect(await read()).toMatchObject([{ amountMinor: -2_500n }]);
  } finally {
    spy.mockRestore();
  }
});
