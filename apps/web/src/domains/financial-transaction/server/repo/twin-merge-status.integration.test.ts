import { and, eq } from "drizzle-orm";
import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { expect, it } from "vite-plus/test";

import { memberImportWorld } from "~/domains/purchase-import/server/operations/order-import.fixtures";
import { getDb } from "~/server/db/helpers/core";
import {
  auditLog,
  exchangeRate,
  financialTransaction,
  financialTransactionAllocation,
  purchase,
} from "~/server/db/schema";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";

import { seedBankTransaction } from "./bank.fixtures";
import { createPurchaseEventRecords } from "./purchase-event-mutations";
import { mergeTwinFinancialTransactions } from "./reconcile-bank-transaction";

const ctx = withTestDb();

async function seedAccount() {
  const world = await memberImportWorld(ctx.db, ctx.actor);
  return insertWithShortcode(ctx.db, "financialAccount", {
    name: "Pine Bank",
    identity: { kind: "credit_card", network: "visa" },
    ledgerPartyId: world.party.id,
    cardNumbers: [],
    sourceAliases: [],
    notes: null,
  });
}

const seedCharge = (
  accountId: Awaited<ReturnType<typeof seedAccount>>["id"],
  posting: { status: "posted" | "pending"; postedDate?: string },
) =>
  seedBankTransaction(ctx.db, {
    accountId,
    kind: "purchase",
    transactionDate: "2026-03-10",
    amount: 1150n,
    merchant: "Juniper Bakery",
    ...posting,
  });

const keeperAudits = (id: Awaited<ReturnType<typeof seedCharge>>["id"]) =>
  getDb(ctx.db)
    .select({ changes: auditLog.changes })
    .from(auditLog)
    .where(
      and(
        eq(auditLog.entityKind, "financialTransaction"),
        eq(auditLog.entityId, id),
        eq(auditLog.action, "update"),
      ),
    );

it("carries a loser's posting and allocation to the keeper and settles the Purchase", async () => {
  await getDb(ctx.db).insert(exchangeRate).values({
    baseCurrency: "EUR",
    quoteCurrency: "USD",
    rateDate: "2026-03-10",
    rate: 1.1,
    source: "frankfurter",
  });
  const account = await seedAccount();
  const store = await createRepoEntity(ctx, "vendor", {
    name: "Juniper Bakery",
  });
  const [foreign] = await createPurchaseEventRecords(ctx.db, "purchase", [
    {
      vendorId: store.entityId,
      date: "2026-03-10",
      orderId: "EUR-SYN-1",
      statedTotal: 1100n,
      sourceCurrency: "EUR",
      sourceStatedTotalMinor: 1000,
      fxStatus: "estimated",
      fxRate: 1.1,
      fxRateDate: "2026-03-10",
    },
  ]);
  await createPurchaseEventRecords(ctx.db, "expense", [
    {
      purchaseId: foreign!.id,
      name: "Synthetic loaf",
      cost: 1100n,
      sourceCurrency: "EUR",
      sourceCostMinor: 1000,
      date: "2026-03-10",
      costType: "materials",
      trade: "other",
      lineKind: "principal",
      lineBasis: "item_line",
    },
  ]);
  const keeper = await seedCharge(account.id, { status: "pending" });
  const loser = await seedCharge(account.id, {
    status: "posted",
    postedDate: "2026-03-11",
  });
  await createPurchaseEventRecords(ctx.db, "FinancialTransactionAllocation", [
    { purchaseId: foreign!.id, transactionId: loser.id, amountMinor: 1150n },
  ]);

  await expect(
    mergeTwinFinancialTransactions(ctx.db, keeper.id, loser.id, ctx.actor),
  ).resolves.toMatchObject({ promotedToPosted: true, repointedAllocations: 1 });

  const [kept] = await getDb(ctx.db)
    .select()
    .from(financialTransaction)
    .where(eq(financialTransaction.id, keeper.id));
  expect(kept).toMatchObject({ status: "posted", postedDate: "2026-03-11" });
  const allocations = await getDb(ctx.db)
    .select({ transactionId: financialTransactionAllocation.transactionId })
    .from(financialTransactionAllocation)
    .where(eq(financialTransactionAllocation.purchaseId, foreign!.id));
  expect(allocations).toEqual([{ transactionId: keeper.id }]);
  expect(await keeperAudits(keeper.id)).toContainEqual({
    changes: expect.objectContaining({
      status: { from: "pending", to: "posted" },
      postedDate: { from: null, to: "2026-03-11" },
    }),
  });
  const [settled] = await getDb(ctx.db)
    .select({ fxStatus: purchase.fxStatus, statedTotal: purchase.statedTotal })
    .from(purchase)
    .where(eq(purchase.id, foreign!.id));
  expect(settled).toEqual({ fxStatus: "settled", statedTotal: 1150n });
});

it("keeps a posting when merging a pending twin", async () => {
  const account = await seedAccount();
  const keeper = await seedCharge(account.id, {
    status: "posted",
    postedDate: "2026-03-11",
  });
  const loser = await seedCharge(account.id, { status: "pending" });

  await expect(
    mergeTwinFinancialTransactions(ctx.db, keeper.id, loser.id, ctx.actor),
  ).resolves.toMatchObject({ promotedToPosted: false });

  const [kept] = await getDb(ctx.db)
    .select()
    .from(financialTransaction)
    .where(eq(financialTransaction.id, keeper.id));
  expect(kept).toMatchObject({ status: "posted", postedDate: "2026-03-11" });
  const audits = await keeperAudits(keeper.id);
  expect(audits).toHaveLength(1);
  expect(audits[0]?.changes).not.toHaveProperty("status");
  expect(audits[0]?.changes).not.toHaveProperty("postedDate");
});
