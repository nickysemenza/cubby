import { SETTLEMENT_CANDIDATE_LIMIT } from "@cubby/schemas/financial-transaction";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { sql } from "drizzle-orm";
import { and, eq, inArray } from "drizzle-orm";
import { buildEntity } from "tooling/factories/build";
import { createRepoIdentity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { createFinancialTransactions } from "~/domains/financial-transaction/server/repo/financial-transaction";
import { insertPurchaseEventRows } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { applyFinancialSettlementAllocation } from "~/domains/purchase-money/server/repo/financial-settlement-allocation";
import { getDb, withTransaction } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  expense,
  financialTransaction,
  financialTransactionAllocation,
  inventoryEntry,
} from "~/server/db/schema";
import {
  createProductIdentityFixture,
  makeProductInput,
  dollarExpenseColumns,
} from "~/server/testing/repo.fixtures";

import { proposeSettlementAllocations } from "./purchase-settlement-allocation";
import { listPurchaseSettlementCandidates } from "./purchase-settlement-candidates";

// SQL retrieval must not hide split/differently named evidence before a model
// can see it. Proposal defaults must preserve previously accepted split edges.
describe("settlement candidate graph preservation", () => {
  const ctx = withTestDb();
  it("retains prior allocations and offers only the residual for another order", async () => {
    const account = await createRepoIdentity(ctx, "financialAccount", {
      name: "Synthetic wallet",
      identity: { kind: "cash" },
    });
    const vendor = await createRepoIdentity(ctx, "vendor", {
      name: "Synthetic tools",
    });
    const prior = await createRepoIdentity(ctx, "purchase", {
      vendorId: vendor.output.id,
      date: "2026-09-01",
    });
    const target = await createRepoIdentity(ctx, "purchase", {
      vendorId: vendor.output.id,
      date: "2026-09-01",
      statedTotal: 30,
    });
    const transaction = await createRepoIdentity(ctx, "financialTransaction", {
      accountId: account.output.id,
      amount: 100,
      kind: "purchase",
      status: "posted",
      postedDate: "2026-09-03",
      merchant: "Synthetic payment processor",
    });
    // A partially attached legacy graph is read evidence, never authority to
    // replace its already accepted allocation while completing the remainder.
    await insertPurchaseEventRows(ctx.db, "FinancialTransactionAllocation", {
      transactionId: transaction.entityId,
      purchaseId: prior.entityId,
      amountMinor: moneyToMinor(70),
    });
    const candidates = await listPurchaseSettlementCandidates(
      ctx.db,
      target.output.id,
    );
    expect(candidates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          transactionId: transaction.output.id,
          merchantMatches: false,
          exactAmount: true,
        }),
      ]),
    );
    expect(
      proposeSettlementAllocations(
        target.output.id,
        {
          amount: 100,
          kind: "purchase",
          allocations: [{ purchaseId: prior.output.id, amount: 70 }],
        },
        { statedTotal: 30 },
      ),
    ).toEqual([
      { purchaseId: prior.output.id, amount: "70.00" },
      { purchaseId: target.output.id, amount: "30.00" },
    ]);
  });
  it("returns split alternatives but excludes transfer, distant, void and deleted evidence", async () => {
    const account = await createRepoIdentity(ctx, "financialAccount", {
      name: "Synthetic card",
      identity: { kind: "cash" },
    });
    const vendor = await createRepoIdentity(ctx, "vendor", {
      name: "Synthetic market",
    });
    const target = await createRepoIdentity(ctx, "purchase", {
      vendorId: vendor.output.id,
      date: "2026-09-01",
      statedTotal: 100,
    });
    const make = (
      amount: number,
      date: string,
      kind: "purchase" | "account_transfer",
      status: "posted" | "void" = "posted",
    ) =>
      createRepoIdentity(ctx, "financialTransaction", {
        accountId: account.output.id,
        amount,
        kind,
        status,
        postedDate: date,
        merchant: "Synthetic processor",
      });
    const first = await make(40, "2026-09-02", "purchase");
    const second = await make(60, "2026-09-03", "purchase");
    await make(100, "2026-09-02", "account_transfer");
    await make(100, "2026-12-01", "purchase");
    await make(100, "2026-09-02", "purchase", "void");
    const deleted = await make(100, "2026-09-02", "purchase");
    await getDb(ctx.db)
      .update(financialTransaction)
      .set({ deletedAt: new Date() })
      .where(eq(financialTransaction.id, deleted.entityId));
    const candidates = await listPurchaseSettlementCandidates(
      ctx.db,
      target.output.id,
    );
    expect(candidates.map((row) => row.transactionId)).toEqual([
      first.output.id,
      second.output.id,
    ]);
  });
  it("ranks residual money before the cap and excludes fully allocated unrelated orders", async () => {
    const account = await createRepoIdentity(ctx, "financialAccount", {
      name: "Synthetic allocation card",
      identity: { kind: "cash" },
    });
    const vendor = await createRepoIdentity(ctx, "vendor", {
      name: "Synthetic allocation store",
    });
    const prior = await createRepoIdentity(ctx, "purchase", {
      vendorId: vendor.output.id,
      date: "2026-09-01",
    });
    const target = await createRepoIdentity(ctx, "purchase", {
      vendorId: vendor.output.id,
      date: "2026-09-01",
      statedTotal: 30,
    });
    const full = await createRepoIdentity(ctx, "financialTransaction", {
      accountId: account.output.id,
      amount: 30,
      kind: "purchase",
      status: "posted",
      postedDate: "2026-09-01",
      allocations: [{ purchaseId: prior.output.id, amount: 30 }],
    });
    // More than a generic transaction page must not hide the later exact
    // residual. Keep this ranking population at the SQL boundary.
    const population = Array.from({ length: 208 }, (_, index) =>
      buildEntity("financialTransaction", {
        accountId: account.output.id,
        amount: 1,
        kind: "purchase",
        status: "posted",
        postedDate: "2026-09-02",
        merchant: `Synthetic unrelated merchant ${index}`,
      }),
    );
    await withTransaction(ctx.db, (tx) =>
      createFinancialTransactions(tx, population, ctx.actor),
    );
    const partial = await createRepoIdentity(ctx, "financialTransaction", {
      accountId: account.output.id,
      amount: 100,
      kind: "purchase",
      status: "posted",
      postedDate: "2026-09-03",
      merchant: "Synthetic processor",
    });
    await insertPurchaseEventRows(ctx.db, "FinancialTransactionAllocation", {
      transactionId: partial.entityId,
      purchaseId: prior.entityId,
      amountMinor: moneyToMinor(70),
    });
    const candidates = await listPurchaseSettlementCandidates(
      ctx.db,
      target.output.id,
    );
    expect(candidates.map((row) => row.transactionId)).not.toContain(
      full.output.id,
    );
    expect(candidates).toHaveLength(SETTLEMENT_CANDIDATE_LIMIT);
    expect(candidates[0]).toMatchObject({
      transactionId: partial.output.id,
      exactAmount: true,
    });
  });
  it("applies a signed refund without changing spend or stock and refuses a stale split", async () => {
    const account = await createRepoIdentity(ctx, "financialAccount", {
      name: "Synthetic stale card",
      identity: { kind: "cash" },
    });
    const vendor = await createRepoIdentity(ctx, "vendor", {
      name: "Synthetic stale store",
    });
    const first = await createRepoIdentity(ctx, "purchase", {
      vendorId: vendor.output.id,
    });
    const second = await createRepoIdentity(ctx, "purchase", {
      vendorId: vendor.output.id,
    });
    const third = await createRepoIdentity(ctx, "purchase", {
      vendorId: vendor.output.id,
    });
    const item = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({
        name: "Synthetic refunded item",
      }),
      ctx.actor,
    );
    await createRepoIdentity(ctx, "expense", {
      name: "Synthetic retained itemized cost",
      purchaseId: first.output.id,
      productId: item.id,
      productQuantity: 1,
      cost: 42.5,
      trade: "other",
      lineBasis: "item_line",
    });
    const expenses = () =>
      getDb(ctx.db)
        .select(dollarExpenseColumns())
        .from(expense)
        .where(
          and(
            inArray(expense.purchaseId, [
              first.entityId,
              second.entityId,
              third.entityId,
            ]),
            notDeleted(expense),
          ),
        );
    const expensesBefore = await expenses();
    expect(expensesBefore.map((row) => row.cost)).toEqual([42.5]);
    const stockBefore = await getDb(ctx.db).select().from(inventoryEntry);
    const transaction = await createRepoIdentity(ctx, "financialTransaction", {
      accountId: account.output.id,
      amount: -15,
      kind: "refund",
      status: "posted",
      postedDate: "2026-09-01",
      allocations: [{ purchaseId: first.output.id, amount: -15 }],
    });
    const priorAllocations = [{ purchaseId: first.output.id, amount: -15 }];
    await expect(
      applyFinancialSettlementAllocation(
        ctx.db,
        {
          transactionId: transaction.output.id,
          priorAllocations,
          allocations: [
            { purchaseId: first.output.id, amount: 10 },
            { purchaseId: second.output.id, amount: 5 },
          ],
        },
        ctx.actor,
      ),
    ).rejects.toThrow(/same sign/);
    await applyFinancialSettlementAllocation(
      ctx.db,
      {
        transactionId: transaction.output.id,
        priorAllocations,
        allocations: [
          { purchaseId: first.output.id, amount: -10 },
          { purchaseId: second.output.id, amount: -5 },
        ],
      },
      ctx.actor,
    );
    await expect(
      applyFinancialSettlementAllocation(
        ctx.db,
        {
          transactionId: transaction.output.id,
          priorAllocations,
          allocations: [
            { purchaseId: first.output.id, amount: -9 },
            { purchaseId: third.output.id, amount: -6 },
          ],
        },
        ctx.actor,
      ),
    ).rejects.toThrow("Settlement allocations changed");
    const saved = await getDb(ctx.db)
      .select({
        purchaseId: financialTransactionAllocation.purchaseId,
        amount:
          sql<number>`${financialTransactionAllocation.amountMinor}::numeric / 100`.mapWith(
            Number,
          ),
      })
      .from(financialTransactionAllocation)
      .where(
        and(
          eq(
            financialTransactionAllocation.transactionId,
            transaction.entityId,
          ),
          notDeleted(financialTransactionAllocation),
        ),
      );
    expect(saved).toHaveLength(2);
    expect(saved).toEqual(
      expect.arrayContaining([
        { purchaseId: first.entityId, amount: -10 },
        { purchaseId: second.entityId, amount: -5 },
      ]),
    );
    expect(await expenses()).toEqual(expensesBefore);
    expect(await getDb(ctx.db).select().from(inventoryEntry)).toEqual(
      stockBefore,
    );
  });
});
