import { randomUUID } from "node:crypto";

import { parseEntityId, type PurchaseId } from "@cubby/schemas/identifiers";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { seedBankTransaction } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import { createPurchaseEventRecords } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { mergePurchases } from "~/domains/purchase/server/repo/purchase";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import type { Database } from "~/server/db";
import {
  getDb,
  runAfterCommit,
  runBeforeCommitDatabase,
} from "~/server/db/helpers/core";
import { withMoneyLock } from "~/server/db/money-lock";
import { decision, expense, purchase } from "~/server/db/schema";
import { readWriteReceiptHeader } from "~/server/db/write-recorder";
import { undoMergeWriteReceipt } from "~/server/generic/merge/repo/write-recorder-invariants";

import {
  commitPurchaseSeparation,
  previewPurchaseSeparation,
  type PurchaseSeparationInverse,
  type PurchaseSeparationTarget,
} from "./separation-preview";

const date = "2026-09-12";

function addExpense(
  db: Database,
  purchaseId: PurchaseId,
  name: string,
  cost: bigint,
  extra: Partial<typeof expense.$inferInsert> = {},
) {
  return insertFieldsFixture(db, "expense", {
    purchaseId,
    name,
    date,
    cost,
    costType: "materials",
    trade: "other",
    lineKind: "principal",
    lineBasis: "item_line",
    ...extra,
  });
}

describe("purchase separation preview and commit", () => {
  const ctx = withTestDb();

  async function seedOrder() {
    const vendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Separation Store",
    });
    const order = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: vendor.id,
      date,
      orderId: "SYNTH-SEPARATION",
      statedTotal: 3500n,
    });
    return { vendor, order };
  }

  const foldTarget = (
    survivorPurchaseId: PurchaseId,
  ): PurchaseSeparationTarget => ({
    kind: "fold",
    survivorPurchaseId,
    reconcileId: randomUUID(),
  });

  it("previews a real merge inverse without restoring rows and commits the same readback once", async () => {
    const { vendor, order } = await seedOrder();
    const party = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic cardholder",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const card = await insertFieldsFixture(ctx.db, "financialAccount", {
      name: "Synthetic Card",
      ledgerPartyId: party.id,
      identity: { kind: "credit_card", network: "visa" },
    });
    await getDb(ctx.db)
      .update(purchase)
      .set({ purchaserOverrideId: party.id })
      .where(eq(purchase.id, order.id));
    const donor = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: vendor.id,
      date,
      statedTotal: 3500n,
      purchaserOverrideId: party.id,
    });
    const unrelated = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: vendor.id,
      date,
    });
    await addExpense(ctx.db, unrelated.id, "Unrelated line", 99100n);
    const unchanged = await addExpense(
      ctx.db,
      order.id,
      "Synthetic kettle",
      3200n,
    );
    await addExpense(ctx.db, order.id, "Shipping", 300n, {
      lineKind: "shipping",
    });
    const transaction = await seedBankTransaction(ctx.db, {
      accountId: card.id,
      amount: 3500n,
      kind: "purchase",
      status: "posted",
      merchant: vendor.name,
      transactionDate: date,
    });
    const donorLine = await addExpense(ctx.db, donor.id, vendor.name, 3500n, {
      bookingTransactionCode: transaction.shortcode,
      lineBasis: "allocation",
    });
    await createPurchaseEventRecords(
      ctx.db,
      "FinancialTransactionAllocation",
      [
        {
          transactionId: transaction.id,
          purchaseId: donor.id,
          amountMinor: 3500n,
          confirmsMerchant: true,
        },
      ],
      ctx.actor,
    );
    const { receiptId } = await mergePurchases(
      ctx.db,
      { keepId: order.shortcode, mergeIds: [donor.shortcode] },
      ctx.actor,
    );
    expect(receiptId).toBeDefined();
    const target = {
      kind: "merge",
      survivorPurchaseId: order.id,
      receiptId: receiptId!,
    } satisfies PurchaseSeparationTarget;
    const liveExpenses = () =>
      getDb(ctx.db)
        .select({ id: expense.id, cost: expense.cost })
        .from(expense)
        .where(
          and(
            inArray(expense.purchaseId, [order.id, donor.id]),
            isNull(expense.deletedAt),
          ),
        )
        .orderBy(expense.id);
    const merged = await liveExpenses();
    expect(merged).toContainEqual({ id: unchanged.id, cost: 3200n });
    expect(merged).not.toContainEqual({ id: donorLine.id, cost: 3500n });

    let executions = 0;
    const inverse: PurchaseSeparationInverse = {
      async prepare(tx) {
        const header = await readWriteReceiptHeader(tx, target.receiptId);
        expect(header?.survivorId).toBe(order.id);
        return {
          donorPurchaseIds: header!.donorIds.map((id) =>
            parseEntityId("purchase", id),
          ),
          revision: header,
        };
      },
      async run(tx) {
        executions++;
        const result = await undoMergeWriteReceipt(
          tx,
          target.receiptId,
          ctx.actor,
        );
        return {
          restoredPurchaseIds: [donor.id],
          replayed: result.alreadyUndone,
        };
      },
    };
    const preview = await previewPurchaseSeparation(
      ctx.db,
      target,
      ctx.actor,
      inverse,
    );
    expect(preview).toMatchObject({ beforeMinor: "3500", afterMinor: "7000" });
    expect(await liveExpenses()).toEqual(merged);
    expect(
      (await readWriteReceiptHeader(ctx.db, target.receiptId))?.undoneAt,
    ).toBeNull();
    expect(executions).toBe(1);

    const committed = await commitPurchaseSeparation(
      ctx.db,
      target,
      { ...ctx.actor, receiptRunId: parseEntityId("run", randomUUID()) },
      preview.expectedState,
      inverse,
    );
    expect(committed).toEqual({
      ...preview,
      restoredPurchaseIds: [donor.id],
      replayed: false,
    });
    expect(
      (await readWriteReceiptHeader(ctx.db, target.receiptId))?.undoneAt,
    ).toBeInstanceOf(Date);
    const restored = await liveExpenses();
    expect(restored).toEqual(
      expect.arrayContaining([...merged, { id: donorLine.id, cost: 3500n }]),
    );
    expect(
      restored.reduce((sum, row) => sum + (row.cost ?? 0n), 0n).toString(),
    ).toBe(preview.afterMinor);
    expect(executions).toBe(2);

    expect(
      await commitPurchaseSeparation(
        ctx.db,
        target,
        ctx.actor,
        preview.expectedState,
        inverse,
      ),
    ).toEqual({ ...committed, replayed: true });
    await expect(
      commitPurchaseSeparation(
        ctx.db,
        target,
        ctx.actor,
        "different-preview",
        inverse,
      ),
    ).rejects.toMatchObject({ reason: "RECORD_WORK_STALE" });
    expect(executions).toBe(2);
    expect(await liveExpenses()).toEqual(restored);
  });

  it("counts signed actual spend and accepts a freshly generated purchase with the same result", async () => {
    const { vendor, order } = await seedOrder();
    await addExpense(ctx.db, order.id, "Refund", -5000n);
    await addExpense(ctx.db, order.id, "Planned replacement", 18000n, {
      future: true,
    });
    const retired = await addExpense(ctx.db, order.id, "Retired line", 2000n);
    await getDb(ctx.db)
      .update(expense)
      .set({ deletedAt: new Date() })
      .where(eq(expense.id, retired.id));
    const target = foldTarget(order.id);
    let rolledBackId: PurchaseId | undefined;
    let effects = 0;
    const inverse: PurchaseSeparationInverse = {
      prepare: async () => ({
        donorPurchaseIds: [],
        revision: "open order join",
      }),
      async run(tx) {
        const restored = await insertFieldsFixture(tx, "purchase", {
          vendorId: vendor.id,
          date,
        });
        rolledBackId ??= restored.id;
        const line = await addExpense(
          tx,
          restored.id,
          "Standalone charge",
          1500n,
        );
        await runBeforeCommitDatabase(
          tx,
          async (checking) => {
            await getDb(checking)
              .update(expense)
              .set({ cost: 1700n })
              .where(eq(expense.id, line.id));
          },
          "validation",
        );
        await runAfterCommit(tx, async () => {
          effects++;
        });
        return { restoredPurchaseIds: [restored.id], replayed: false };
      },
    };
    const preview = await previewPurchaseSeparation(
      ctx.db,
      target,
      ctx.actor,
      inverse,
    );
    expect(preview).toMatchObject({
      beforeMinor: "-5000",
      afterMinor: "-3300",
    });
    expect(
      await getDb(ctx.db)
        .select()
        .from(purchase)
        .where(eq(purchase.vendorId, vendor.id)),
    ).toEqual([order]);
    expect(effects).toBe(0);

    const committed = await commitPurchaseSeparation(
      ctx.db,
      target,
      ctx.actor,
      preview.expectedState,
      inverse,
    );
    expect(committed).toMatchObject({ ...preview, replayed: false });
    expect(committed.restoredPurchaseIds).not.toContain(rolledBackId);
    expect(committed.restoredPurchaseIds).toHaveLength(1);
    const [line] = await getDb(ctx.db)
      .select()
      .from(expense)
      .where(eq(expense.purchaseId, committed.restoredPurchaseIds[0]!));
    expect(line?.cost).toBe(1700n);
    expect(effects).toBe(1);
  });

  it("rejects changed input, target and actor before calling the inverse", async () => {
    const { order } = await seedOrder();
    const line = await addExpense(ctx.db, order.id, "Original name", 3500n);
    const target = foldTarget(order.id);
    let executions = 0;
    const inverse: PurchaseSeparationInverse = {
      prepare: async () => ({ donorPurchaseIds: [], revision: null }),
      async run() {
        executions++;
        return { restoredPurchaseIds: [], replayed: false };
      },
    };
    const preview = await previewPurchaseSeparation(
      ctx.db,
      target,
      ctx.actor,
      inverse,
    );
    expect(preview.beforeMinor).toBe("3500");
    expect(preview.afterMinor).toBe("3500");

    await expect(
      commitPurchaseSeparation(
        ctx.db,
        foldTarget(order.id),
        ctx.actor,
        preview.expectedState,
        inverse,
      ),
    ).rejects.toMatchObject({ reason: "RECORD_WORK_STALE" });
    await expect(
      commitPurchaseSeparation(
        ctx.db,
        target,
        { ...ctx.actor, channel: "mcp" },
        preview.expectedState,
        inverse,
      ),
    ).rejects.toMatchObject({ reason: "RECORD_WORK_STALE" });
    await getDb(ctx.db)
      .update(expense)
      .set({ name: "Edited name" })
      .where(eq(expense.id, line.id));
    await expect(
      commitPurchaseSeparation(
        ctx.db,
        target,
        ctx.actor,
        preview.expectedState,
        inverse,
      ),
    ).rejects.toMatchObject({ reason: "RECORD_WORK_STALE" });
    expect(executions).toBe(1);
  });

  it("refuses a preview when a pending validation fails", async () => {
    const { order } = await seedOrder();
    const inverse: PurchaseSeparationInverse = {
      prepare: async () => ({ donorPurchaseIds: [], revision: null }),
      async run(tx) {
        await addExpense(tx, order.id, "Unvalidated line", 2100n);
        await runBeforeCommitDatabase(
          tx,
          async () => {
            throw new Error("Synthetic pending validation refused");
          },
          "validation",
        );
        return { restoredPurchaseIds: [], replayed: false };
      },
    };
    await expect(
      previewPurchaseSeparation(
        ctx.db,
        foldTarget(order.id),
        ctx.actor,
        inverse,
      ),
    ).rejects.toThrow("Synthetic pending validation refused");
    const lines = await getDb(ctx.db)
      .select()
      .from(expense)
      .where(eq(expense.purchaseId, order.id));
    expect(lines).toEqual([]);
  });

  it("rolls back when the result changes even if the caller catches the error and commits", async () => {
    const { order } = await seedOrder();
    const line = await addExpense(ctx.db, order.id, "Original line", 3500n);
    const target = foldTarget(order.id);
    let resultName = "Previewed line";
    let effects = 0;
    const inverse: PurchaseSeparationInverse = {
      prepare: async () => ({ donorPurchaseIds: [], revision: null }),
      async run(tx) {
        await getDb(tx)
          .update(expense)
          .set({ name: resultName })
          .where(eq(expense.id, line.id));
        await runAfterCommit(tx, async () => {
          effects++;
        });
        return { restoredPurchaseIds: [], replayed: false };
      },
    };
    const preview = await previewPurchaseSeparation(
      ctx.db,
      target,
      ctx.actor,
      inverse,
    );
    expect(preview.beforeMinor).toBe(preview.afterMinor);
    resultName = "Different line at the same cost";
    await withMoneyLock(ctx.db, async (tx) => {
      await expect(
        commitPurchaseSeparation(
          tx,
          target,
          ctx.actor,
          preview.expectedState,
          inverse,
        ),
      ).rejects.toMatchObject({ reason: "RECORD_WORK_STALE" });
      const [readback] = await getDb(tx)
        .select()
        .from(expense)
        .where(eq(expense.id, line.id));
      expect(readback?.name).toBe("Original line");
    });
    expect(effects).toBe(0);
    expect(
      await getDb(ctx.db)
        .select()
        .from(decision)
        .where(eq(decision.field, "purchaseSeparation")),
    ).toEqual([]);
  });
});
