import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { and, eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { deleteExpensesWithPurchaseEffects } from "~/domains/expense/server/repo/crud";
import { seedBankTransaction } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import { commitSettlementAllocations } from "~/domains/financial-transaction/server/repo/financial-transaction-allocations";
import { createPurchaseEventRecords } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import {
  liveExpenseCents,
  memberImportWorld,
} from "~/domains/purchase-import/server/operations/order-import.fixtures";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { withMoneyLock } from "~/server/db/money-lock";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  expense,
  financialTransaction,
  financialTransactionAllocation,
  purchase,
} from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";

import {
  prepareDuplicateFoldSeparation,
  readLiveDuplicateFold,
  undoDuplicateFold,
} from "./duplicate-fold";
import { decisionActor, DUPLICATE_FOLD_FIELD } from "./itemization-undo";
import { joinedCharge, keptApart } from "./open-order-charge";
import { reconcilePurchaseOrder } from "./reconcile-purchase-order";

describe("joined charge separation", () => {
  const ctx = withTestDb();

  async function joinedFixture() {
    const { db, actor } = ctx;
    const { party, vendor } = await memberImportWorld(db, actor);
    const card = await insertFieldsFixture(db, "financialAccount", {
      name: "Synthetic card",
      identity: { kind: "credit_card", network: "visa" },
      ledgerPartyId: party.id,
    });
    const orderDetails = {
      vendorId: vendor.id,
      date: "2026-10-01",
      purchaserOverrideId: party.id,
    };
    const [original] = await createPurchaseEventRecords(db, "purchase", [
      { ...orderDetails, orderId: "SYNTH-ORIGINAL" },
    ]);
    const charge = await seedBankTransaction(db, {
      accountId: card.id,
      kind: "purchase",
      status: "posted",
      amount: 4200n,
      transactionDate: "2026-10-02",
      postedDate: "2026-10-03",
      merchant: vendor.name,
    });
    const allocations = () =>
      getDb(db)
        .select({ purchaseId: financialTransactionAllocation.purchaseId })
        .from(financialTransactionAllocation)
        .where(
          and(
            eq(financialTransactionAllocation.transactionId, charge.id),
            notDeleted(financialTransactionAllocation),
          ),
        );
    await reconcilePurchaseOrder(
      db,
      { kind: "transaction", transactionId: charge.id },
      { actor },
    );
    expect(await allocations()).toEqual([{ purchaseId: original!.id }]);
    const reconcileId = (await readLiveDuplicateFold(db, original!.shortcode))!;
    const input = { purchaseId: original!.shortcode, reconcileId };
    return { original: original!, charge, input, allocations, orderDetails };
  }

  it("books apart from a later matching order and replays the first result after later edits", async () => {
    const { db, actor } = ctx;
    const { original, charge, input, allocations, orderDetails } =
      await joinedFixture();
    const [later] = await createPurchaseEventRecords(db, "purchase", [
      { ...orderDetails, orderId: "SYNTH-LATER", statedTotal: charge.amount },
    ]);
    await createPurchaseEventRecords(
      db,
      "expense",
      [
        {
          purchaseId: later!.id,
          name: "Synthetic goods",
          date: orderDetails.date,
          cost: charge.amount,
          lineKind: "principal",
          lineBasis: "item_line",
          economicRole: "vendor",
          costType: "materials",
          trade: "other",
        },
      ],
      actor,
    );

    const first = await undoDuplicateFold(db, input, actor);
    expect(first.replayed).toBe(false);
    expect(first.restoredPurchaseIds).toHaveLength(1);
    const [standalone] = await getDb(db)
      .select({ id: purchase.id, orderId: purchase.orderId })
      .from(purchase)
      .where(eq(purchase.shortcode, first.restoredPurchaseIds[0]!));
    expect(standalone).toMatchObject({ orderId: null });
    expect(await allocations()).toEqual([{ purchaseId: standalone!.id }]);
    expect(await liveExpenseCents(db, standalone!.id)).toEqual([4200]);
    expect(await liveExpenseCents(db, original.id)).toEqual([]);
    expect(await liveExpenseCents(db, later!.id)).toEqual([4200]);

    // Make the charge unbooked again, with a matching order still available.
    const [line] = await getDb(db)
      .select({ shortcode: expense.shortcode })
      .from(expense)
      .where(and(eq(expense.purchaseId, standalone!.id), notDeleted(expense)));
    await withMoneyLock(db, async (tx) => {
      await deleteExpensesWithPurchaseEffects(
        tx,
        [parseShortcodeFor("expense", line!.shortcode)],
        actor,
      );
      await commitSettlementAllocations(
        tx,
        [{ transactionId: charge.id, next: [] }],
        actor,
      );
    });

    await expect(undoDuplicateFold(db, input, actor)).resolves.toEqual({
      ...first,
      replayed: true,
    });
    expect(await allocations()).toEqual([]);
    expect(await liveExpenseCents(db, standalone!.id)).toEqual([]);
    expect(await liveExpenseCents(db, later!.id)).toEqual([4200]);
    await expect(
      withMoneyLock(db, (tx) =>
        prepareDuplicateFoldSeparation(tx, original.id, input),
      ),
    ).rejects.toMatchObject({ reason: "RECORD_WORK_STALE" });
  });

  it("preserves both allocations after the charge was split across orders", async () => {
    const { db, actor } = ctx;
    const { original, charge, input, allocations, orderDetails } =
      await joinedFixture();
    const [later] = await createPurchaseEventRecords(db, "purchase", [
      { ...orderDetails, orderId: "SYNTH-SPLIT", statedTotal: charge.amount },
    ]);
    await withMoneyLock(db, async (tx) => {
      await repositoryQueries(tx)
        .update(financialTransaction)
        .set({ amount: charge.amount * 2n })
        .where(eq(financialTransaction.id, charge.id));
      await commitSettlementAllocations(
        tx,
        [
          {
            transactionId: charge.id,
            next: [
              { purchaseId: original.id, amountMinor: charge.amount },
              { purchaseId: later!.id, amountMinor: charge.amount },
            ],
          },
        ],
        actor,
      );
    });
    const before = await allocations();
    expect(before).toHaveLength(2);
    await expect(undoDuplicateFold(db, input, actor)).rejects.toMatchObject({
      reason: "RECORD_WORK_STALE",
      message: expect.stringContaining("allocations changed"),
    });
    expect(await allocations()).toEqual(before);
    expect(await liveExpenseCents(db, original.id)).toEqual([4200]);
    expect(await readLiveDuplicateFold(db, original.shortcode)).toBe(
      input.reconcileId,
    );
  });

  it("replays an older closed receipt with no stored destination without booking the charge", async () => {
    const { db, actor } = ctx;
    const { original, charge, input, allocations } = await joinedFixture();
    await withMoneyLock(db, async (tx) => {
      const { shortcode, ...receipt } = (await joinedCharge(tx, original.id))!;
      await deleteExpensesWithPurchaseEffects(tx, [shortcode], actor);
      await commitSettlementAllocations(
        tx,
        [{ transactionId: charge.id, next: [] }],
        actor,
      );
      await repositoryQueries(tx)
        .insert(decision)
        .values([
          { ...decisionActor(actor), ...keptApart(charge.id, original.id) },
          {
            ...decisionActor(actor),
            channel: "assignment",
            kind: "none",
            subject: `purchase:${original.id}`,
            field: DUPLICATE_FOLD_FIELD,
            slot: `${DUPLICATE_FOLD_FIELD}:${input.reconcileId}`,
            value: { ...receipt, reconcileId: input.reconcileId },
          },
        ]);
    });
    await expect(undoDuplicateFold(db, input, actor)).resolves.toEqual({
      purchaseId: original.shortcode,
      restoredPurchaseIds: [],
      replayed: true,
    });
    expect(await allocations()).toEqual([]);
    expect(await liveExpenseCents(db, original.id)).toEqual([]);
  });

  it.each(["field", "reconcile ID"])(
    "refuses a joined receipt with the wrong %s",
    async (mismatch) => {
      const { db, actor } = ctx;
      const { original, input, allocations } = await joinedFixture();
      await withMoneyLock(db, async (tx) => {
        const { shortcode: _shortcode, ...receipt } = (await joinedCharge(
          tx,
          original.id,
        ))!;
        await repositoryQueries(tx)
          .insert(decision)
          .values({
            ...decisionActor(actor),
            channel: "assignment",
            kind: "set",
            subject: `purchase:${original.id}`,
            field:
              mismatch === "field" ? "differentField" : DUPLICATE_FOLD_FIELD,
            slot: `${DUPLICATE_FOLD_FIELD}:${input.reconcileId}`,
            value: {
              ...receipt,
              reconcileId:
                mismatch === "reconcile ID"
                  ? crypto.randomUUID()
                  : input.reconcileId,
            },
          });
      });
      await expect(
        withMoneyLock(db, (tx) =>
          prepareDuplicateFoldSeparation(tx, original.id, input),
        ),
      ).rejects.toMatchObject({ reason: "RECORD_WORK_STALE" });
      await expect(undoDuplicateFold(db, input, actor)).rejects.toMatchObject({
        reason: "RECORD_WORK_STALE",
      });
      expect(await allocations()).toEqual([{ purchaseId: original.id }]);
      expect(await liveExpenseCents(db, original.id)).toEqual([4200]);
    },
  );
});
