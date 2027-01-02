import type { ExpenseUpdateInput } from "@cubby/schemas/entity-contracts/expense";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { eq, sql } from "drizzle-orm";
import { createRepoEntity } from "tooling/factories/repo";
import { buildKernelContext } from "tooling/scenarios/context";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import { expenseUpdateMoneyScopes } from "~/domains/expense/server/repo/crud";
import { expenseRepository } from "~/domains/expense/server/repo/repository";
import { createPurchaseEventRecord } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { loadEffectiveProductPricesById } from "~/domains/product/server/repo/pricing";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { withMoneyScope } from "~/server/db/money-lock";
import { expense, expenseContribution, expenseShare } from "~/server/db/schema";
import { executeEntity } from "~/server/entity-kernel/execute";
import { findPgError } from "~/server/errors/db-errors";
import {
  createProductFixture,
  makeProductInput,
} from "~/server/testing/repo.fixtures";

describe("scoped entity.update:expense", () => {
  const ctx = withTestDb();

  it("retains exclusive cubby:money for charge resolution and purchaseId edits", async () => {
    const { entityId } = await createRepoEntity(ctx, "expense", {
      name: "Synthetic scope probe",
      date: "2026-05-01",
      cost: 5,
      lineKind: "principal",
      costType: "materials",
      trade: "other",
    });
    expect(
      await expenseUpdateMoneyScopes(
        entityId,
        { notes: "Scoped note" },
        ctx.db,
      ),
    ).toEqual([`expense:${entityId}`]);

    const exclusivePayloads: ExpenseUpdateInput["data"][] = [
      { vendor: "Synthetic Vendor" },
      { vendor: null },
      { orderId: "SYN-100" },
      { orderId: null },
      { purchaseId: parseShortcodeFor("purchase", "PUR-AAAAA") },
      { purchaseId: null },
      { notes: "Safe note", vendor: "Synthetic Vendor" },
      { notes: "Safe note", orderId: "SYN-200" },
      {
        notes: "Safe note",
        purchaseId: parseShortcodeFor("purchase", "PUR-AAAAA"),
      },
    ];

    for (const payload of exclusivePayloads) {
      expect(
        await expenseUpdateMoneyScopes(entityId, payload, ctx.db),
      ).toBeUndefined();
    }
  });

  it("executes productId, cost, notes, and beneficiary edits under shared cubby:money without MoneyLockUpgradeError", async () => {
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic Member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const seller = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Scoped Seller",
    });
    const prodA = await createProductFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic Product A" }),
      ctx.actor,
    );
    const prodB = await createProductFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic Product B" }),
      ctx.actor,
    );
    const order = await createPurchaseEventRecord(
      ctx.db,
      "purchase",
      { vendorId: seller.id, date: "2026-06-01" },
      ctx.actor,
    );
    const line = await createPurchaseEventRecord(
      ctx.db,
      "expense",
      {
        purchaseId: order.id,
        productId: prodA.entityId,
        productQuantity: 1,
        name: "Initial line",
        cost: 2_500n,
        date: "2026-06-01",
        lineKind: "principal",
        lineBasis: "item_line",
        costType: "materials",
        trade: "other",
      },
      ctx.actor,
    );

    // Hold a shared money scope on an unrelated Expense on another connection.
    // A scoped entity.update:expense must proceed concurrently without blocking
    // or throwing MoneyLockUpgradeError across productId, shares, contributions,
    // and effectivePrice sync.
    await withMoneyScope(ctx.db, ["expense:unrelated-concurrent"], async () => {
      const kernel = buildKernelContext(ctx.db, ctx.actor.userId);
      const updated = await executeEntity(kernel, {
        action: "update",
        entity: "expense",
        id: line.shortcode,
        data: {
          name: "Renamed line",
          notes: "Scoped note",
          cost: 30,
          productId: prodB.id,
          productQuantity: 2,
          beneficiaries: [{ partyId: party.shortcode, weight: 1 }],
        },
      });
      expect(updated.item.id).toBe(line.shortcode);
    });

    const [saved] = await getDb(ctx.db)
      .select()
      .from(expense)
      .where(eq(expense.id, line.id));
    expect(saved?.name).toBe("Renamed line");
    expect(saved?.notes).toBe("Scoped note");
    expect(saved?.cost).toBe(3_000n);
    expect(saved?.productId).toBe(prodB.entityId);

    const prices = await loadEffectiveProductPricesById(ctx.db, [
      prodA.entityId,
      prodB.entityId,
    ]);
    expect(prices.get(prodA.entityId)).toBeNull();
    expect(prices.get(prodB.entityId)).toBe(15);

    const shares = await getDb(ctx.db)
      .select()
      .from(expenseShare)
      .where(eq(expenseShare.expenseId, line.id));
    expect(shares).toEqual([
      expect.objectContaining({ sourceCents: 3_000n, attributedCents: 3_000n }),
    ]);

    const contributions = await getDb(ctx.db)
      .select()
      .from(expenseContribution)
      .where(eq(expenseContribution.expenseId, line.id));
    expect(contributions.filter((row) => row.role === "beneficiary")).toEqual([
      expect.objectContaining({ ledgerPartyId: party.id, amountCents: 3_000n }),
    ]);

    // Reassigning purchaseId must still require exclusive cubby:money and block
    // while an unrelated shared money scope is held.
    const otherOrder = await createPurchaseEventRecord(
      ctx.db,
      "purchase",
      { vendorId: seller.id, date: "2026-06-02" },
      ctx.actor,
    );
    await withMoneyScope(ctx.db, ["expense:unrelated-concurrent"], async () => {
      const error = await withTransactionDatabase(ctx.db, async (tx) => {
        await getDb(tx).execute(sql`SET LOCAL lock_timeout = '100ms'`);
        const kernel = buildKernelContext(tx, ctx.actor.userId);
        await executeEntity(kernel, {
          action: "update",
          entity: "expense",
          id: line.shortcode,
          data: { purchaseId: otherOrder.shortcode },
        });
      }).catch((cause: unknown) => cause);
      expect(findPgError(error)?.code).toBe("55P03");
    });
  });

  it("retries cleanly when purchaseId and productId change concurrently between preflight and lock", async ({
    onTestFinished,
  }) => {
    const seller = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Drift Seller",
    });
    const prodA = await createProductFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic Drift A" }),
      ctx.actor,
    );
    const prodB = await createProductFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic Drift B" }),
      ctx.actor,
    );
    const prodC = await createProductFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic Drift C" }),
      ctx.actor,
    );
    const order1 = await createPurchaseEventRecord(
      ctx.db,
      "purchase",
      { vendorId: seller.id, date: "2026-06-10" },
      ctx.actor,
    );
    const order2 = await createPurchaseEventRecord(
      ctx.db,
      "purchase",
      { vendorId: seller.id, date: "2026-06-11" },
      ctx.actor,
    );
    const line = await createPurchaseEventRecord(
      ctx.db,
      "expense",
      {
        purchaseId: order1.id,
        productId: prodA.entityId,
        productQuantity: 1,
        name: "Drift line",
        cost: 2_000n,
        date: "2026-06-10",
        lineKind: "principal",
        lineBasis: "item_line",
        costType: "materials",
        trade: "other",
      },
      ctx.actor,
    );

    const originalUpdateMoneyScopes =
      expenseRepository.repository.updateMoneyScopes!;
    let calls = 0;
    const spy = vi
      .spyOn(expenseRepository.repository, "updateMoneyScopes")
      .mockImplementation(async (id, data, db) => {
        calls += 1;
        const scopes = await originalUpdateMoneyScopes(id, data, db);
        if (calls === 1) {
          // Simulate a concurrent writer moving this Expense to order2 & prodB
          // after preflight computed scopes for order1 & prodA.
          await getDb(ctx.db)
            .update(expense)
            .set({ purchaseId: order2.id, productId: prodB.entityId })
            .where(eq(expense.id, line.id));
        }
        return scopes;
      });
    onTestFinished(() => spy.mockRestore());

    const kernel = buildKernelContext(ctx.db, ctx.actor.userId);
    const updated = await executeEntity(kernel, {
      action: "update",
      entity: "expense",
      id: line.shortcode,
      data: {
        productId: prodC.id,
        notes: "After concurrent drift",
      },
    });
    expect(updated.item.id).toBe(line.shortcode);
    // Call 1 got stale scopes -> MoneyScopeStaleError -> Call 2 got fresh scopes and succeeded.
    expect(calls).toBe(2);

    const [saved] = await getDb(ctx.db)
      .select()
      .from(expense)
      .where(eq(expense.id, line.id));
    expect(saved?.purchaseId).toBe(order2.id);
    expect(saved?.productId).toBe(prodC.entityId);
    expect(saved?.notes).toBe("After concurrent drift");
  });

  it("handles standalone expenses cleanly without a purchase scope", async () => {
    const { output: created } = await createRepoEntity(ctx, "expense", {
      date: "2026-06-15",
      name: "Standalone expense",
      cost: 15,
      trade: "other",
    });

    await withMoneyScope(ctx.db, ["expense:other-standalone"], async () => {
      const kernel = buildKernelContext(ctx.db, ctx.actor.userId);
      const updated = await executeEntity(kernel, {
        action: "update",
        entity: "expense",
        id: created.id,
        data: { notes: "Updated standalone" },
      });
      expect(updated.item.id).toBe(created.id);
    });
  });
});
