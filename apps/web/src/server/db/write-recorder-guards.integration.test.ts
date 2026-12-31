import { entityRoster } from "@cubby/schemas/entity-roster";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { eq, sql } from "drizzle-orm";
import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { convergeFinanceDuplicatesPage } from "~/domains/financial-transaction/server/operations/converge-finance-duplicates";
import { seedBankTransaction } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import { mergeFinancialTransactionsCore } from "~/domains/financial-transaction/server/repo/merge-financial-transactions";
import { createPurchaseEventRecords } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { mergeTwinFinancialTransactions } from "~/domains/financial-transaction/server/repo/reconcile-bank-transaction";
import { mergeVendors } from "~/domains/vendor/server/repo/vendor";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { expense, financialTransaction, vendor } from "~/server/db/schema";
import { getAuditLog } from "~/server/generic/audit-log/repo/audit-log-read";
import {
  runLatestUndoableMerge,
  runUndoMerge,
} from "~/server/generic/merge/operations/merge-undo.server";

describe("write recorder: undo guards, refusals, concurrency, sweeps, audit privacy, and capabilities", () => {
  const ctx = withTestDb();

  it("links mergeReceiptId on survivor mergedFrom audit entry without exposing row images", async () => {
    const keeper = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Audit Keeper",
    });
    const loser = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Audit Loser",
    });

    await mergeVendors(
      ctx.db,
      { keepId: keeper.output.id, mergeIds: [loser.output.id] },
      ctx.actor,
    );

    const inspection = await runLatestUndoableMerge(ctx.db, {
      id: keeper.output.id,
    });
    expect(inspection.status).toBe("undoable");
    const receiptId =
      inspection.status === "undoable" ? inspection.receiptId : "";

    const audit = await getAuditLog(ctx.db, {
      entityKind: "vendor",
      entityId: keeper.entityId,
      limit: 20,
    });
    const mergeEntry = audit.entries.find(
      (entry) => entry.changes && "mergedFrom" in entry.changes,
    );
    expect(mergeEntry).toBeDefined();
    expect(mergeEntry?.changes?.mergeReceiptId).toEqual({
      from: null,
      to: receiptId,
    });
    // Row images live privately in WriteReceiptEntry and never appear in ordinary audit reads.
    const serialized = JSON.stringify(audit);
    expect(serialized).not.toContain("WriteReceiptEntry");
    expect(serialized).not.toContain('"before"');
    expect(serialized).not.toContain('"after"');
  });

  it("refuses undo after editing a surviving Expense line and names the edited record", async () => {
    const account = await createRepoEntity(ctx, "financialAccount", {
      name: "Synthetic Line Edit Card",
      identity: { kind: "credit_card", network: "visa" },
      cardNumbers: [],
    });
    const store = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Line Edit Store",
    });
    const itemized = await createRepoEntity(ctx, "purchase", {
      vendorId: store.output.id,
      date: "2026-08-10",
      statedTotal: 30,
      orderId: "EDIT-LINE-1",
    });
    const survivingLine = await createRepoEntity(ctx, "expense", {
      purchaseId: itemized.output.id,
      name: "Synthetic surviving line",
      cost: 30,
      date: "2026-08-10",
      trade: "other",
      lineKind: "principal",
      lineBasis: "item_line",
    });
    const bankOnly = await createRepoEntity(ctx, "purchase", {
      vendorId: store.output.id,
      date: "2026-08-11",
      statedTotal: 30,
    });
    const keeperTx = await seedBankTransaction(ctx.db, {
      accountId: account.entityId,
      kind: "purchase",
      status: "posted",
      transactionDate: "2026-08-10",
      postedDate: "2026-08-11",
      amount: 3000n,
      merchant: "Synthetic Line Edit Store",
    });
    const loserTx = await seedBankTransaction(ctx.db, {
      accountId: account.entityId,
      kind: "purchase",
      status: "pending",
      transactionDate: "2026-08-10",
      amount: 3000n,
      merchant: "Synthetic Line Edit Store",
    });
    await createPurchaseEventRecords(ctx.db, "expense", [
      {
        purchaseId: bankOnly.entityId,
        name: "Synthetic bank lump",
        cost: 3000n,
        date: "2026-08-11",
        costType: "materials",
        trade: "other",
        lineKind: "principal",
        lineBasis: "allocation",
        bookingTransactionCode: loserTx.shortcode,
      },
    ]);
    await createPurchaseEventRecords(ctx.db, "FinancialTransactionAllocation", [
      {
        purchaseId: itemized.entityId,
        transactionId: keeperTx.id,
        amountMinor: 3000n,
      },
      {
        purchaseId: bankOnly.entityId,
        transactionId: loserTx.id,
        amountMinor: 3000n,
      },
    ]);

    await mergeFinancialTransactionsCore(
      ctx.db,
      {
        keepId: parseShortcodeFor("financialTransaction", keeperTx.shortcode),
        mergeIds: [
          parseShortcodeFor("financialTransaction", loserTx.shortcode),
        ],
      },
      ctx.actor,
    );

    const beforeEdit = await runLatestUndoableMerge(ctx.db, {
      id: keeperTx.shortcode,
    });
    expect(beforeEdit.status).toBe("undoable");
    const receiptId =
      beforeEdit.status === "undoable" ? beforeEdit.receiptId : "";

    // Edit an untouched surviving Expense line on the folded Purchase!
    await getDb(ctx.db)
      .update(expense)
      .set({ cost: 3500n })
      .where(eq(expense.id, survivingLine.entityId));

    const blocked = await runLatestUndoableMerge(ctx.db, {
      id: keeperTx.shortcode,
    });
    expect(blocked.status).toBe("blocked");
    if (blocked.status !== "blocked") throw new Error("Expected blocked");
    expect(
      blocked.changedRecords.some((r) =>
        r.record.includes(survivingLine.output.id),
      ),
    ).toBe(true);

    const refused = await runUndoMerge(
      ctx.db,
      { id: keeperTx.shortcode, receiptId },
      ctx.actor,
    );
    expect(refused.status).toBe("refused");
    if (refused.status !== "refused") throw new Error("Expected refused");
    expect(refused.reason).not.toContain(survivingLine.output.id);
    expect(refused.reason).not.toContain("Expense");
    expect(
      refused.changedRecords.some(
        (r) =>
          r.entity === "expense" &&
          r.id === survivingLine.output.id &&
          r.label === "Synthetic surviving line" &&
          r.detail.length > 0,
      ),
    ).toBe(true);
  });

  it("refuses undo after adding a new row referencing the survivor and names it", async () => {
    const keeper = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Ref Digest Keeper",
    });
    const loser = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Ref Digest Loser",
    });

    await mergeVendors(
      ctx.db,
      { keepId: keeper.output.id, mergeIds: [loser.output.id] },
      ctx.actor,
    );

    const beforeAdd = await runLatestUndoableMerge(ctx.db, {
      id: keeper.output.id,
    });
    expect(beforeAdd.status).toBe("undoable");
    const receiptId =
      beforeAdd.status === "undoable" ? beforeAdd.receiptId : "";

    // Add a brand-new Purchase referencing the surviving Vendor.
    const addedPurchase = await createRepoEntity(ctx, "purchase", {
      vendorId: keeper.output.id,
      date: "2026-08-20",
      orderId: "SYN-POST-MERGE-ADD",
    });

    const blocked = await runLatestUndoableMerge(ctx.db, {
      id: keeper.output.id,
    });
    expect(blocked.status).toBe("blocked");
    if (blocked.status !== "blocked") throw new Error("Expected blocked");
    expect(
      blocked.changedRecords.some(
        (r) =>
          r.reason === "reference_added" &&
          r.record.includes(addedPurchase.output.id),
      ),
    ).toBe(true);

    const refused = await runUndoMerge(
      ctx.db,
      { id: keeper.output.id, receiptId },
      ctx.actor,
    );
    expect(refused.status).toBe("refused");
    if (refused.status !== "refused") throw new Error("Expected refused");
    expect(refused.reason).not.toContain(addedPurchase.output.id);
    expect(refused.reason).not.toContain("Purchase");
    expect(
      refused.changedRecords.some(
        (r) =>
          r.reason === "reference_added" &&
          r.entity === "purchase" &&
          r.id === addedPurchase.output.id &&
          r.detail === "Added after this merge",
      ),
    ).toBe(true);
  });

  it("refuses undo of an earlier merge after a later merge into the same survivor, then allows it once the later merge is undone", async () => {
    const v1 = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Chain V1",
    });
    const v2 = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Chain V2",
    });
    const v3 = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Chain V3",
    });

    await mergeVendors(
      ctx.db,
      { keepId: v1.output.id, mergeIds: [v2.output.id] },
      ctx.actor,
    );
    const firstCheck = await runLatestUndoableMerge(ctx.db, {
      id: v1.output.id,
    });
    expect(firstCheck.status).toBe("undoable");
    const receipt1 =
      firstCheck.status === "undoable" ? firstCheck.receiptId : "";

    await mergeVendors(
      ctx.db,
      { keepId: v1.output.id, mergeIds: [v3.output.id] },
      ctx.actor,
    );
    const secondCheck = await runLatestUndoableMerge(ctx.db, {
      id: v1.output.id,
    });
    expect(secondCheck.status).toBe("undoable");
    const receipt2 =
      secondCheck.status === "undoable" ? secondCheck.receiptId : "";
    expect(receipt2).not.toBe(receipt1);

    // Undoing receipt1 MUST be refused while receipt2 is still live, naming receipt2!
    const refused1 = await runUndoMerge(
      ctx.db,
      { id: v1.output.id, receiptId: receipt1 },
      ctx.actor,
    );
    expect(refused1.status).toBe("refused");
    if (refused1.status !== "refused") throw new Error("Expected refused");
    expect(
      refused1.changedRecords.some(
        (r) =>
          r.reason === "later_live_receipt" && r.blockingReceiptId === receipt2,
      ),
    ).toBe(true);

    // Undo receipt2 first.
    const undone2 = await runUndoMerge(
      ctx.db,
      { id: v1.output.id, receiptId: receipt2 },
      ctx.actor,
    );
    expect(undone2.status).toBe("undone");

    // Now undoing receipt1 MUST succeed and restore v2!
    const undone1 = await runUndoMerge(
      ctx.db,
      { id: v1.output.id, receiptId: receipt1 },
      ctx.actor,
    );
    expect(undone1.status).toBe("undone");

    const liveVendors = await getDb(ctx.db)
      .select({ id: vendor.id, deletedAt: vendor.deletedAt })
      .from(vendor)
      .where(
        sql`${vendor.id} IN (${v1.entityId}::uuid, ${v2.entityId}::uuid, ${v3.entityId}::uuid)`,
      );
    expect(liveVendors.every((row) => row.deletedAt === null)).toBe(true);
  });

  it("handles idempotent replay and two concurrent undo callers safely", async () => {
    const keeper = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Race Keeper",
    });
    const loser = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Race Loser",
    });

    await mergeVendors(
      ctx.db,
      { keepId: keeper.output.id, mergeIds: [loser.output.id] },
      ctx.actor,
    );
    const inspection = await runLatestUndoableMerge(ctx.db, {
      id: keeper.output.id,
    });
    expect(inspection.status).toBe("undoable");
    const receiptId =
      inspection.status === "undoable" ? inspection.receiptId : "";

    // Two people undoing concurrently: one restores, the other replays idempotently.
    const [a, b] = await Promise.all([
      runUndoMerge(ctx.db, { id: keeper.output.id, receiptId }, ctx.actor),
      runUndoMerge(ctx.db, { id: keeper.output.id, receiptId }, ctx.actor),
    ]);
    expect(a.status).toBe("undone");
    expect(b.status).toBe("undone");
    if (a.status !== "undone" || b.status !== "undone") {
      throw new Error("Expected both concurrent undos to resolve undone");
    }
    expect(
      [a.alreadyUndone, b.alreadyUndone].sort((x, y) => Number(x) - Number(y)),
    ).toEqual([false, true]);

    // Sequential third replay also returns `alreadyUndone: true`.
    const third = await runUndoMerge(
      ctx.db,
      { id: keeper.output.id, receiptId },
      ctx.actor,
    );
    expect(third.status).toBe("undone");
    if (third.status !== "undone") throw new Error("Expected undone");
    expect(third.alreadyUndone).toBe(true);

    const afterCheck = await runLatestUndoableMerge(ctx.db, {
      id: keeper.output.id,
    });
    expect(afterCheck.status).toBe("already_undone");
  });

  it("leaves no receipt when a merge fails halfway through", async () => {
    const keeper = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Halfway Keeper",
    });
    const loser = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Halfway Loser",
    });
    // Shared orderId without `orderChoices` causes `mergeVendors` to throw mid-tx!
    await createRepoEntity(ctx, "purchase", {
      vendorId: keeper.output.id,
      date: "2026-08-10",
      orderId: "SYN-COLLIDE-1",
    });
    await createRepoEntity(ctx, "purchase", {
      vendorId: loser.output.id,
      date: "2026-08-10",
      orderId: "SYN-COLLIDE-1",
    });

    await expect(
      mergeVendors(
        ctx.db,
        { keepId: keeper.output.id, mergeIds: [loser.output.id] },
        ctx.actor,
      ),
    ).rejects.toThrow(/orderChoices|shared orders/i);

    const { rows } = await getDb(ctx.db).execute<{ n: string }>(
      sql`SELECT count(*)::text AS n FROM "WriteReceipt"`,
    );
    expect(Number(rows[0]?.n)).toBe(0);

    const inspection = await runLatestUndoableMerge(ctx.db, {
      id: keeper.output.id,
    });
    expect(inspection.status).toBe("none");
  });

  it("prevents sweeps and re-merges from re-merging an undone pair via appended distinct decisions", async () => {
    // 1. Twin financial-transaction sweep test
    const account = await createRepoEntity(ctx, "financialAccount", {
      name: "Synthetic Sweep Distinct Card",
      identity: { kind: "credit_card", network: "visa" },
      cardNumbers: [],
    });
    const txA = await seedBankTransaction(ctx.db, {
      accountId: account.entityId,
      kind: "purchase",
      status: "posted",
      transactionDate: "2026-08-10",
      postedDate: "2026-08-11",
      amount: 1999n,
      merchant: "Synthetic Twin Sweep Coffee",
    });
    const txB = await seedBankTransaction(ctx.db, {
      accountId: account.entityId,
      kind: "purchase",
      status: "pending",
      transactionDate: "2026-08-10",
      amount: 1999n,
      merchant: "Synthetic Twin Sweep Coffee",
    });

    await mergeTwinFinancialTransactions(ctx.db, txA.id, txB.id, ctx.actor);
    const txCheck = await runLatestUndoableMerge(ctx.db, {
      id: txA.shortcode,
    });
    expect(txCheck.status).toBe("undoable");
    const txUndo = await runUndoMerge(
      ctx.db,
      {
        id: txA.shortcode,
        receiptId: txCheck.status === "undoable" ? txCheck.receiptId : "",
      },
      ctx.actor,
    );
    expect(txUndo.status).toBe("undone");

    // Running the duplicate-convergence sweep MUST NOT re-merge the undone pair!
    const sweepResult = await convergeFinanceDuplicatesPage(ctx.db);
    expect(sweepResult.merged).toBe(0);

    const liveTxs = await getDb(ctx.db)
      .select({
        id: financialTransaction.id,
        deletedAt: financialTransaction.deletedAt,
      })
      .from(financialTransaction)
      .where(
        sql`${financialTransaction.id} IN (${txA.id}::uuid, ${txB.id}::uuid)`,
      );
    expect(liveTxs).toHaveLength(2);
    expect(liveTxs.every((r) => r.deletedAt === null)).toBe(true);

    // 2. Vendor distinct guard test
    const vKeep = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Distinct Vendor A",
    });
    const vLose = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Distinct Vendor B",
    });
    await mergeVendors(
      ctx.db,
      { keepId: vKeep.output.id, mergeIds: [vLose.output.id] },
      ctx.actor,
    );
    const vCheck = await runLatestUndoableMerge(ctx.db, {
      id: vKeep.output.id,
    });
    expect(vCheck.status).toBe("undoable");
    await runUndoMerge(
      ctx.db,
      {
        id: vKeep.output.id,
        receiptId: vCheck.status === "undoable" ? vCheck.receiptId : "",
      },
      ctx.actor,
    );
    // Attempting to re-merge the undone Vendor pair is blocked by `distinct`!
    await expect(
      mergeVendors(
        ctx.db,
        { keepId: vKeep.output.id, mergeIds: [vLose.output.id] },
        ctx.actor,
      ),
    ).rejects.toThrow(/distinct/i);
  });

  it("reports undo unavailable for non-receipt merge types (ingredients) from the declared capability", async () => {
    expect(entityRoster.ingredient.merge).toBe(true);
    expect(entityRoster.ingredient.mergeUndo).toBe(false);

    const ing = await insertWithShortcode(ctx.db, "ingredient", {
      name: "Synthetic Flour",
    });

    const latest = await runLatestUndoableMerge(ctx.db, {
      id: ing.shortcode,
    });
    expect(latest.status).toBe("unavailable");
    expect(latest.entity).toBe("ingredient");

    const undo = await runUndoMerge(
      ctx.db,
      { id: ing.shortcode, receiptId: crypto.randomUUID() },
      ctx.actor,
    );
    expect(undo.status).toBe("unavailable");
    expect(undo.entity).toBe("ingredient");
  });
});
