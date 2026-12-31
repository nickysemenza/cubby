import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { eq, sql } from "drizzle-orm";
import { createRepoEntity } from "tooling/factories/repo";
import { insertSettlementTransaction } from "tooling/test/settlement-fixtures";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { seedBankTransaction } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import { mergeFinancialTransactionsCore } from "~/domains/financial-transaction/server/repo/merge-financial-transactions";
import { createPurchaseEventRecords } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { mergeTwinFinancialTransactions } from "~/domains/financial-transaction/server/repo/reconcile-bank-transaction";
import { memberImportWorld } from "~/domains/purchase-import/server/operations/order-import.fixtures";
import { findOrCreateVendor } from "~/domains/vendor/server/repo/vendor";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import {
  exchangeRate,
  expense,
  needsYouQuestion,
  purchase,
  vendor,
} from "~/server/db/schema";
import { undoWriteReceipt, withWriteReceipt } from "~/server/db/write-recorder";
import {
  runLatestUndoableMerge,
  runUndoMerge,
} from "~/server/generic/merge/operations/merge-undo.server";
import {
  diffDatabaseSnapshots,
  refreshOracleReadSnapshots,
  runWiredMergeAndUndo,
  snapshotAllPublicTables,
} from "~/server/generic/merge/operations/write-recorder-oracle.fixtures";

describe("write recorder: wired financial-transaction merges, FX escape closure, and section receipts", () => {
  const ctx = withTestDb();

  it("restores mergeTwinFinancialTransactions with allocations, expenses, and NeedsYou dismissal", async () => {
    const account = await createRepoEntity(ctx, "financialAccount", {
      name: "Synthetic Twin Card",
      identity: { kind: "credit_card", network: "visa" },
      cardNumbers: [],
    });
    const vendorRow = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Twin Merchant",
    });
    const pur = await createRepoEntity(ctx, "purchase", {
      vendorId: vendorRow.output.id,
      date: "2026-08-10",
      statedTotal: 25,
    });

    const keeperTx = await seedBankTransaction(ctx.db, {
      accountId: account.entityId,
      kind: "purchase",
      status: "posted",
      transactionDate: "2026-08-10",
      postedDate: "2026-08-11",
      amount: 2500n,
      merchant: "Synthetic Twin Merchant",
    });
    const loserTx = await seedBankTransaction(ctx.db, {
      accountId: account.entityId,
      kind: "purchase",
      status: "pending",
      transactionDate: "2026-08-10",
      amount: 2500n,
      merchant: "Synthetic Twin Merchant",
    });
    await createPurchaseEventRecords(ctx.db, "expense", [
      {
        purchaseId: pur.entityId,
        name: "Synthetic twin expense",
        cost: 2500n,
        date: "2026-08-10",
        costType: "materials",
        trade: "other",
        lineKind: "principal",
        lineBasis: "allocation",
        bookingTransactionCode: loserTx.shortcode,
      },
    ]);
    await createPurchaseEventRecords(ctx.db, "FinancialTransactionAllocation", [
      {
        purchaseId: pur.entityId,
        transactionId: loserTx.id,
        amountMinor: 2500n,
      },
    ]);
    await getDb(ctx.db)
      .insert(needsYouQuestion)
      .values({
        kind: "duplicate_or_conflict",
        status: "open",
        dedupeKey: `synthetic:twin-ny:${loserTx.id}`,
        clusterKey: `synthetic:twin-ny:${loserTx.id}`,
        prompt: "Synthetic duplicate charge",
        primaryEntity: "financialTransaction",
        primaryEntityId: loserTx.id,
        primaryShortcode: loserTx.shortcode,
        actions: [],
      });

    const report = await runWiredMergeAndUndo(
      ctx.db,
      { survivorCode: keeperTx.shortcode, actor: ctx.actor },
      () =>
        mergeTwinFinancialTransactions(
          ctx.db,
          keeperTx.id,
          loserTx.id,
          ctx.actor,
        ),
    );

    expect(report.mergeResult.repointedAllocations).toBe(1);
    expect(report.mergeResult.repointedExpenses).toBe(1);
    expect(report.diff.unexplained).toEqual([]);
    expect(report.entityKindCountDiff).toEqual({});
  });

  it("closes the FX escape: snaps foreign-currency Purchase inside mergeTwinFinancialTransactions and restores it cleanly on undo", async () => {
    await getDb(ctx.db).insert(exchangeRate).values({
      baseCurrency: "EUR",
      quoteCurrency: "USD",
      rateDate: "2026-08-10",
      rate: 1.1,
      source: "frankfurter",
    });
    const world = await memberImportWorld(ctx.db, ctx.actor);
    const account = await insertWithShortcode(ctx.db, "financialAccount", {
      name: "Synthetic FX Card",
      identity: { kind: "credit_card", network: "visa" },
      ledgerPartyId: world.party.id,
      cardNumbers: [],
      sourceAliases: [],
      notes: null,
    });
    const store = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Euro Merchant",
    });
    const [foreignPurchase] = await createPurchaseEventRecords(
      ctx.db,
      "purchase",
      [
        {
          vendorId: store.entityId,
          date: "2026-08-10",
          orderId: "EUR-TWIN-1",
          statedTotal: 11000n,
          sourceCurrency: "EUR",
          sourceStatedTotalMinor: 10000,
          fxStatus: "estimated",
          fxRate: 1.1,
          fxRateDate: "2026-08-10",
        },
      ],
    );
    const [foreignExpense] = await createPurchaseEventRecords(
      ctx.db,
      "expense",
      [
        {
          purchaseId: foreignPurchase!.id,
          name: "Synthetic euro item",
          cost: 11000n,
          sourceCurrency: "EUR",
          sourceCostMinor: 10000,
          date: "2026-08-10",
          costType: "materials",
          trade: "other",
          lineKind: "principal",
          lineBasis: "item_line",
        },
      ],
    );
    // Keeper is pending and holds the allocation; loser is posted at $115 ->
    // merging promotes keeper to posted and triggers FX snap to `settled` ($115)
    // INSIDE the merge transaction!
    const keeperTx = await seedBankTransaction(ctx.db, {
      accountId: account.id,
      kind: "purchase",
      status: "pending",
      transactionDate: "2026-08-10",
      amount: 11500n,
      merchant: "Synthetic Euro Merchant",
    });
    await insertSettlementTransaction(ctx.db, {
      accountId: account.id,
      purchaseId: foreignPurchase!.id,
      kind: "purchase",
      status: "pending",
      amount: 115,
      transactionDate: "2026-08-10",
      // Use direct allocation to keeperTx below instead of duplicate tx
    }).catch(() => undefined);
    // Clean up extra seed if created; wire exact allocation onto keeperTx.
    await getDb(ctx.db).execute(
      sql`DELETE FROM "FinancialTransactionAllocation" WHERE "purchaseId" = ${foreignPurchase!.id}::uuid`,
    );
    await createPurchaseEventRecords(ctx.db, "FinancialTransactionAllocation", [
      {
        purchaseId: foreignPurchase!.id,
        transactionId: keeperTx.id,
        amountMinor: 11500n,
      },
    ]);
    const loserTx = await seedBankTransaction(ctx.db, {
      accountId: account.id,
      kind: "purchase",
      status: "posted",
      transactionDate: "2026-08-10",
      postedDate: "2026-08-11",
      amount: 11500n,
      merchant: "Synthetic Euro Merchant",
    });

    await refreshOracleReadSnapshots(ctx.db);
    const before = await snapshotAllPublicTables(ctx.db);
    await mergeTwinFinancialTransactions(
      ctx.db,
      keeperTx.id,
      loserTx.id,
      ctx.actor,
    );

    // FX snap MUST have run inside the merge transaction!
    const [snappedPurchase] = await getDb(ctx.db)
      .select({
        fxStatus: purchase.fxStatus,
        statedTotal: purchase.statedTotal,
      })
      .from(purchase)
      .where(eq(purchase.id, foreignPurchase!.id));
    expect(snappedPurchase?.fxStatus).toBe("settled");
    expect(snappedPurchase?.statedTotal).toBe(11500n);

    const [snappedExpense] = await getDb(ctx.db)
      .select({ cost: expense.cost })
      .from(expense)
      .where(eq(expense.id, foreignExpense!.id));
    expect(snappedExpense?.cost).toBe(11500n);

    const inspection = await runLatestUndoableMerge(ctx.db, {
      id: keeperTx.shortcode,
    });
    expect(inspection.status).toBe("undoable");
    const undone = await runUndoMerge(
      ctx.db,
      {
        id: keeperTx.shortcode,
        receiptId: inspection.status === "undoable" ? inspection.receiptId : "",
      },
      ctx.actor,
    );
    expect(undone.status).toBe("undone");

    // FX figures restored cleanly to pre-merge estimated $110!
    const [restoredPurchase] = await getDb(ctx.db)
      .select({
        fxStatus: purchase.fxStatus,
        statedTotal: purchase.statedTotal,
      })
      .from(purchase)
      .where(eq(purchase.id, foreignPurchase!.id));
    expect(restoredPurchase?.fxStatus).toBe("estimated");
    expect(restoredPurchase?.statedTotal).toBe(11000n);

    await refreshOracleReadSnapshots(ctx.db);
    const after = await snapshotAllPublicTables(ctx.db);
    const diff = diffDatabaseSnapshots(before, after, {
      expectedUndonePairs: [
        {
          entityKind: "financialTransaction",
          survivorId: keeperTx.id,
          donorId: loserTx.id,
        },
      ],
    });
    expect(diff.unexplained).toEqual([]);
  });

  it("restores mergeFinancialTransactionsCore with nested Purchase fold", async () => {
    const account = await createRepoEntity(ctx, "financialAccount", {
      name: "Synthetic Core Card",
      identity: { kind: "credit_card", network: "visa" },
      cardNumbers: [],
    });
    const vendorId = await findOrCreateVendor(ctx.db, "Synthetic Core Store");
    const [vRow] = await getDb(ctx.db)
      .select({ shortcode: vendor.shortcode })
      .from(vendor)
      .where(eq(vendor.id, vendorId));
    const vendorCode = parseShortcodeFor("vendor", vRow!.shortcode);

    const itemized = await createRepoEntity(ctx, "purchase", {
      vendorId: vendorCode,
      date: "2026-08-10",
      statedTotal: 30,
      orderId: "CORE-ORD-1",
    });
    await createRepoEntity(ctx, "expense", {
      purchaseId: itemized.output.id,
      name: "Synthetic real item",
      cost: 30,
      date: "2026-08-10",
      trade: "other",
      lineKind: "principal",
      lineBasis: "item_line",
    });
    const bankOnly = await createRepoEntity(ctx, "purchase", {
      vendorId: vendorCode,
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
      merchant: "Synthetic Core Store",
    });
    const loserTx = await seedBankTransaction(ctx.db, {
      accountId: account.entityId,
      kind: "purchase",
      status: "pending",
      transactionDate: "2026-08-10",
      amount: 3000n,
      merchant: "Synthetic Core Store",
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

    const report = await runWiredMergeAndUndo(
      ctx.db,
      { survivorCode: keeperTx.shortcode, actor: ctx.actor },
      () =>
        mergeFinancialTransactionsCore(
          ctx.db,
          {
            keepId: parseShortcodeFor(
              "financialTransaction",
              keeperTx.shortcode,
            ),
            mergeIds: [
              parseShortcodeFor("financialTransaction", loserTx.shortcode),
            ],
          },
          ctx.actor,
        ),
    );

    expect(report.mergeResult.mergeSummary.foldedPurchases).toHaveLength(1);
    expect(report.diff.unexplained).toEqual([]);
    expect(report.entityKindCountDiff).toEqual({});
  });

  it("restores mergeFinancialTransactionsCore with LedgerTransfer partial-unique evidence repoint", async () => {
    const partyA = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic Sender Party",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const partyB = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic Receiver Party",
      kind: "member",
    });
    const accountA = await createRepoEntity(ctx, "financialAccount", {
      name: "Synthetic Checking",
      identity: { kind: "bank_account", accountType: "checking" },
      ledgerPartyId: partyA.shortcode,
      cardNumbers: [],
    });
    const transfer = await insertWithShortcode(ctx.db, "ledgerTransfer", {
      fromPartyId: partyA.id,
      toPartyId: partyB.id,
      amount: 5000n,
      date: "2026-08-10",
    });
    const keeperTx = await seedBankTransaction(ctx.db, {
      accountId: accountA.entityId,
      kind: "account_transfer",
      status: "posted",
      transactionDate: "2026-08-10",
      postedDate: "2026-08-11",
      amount: 5000n,
      merchant: "Synthetic Transfer",
    });
    const loserTx = await seedBankTransaction(ctx.db, {
      accountId: accountA.entityId,
      kind: "account_transfer",
      status: "pending",
      transactionDate: "2026-08-10",
      amount: 5000n,
      merchant: "Synthetic Transfer",
      ledgerTransferId: transfer.id,
    });

    const report = await runWiredMergeAndUndo(
      ctx.db,
      { survivorCode: keeperTx.shortcode, actor: ctx.actor },
      () =>
        mergeFinancialTransactionsCore(
          ctx.db,
          {
            keepId: parseShortcodeFor(
              "financialTransaction",
              keeperTx.shortcode,
            ),
            mergeIds: [
              parseShortcodeFor("financialTransaction", loserTx.shortcode),
            ],
          },
          ctx.actor,
        ),
    );

    expect(report.mergeResult.mergeSummary.repointedTransfers).toBe(1);
    expect(report.diff.unexplained).toEqual([]);
    expect(report.entityKindCountDiff).toEqual({});
  });

  it("opens a named inner section receipt so undoing an inner fold preserves outer import writes", async () => {
    const storeA = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Section Outer Vendor",
    });
    const storeB = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Section Fold Target",
    });

    let innerReceiptId = "";
    await withTransactionDatabase(ctx.db, async (txDb) => {
      await withWriteReceipt(txDb, async () => {
        // Outer import write
        await getDb(txDb)
          .update(vendor)
          .set({ website: "https://outer-import.example" })
          .where(eq(vendor.id, storeA.entityId));

        // Named inner section records ONLY the fold write!
        const inner = await withWriteReceipt(
          txDb,
          { section: "fold-inside-import" },
          async () => {
            await getDb(txDb)
              .update(vendor)
              .set({ website: "https://inner-fold.example" })
              .where(eq(vendor.id, storeB.entityId));
          },
        );
        innerReceiptId = inner.receiptId;
      });
    });

    // Undo ONLY the inner section receipt.
    const undone = await undoWriteReceipt(ctx.db, innerReceiptId, ctx.actor);
    expect(undone.alreadyUndone).toBe(false);

    const [afterA] = await getDb(ctx.db)
      .select({ website: vendor.website })
      .from(vendor)
      .where(eq(vendor.id, storeA.entityId));
    const [afterB] = await getDb(ctx.db)
      .select({ website: vendor.website })
      .from(vendor)
      .where(eq(vendor.id, storeB.entityId));

    // Outer import write stayed intact; inner fold write was reversed!
    expect(afterA?.website).toBe("https://outer-import.example");
    expect(afterB?.website).toBeNull();
  });
});
