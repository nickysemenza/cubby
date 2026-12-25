import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { recordSourceTransactionRecordsInput } from "@cubby/schemas/source-transaction-record";
import { statementDecisionInput } from "@cubby/schemas/statement-decision";
import { and, eq } from "drizzle-orm";
import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { createBankTransactions } from "~/domains/financial-transaction/server/repo/bank-mutations";
import { updateFinancialTransactions } from "~/domains/financial-transaction/server/repo/financial-transaction";
import { mergeFinancialTransactionsCore } from "~/domains/financial-transaction/server/repo/merge-financial-transactions";
import { reconcileBankTransaction } from "~/domains/financial-transaction/server/repo/reconcile-bank-transaction";
import { createLedgerTransfer } from "~/domains/ledger-transfer/server/repo/ledger-transfer";
import { reconcilePurchaseOrder } from "~/domains/purchase-money/server/repo/reconcile-purchase-order";
import { merchantVendorInferenceFor } from "~/domains/vendor/server/repo/merchant-vendor-inference";
import { getDb, withTransaction } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { withMoneyLock } from "~/server/db/money-lock";
import {
  expense,
  expenseAttribution,
  financialTransaction,
  financialTransactionAllocation,
  purchase,
  run as runTable,
  sourceTransactionRecord,
} from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";
import { deleteThroughKernel } from "~/server/testing/entity-kernel";
import { BACKGROUND_JOB_MESSAGE_VERSION } from "~/server/worker/background-jobs";

import { executeDrainStatementHistoryPage } from "../service/drain-statement-history";
import { resolveSourceIdentity } from "./source-identity-resolution";
import { updateSourceObservationJudgments } from "./source-occurrence";
import { recordSourceTransactionRecords } from "./source-transaction-record";
import { listSourceTransactionRecords } from "./source-transaction-record.fixtures";
import { decideStatement } from "./statement-decisions";
import { acceptStatementHistory, emptyBookingTally } from "./statement-history";
import { createDrainRun, DRAIN_KIND } from "./statement-history-drain-run";

describe("finance.apply (decideStatement) explicit booking.purchaseId & booking fields", () => {
  const ctx = withTestDb();

  async function seedBasics() {
    const memberA = await createRepoEntity(ctx, "ledgerParty", {
      name: "Synthetic Member Alpha",
      kind: "member",
    });
    const memberB = await createRepoEntity(ctx, "ledgerParty", {
      name: "Synthetic Member Beta",
      kind: "member",
    });
    const cardA = await createRepoEntity(ctx, "financialAccount", {
      name: "Synthetic Card Alpha",
      ledgerPartyId: memberA.output.id,
      identity: { kind: "credit_card", network: "visa" },
      sourceAliases: [
        {
          source: "monarch",
          alias: "Synthetic Card Alpha (...1111)",
          externalAccountId: "syn-mon-acct-a",
        },
      ],
    });
    const cardB = await createRepoEntity(ctx, "financialAccount", {
      name: "Synthetic Card Beta",
      ledgerPartyId: memberB.output.id,
      identity: { kind: "credit_card", network: "mastercard" },
      sourceAliases: [
        {
          source: "monarch",
          alias: "Synthetic Card Beta (...2222)",
          externalAccountId: "syn-mon-acct-b",
        },
      ],
    });
    const vendorRow = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Provisions",
      aliases: ["SYN PROVISIONS"],
    });
    const category = await insertWithShortcode(ctx.db, "spendingCategory", {
      name: "Synthetic Groceries",
    });
    const categoryRow = {
      entityId: category.id,
      output: { id: parseShortcodeFor("spendingCategory", category.shortcode) },
    };
    return { memberA, memberB, cardA, cardB, vendorRow, categoryRow };
  }

  async function recordMonarchRow(params: {
    fingerprint: string;
    providerTransactionId: string;
    providerAccountId?: string;
    accountDescriptor?: string;
    statementDate: string;
    providerAmount: number;
    merchant: string;
    rawDescription: string;
    sourceCategory?: string;
    providerStatus?: "pending" | "posted";
    dateKind?: "posted" | "transaction" | "unknown";
    observedAt?: string;
  }) {
    await recordSourceTransactionRecords(
      ctx.db,
      recordSourceTransactionRecordsInput.parse({
        import: {
          source: "monarch",
          label: `${params.fingerprint}.json`,
          fingerprint: params.fingerprint,
          dateKind: params.dateKind ?? "posted",
          rowCountDeclared: 1,
          observedAt: params.observedAt,
          notes: null,
        },
        rows: [
          {
            rowPosition: 1,
            providerTransactionId: params.providerTransactionId,
            providerAccountId: params.providerAccountId ?? "syn-mon-acct-a",
            accountDescriptor:
              params.accountDescriptor ?? "Synthetic Card Alpha (...1111)",
            statementDate: params.statementDate,
            providerAmount: params.providerAmount,
            merchant: params.merchant,
            rawDescription: params.rawDescription,
            sourceCategory: params.sourceCategory ?? "Groceries",
            providerStatus: params.providerStatus ?? "posted",
            providerNotes: null,
            providerData: {
              transaction: {
                id: params.providerTransactionId,
                account_id: params.providerAccountId ?? "syn-mon-acct-a",
              },
              account: {
                id: params.providerAccountId ?? "syn-mon-acct-a",
              },
            },
          },
        ],
      }),
      ctx.actor,
    );

    const rows = await getDb(ctx.db)
      .select()
      .from(sourceTransactionRecord)
      .where(
        eq(
          sourceTransactionRecord.providerTransactionId,
          params.providerTransactionId,
        ),
      );
    const owner = rows.find((row) => row.id === row.eventId);
    return rows.find((row) => row.id === owner?.currentObservationId) ?? null;
  }

  it("attaches a single charge to an explicit booking.purchaseId without creating a bare Purchase", async () => {
    const { memberA, cardA, vendorRow } = await seedBasics();
    const existingPurchase = await createRepoEntity(ctx, "purchase", {
      vendorId: vendorRow.output.id,
      date: "2026-04-01",
      purchaserOverrideId: memberA.output.id,
      displayLabel: "Synthetic April Order",
      defaultTrade: "other",
    });
    await createRepoEntity(ctx, "expense", {
      purchaseId: existingPurchase.output.id,
      name: "Synthetic Supply Pack",
      cost: 45,
      date: "2026-04-01",
    });

    // Deliberately use a different merchant label and date outside auto-match window
    // so only explicit booking.purchaseId can bind it.
    const obs = await recordMonarchRow({
      fingerprint: "syn-explicit-single",
      providerTransactionId: "mon-explicit-single-1",
      statementDate: "2026-05-15",
      providerAmount: -45,
      merchant: "Unrelated Label LLC",
      rawDescription: "UNRELATED LABEL 999",
    });

    const result = await decideStatement(
      ctx.db,
      ctx.actor,
      statementDecisionInput.parse({
        observationId: obs!.shortcode,
        accountId: cardA.output.id,
        application: {
          action: "book",
          kindOverride: "purchase",
          booking: {
            purchaseId: existingPurchase.output.id,
          },
        },
      }),
    );

    expect(result.status).toBe("applied");
    expect(result.gaps).toEqual([]);
    expect(result.transactionId).toBeTruthy();

    const q = getDb(ctx.db);
    const livePurchases = await q
      .select()
      .from(purchase)
      .where(notDeleted(purchase));
    expect(livePurchases).toHaveLength(1);
    expect(livePurchases[0]!.id).toBe(existingPurchase.entityId);

    const liveExpenses = await q
      .select()
      .from(expense)
      .where(notDeleted(expense));
    expect(liveExpenses).toHaveLength(1);

    const allocs = await q
      .select()
      .from(financialTransactionAllocation)
      .where(notDeleted(financialTransactionAllocation));
    expect(allocs).toHaveLength(1);
    expect(allocs[0]!.purchaseId).toBe(existingPurchase.entityId);
    expect(allocs[0]!.amountMinor).toBe(4_500n);
  });

  it("supports multi-charge settlement (split order + tip) onto an explicit booking.purchaseId", async () => {
    const { memberA, cardA, vendorRow, categoryRow } = await seedBasics();

    // Case A: Purchase already itemized for both order ($80) and tip ($20) = $100.
    const splitPurchase = await createRepoEntity(ctx, "purchase", {
      vendorId: vendorRow.output.id,
      date: "2026-05-01",
      purchaserOverrideId: memberA.output.id,
      displayLabel: "Synthetic Delivery Order",
      defaultTrade: "other",
    });
    await createRepoEntity(ctx, "expense", {
      purchaseId: splitPurchase.output.id,
      name: "Synthetic Meal Items",
      cost: 80,
      date: "2026-05-01",
    });
    await createRepoEntity(ctx, "expense", {
      purchaseId: splitPurchase.output.id,
      name: "Synthetic Delivery Tip",
      cost: 20,
      date: "2026-05-01",
    });

    const charge1 = await recordMonarchRow({
      fingerprint: "syn-split-1",
      providerTransactionId: "mon-split-1",
      statementDate: "2026-05-02",
      providerAmount: -80,
      merchant: "Synthetic Provisions",
      rawDescription: "SYN PROVISIONS ORDER",
    });
    const charge2 = await recordMonarchRow({
      fingerprint: "syn-split-2",
      providerTransactionId: "mon-split-2",
      statementDate: "2026-05-02",
      providerAmount: -20,
      merchant: "Synthetic Provisions",
      rawDescription: "SYN PROVISIONS TIP",
    });

    const res1 = await decideStatement(
      ctx.db,
      ctx.actor,
      statementDecisionInput.parse({
        observationId: charge1!.shortcode,
        accountId: cardA.output.id,
        application: {
          action: "book",
          kindOverride: "purchase",
          booking: { purchaseId: splitPurchase.output.id },
        },
      }),
    );
    const res2 = await decideStatement(
      ctx.db,
      ctx.actor,
      statementDecisionInput.parse({
        observationId: charge2!.shortcode,
        accountId: cardA.output.id,
        application: {
          action: "book",
          kindOverride: "purchase",
          booking: { purchaseId: splitPurchase.output.id },
        },
      }),
    );
    expect(res1).toMatchObject({ status: "applied", gaps: [] });
    expect(res2).toMatchObject({ status: "applied", gaps: [] });

    const q = getDb(ctx.db);
    expect(
      await q.select().from(purchase).where(notDeleted(purchase)),
    ).toHaveLength(1);
    expect(
      await q.select().from(expense).where(notDeleted(expense)),
    ).toHaveLength(2);
    const splitAllocs = await q
      .select()
      .from(financialTransactionAllocation)
      .where(
        and(
          eq(financialTransactionAllocation.purchaseId, splitPurchase.entityId),
          notDeleted(financialTransactionAllocation),
        ),
      );
    expect(splitAllocs).toHaveLength(2);
    expect(splitAllocs.reduce((sum, row) => sum + row.amountMinor, 0n)).toBe(
      10_000n,
    );

    // Case B: An extra post-delivery tip charge ($8) arrives after the Purchase's
    // existing expenses ($100) are already 100% settled. Booking onto the already
    // fully-settled Purchase MUST be refused rather than silently minting spend.
    const extraTip = await recordMonarchRow({
      fingerprint: "syn-split-3",
      providerTransactionId: "mon-split-3",
      statementDate: "2026-05-03",
      providerAmount: -8,
      merchant: "Synthetic Provisions",
      rawDescription: "SYN PROVISIONS EXTRA TIP",
    });
    const refusedExtra = await decideStatement(
      ctx.db,
      ctx.actor,
      statementDecisionInput.parse({
        observationId: extraTip!.shortcode,
        accountId: cardA.output.id,
        application: {
          action: "book",
          kindOverride: "purchase",
          booking: {
            purchaseId: splitPurchase.output.id,
            spendingCategoryId: categoryRow.output.id,
            costType: "services",
          },
        },
      }),
    );
    expect(refusedExtra.status).toBe("waiting");
    expect(refusedExtra.gaps[0]).toContain("no remaining unsettled capacity");
    expect(
      await q.select().from(purchase).where(notDeleted(purchase)),
    ).toHaveLength(1);
    expect(
      await q
        .select()
        .from(expense)
        .where(
          and(
            eq(expense.purchaseId, splitPurchase.entityId),
            notDeleted(expense),
          ),
        ),
    ).toHaveLength(2);
    expect(
      await q
        .select()
        .from(financialTransactionAllocation)
        .where(
          and(
            eq(
              financialTransactionAllocation.purchaseId,
              splitPurchase.entityId,
            ),
            notDeleted(financialTransactionAllocation),
          ),
        ),
    ).toHaveLength(2);

    // Once the extra $8 tip Expense is recorded explicitly on the Purchase,
    // settling the $8 charge links cleanly onto the same Purchase across all 3 legs.
    await createRepoEntity(ctx, "expense", {
      purchaseId: splitPurchase.output.id,
      name: "Synthetic Post-Delivery Tip",
      cost: 8,
      date: "2026-05-03",
      spendingCategoryId: categoryRow.output.id,
      costType: "services",
    });
    const res3 = await decideStatement(
      ctx.db,
      ctx.actor,
      statementDecisionInput.parse({
        observationId: extraTip!.shortcode,
        accountId: cardA.output.id,
        application: {
          action: "book",
          kindOverride: "purchase",
          booking: {
            purchaseId: splitPurchase.output.id,
          },
        },
      }),
    );
    expect(res3).toMatchObject({ status: "applied", gaps: [] });

    expect(
      await q.select().from(purchase).where(notDeleted(purchase)),
    ).toHaveLength(1);
    const expensesAfter = await q
      .select()
      .from(expense)
      .where(
        and(
          eq(expense.purchaseId, splitPurchase.entityId),
          notDeleted(expense),
        ),
      );
    expect(expensesAfter).toHaveLength(3);
    const allocsAfter = await q
      .select()
      .from(financialTransactionAllocation)
      .where(
        and(
          eq(financialTransactionAllocation.purchaseId, splitPurchase.entityId),
          notDeleted(financialTransactionAllocation),
        ),
      );
    expect(allocsAfter).toHaveLength(3);
    expect(allocsAfter.reduce((sum, row) => sum + row.amountMinor, 0n)).toBe(
      10_800n,
    );
  });

  it("refuses or flags missing, deleted, conflicting, or conservation-violating booking.purchaseId without creating a bare Purchase", async () => {
    const { memberA, cardA, cardB, vendorRow } = await seedBasics();
    const q = getDb(ctx.db);

    // 1. Non-existent Purchase shortcode throws and rolls back atomically.
    const missingObs = await recordMonarchRow({
      fingerprint: "syn-missing-pur",
      providerTransactionId: "mon-missing-pur-1",
      statementDate: "2026-05-04",
      providerAmount: -30,
      merchant: "Synthetic Provisions",
      rawDescription: "SYN PROVISIONS 1",
    });
    await expect(
      decideStatement(
        ctx.db,
        ctx.actor,
        statementDecisionInput.parse({
          observationId: missingObs!.shortcode,
          accountId: cardA.output.id,
          application: {
            action: "book",
            kindOverride: "purchase",
            booking: {
              purchaseId: parseShortcodeFor("purchase", "PUR-ZZZZ"),
            },
          },
        }),
      ),
    ).rejects.toThrow("The selected Purchase is not live.");
    expect(
      await q.select().from(purchase).where(notDeleted(purchase)),
    ).toHaveLength(0);
    expect(
      await q
        .select()
        .from(financialTransaction)
        .where(notDeleted(financialTransaction)),
    ).toHaveLength(0);

    // 2. Soft-deleted Purchase throws and creates no bare Purchase.
    const deletedPurchase = await createRepoEntity(ctx, "purchase", {
      vendorId: vendorRow.output.id,
      date: "2026-05-04",
      purchaserOverrideId: memberA.output.id,
    });
    await deleteThroughKernel(ctx.db, ctx.actor, "purchase", [
      deletedPurchase.output.id,
    ]);
    await expect(
      decideStatement(
        ctx.db,
        ctx.actor,
        statementDecisionInput.parse({
          observationId: missingObs!.shortcode,
          accountId: cardA.output.id,
          application: {
            action: "book",
            kindOverride: "purchase",
            booking: { purchaseId: deletedPurchase.output.id },
          },
        }),
      ),
    ).rejects.toThrow("The selected Purchase is not live.");
    expect(
      await q.select().from(purchase).where(notDeleted(purchase)),
    ).toHaveLength(0);

    // 3. Partial conservation mismatch (Purchase has $40 unsettled Expense, charge is $60):
    // returns status="waiting" with gap, NO allocation, NO duplicate bare Purchase.
    const underBookedPurchase = await createRepoEntity(ctx, "purchase", {
      vendorId: vendorRow.output.id,
      date: "2026-05-05",
      purchaserOverrideId: memberA.output.id,
      defaultTrade: "other",
    });
    await createRepoEntity(ctx, "expense", {
      purchaseId: underBookedPurchase.output.id,
      name: "Synthetic Partial Item",
      cost: 40,
      date: "2026-05-05",
    });
    const overCharge = await recordMonarchRow({
      fingerprint: "syn-overcharge",
      providerTransactionId: "mon-overcharge-1",
      statementDate: "2026-05-05",
      providerAmount: -60,
      merchant: "Synthetic Provisions",
      rawDescription: "SYN PROVISIONS 60",
    });
    const overResult = await decideStatement(
      ctx.db,
      ctx.actor,
      statementDecisionInput.parse({
        observationId: overCharge!.shortcode,
        accountId: cardA.output.id,
        application: {
          action: "book",
          kindOverride: "purchase",
          booking: { purchaseId: underBookedPurchase.output.id },
        },
      }),
    );
    expect(overResult.status).toBe("waiting");
    expect(overResult.gaps[0]).toContain("cover only part of this transaction");
    expect(
      await q.select().from(purchase).where(notDeleted(purchase)),
    ).toHaveLength(1);
    expect(
      await q
        .select()
        .from(financialTransactionAllocation)
        .where(notDeleted(financialTransactionAllocation)),
    ).toHaveLength(0);

    // 4. Settlement party conflict (Member A's Purchase settled with Member B's personal card):
    // returns status="waiting" with conflict gap, NO allocation, NO bare Purchase.
    const conflictObs = await recordMonarchRow({
      fingerprint: "syn-party-conflict",
      providerTransactionId: "mon-party-conflict-1",
      providerAccountId: "syn-mon-acct-b",
      accountDescriptor: "Synthetic Card Beta (...2222)",
      statementDate: "2026-05-05",
      providerAmount: -40,
      merchant: "Synthetic Provisions",
      rawDescription: "SYN PROVISIONS 40",
    });
    const conflictResult = await decideStatement(
      ctx.db,
      ctx.actor,
      statementDecisionInput.parse({
        observationId: conflictObs!.shortcode,
        accountId: cardB.output.id,
        application: {
          action: "book",
          kindOverride: "purchase",
          booking: { purchaseId: underBookedPurchase.output.id },
        },
      }),
    );
    expect(conflictResult.status).toBe("waiting");
    expect(conflictResult.gaps[0]).toContain("cannot settle");
    expect(
      await q.select().from(purchase).where(notDeleted(purchase)),
    ).toHaveLength(1);
    expect(
      await q
        .select()
        .from(financialTransactionAllocation)
        .where(notDeleted(financialTransactionAllocation)),
    ).toHaveLength(0);

    // 5. Re-applying an already-allocated charge with a different purchaseId returns a gap
    // instead of silently succeeding.
    const otherPurchase = await createRepoEntity(ctx, "purchase", {
      vendorId: vendorRow.output.id,
      date: "2026-05-06",
      purchaserOverrideId: memberA.output.id,
      defaultTrade: "other",
    });
    await createRepoEntity(ctx, "expense", {
      purchaseId: otherPurchase.output.id,
      name: "Synthetic Second Item",
      cost: 40,
      date: "2026-05-06",
    });
    const boundObs = await recordMonarchRow({
      fingerprint: "syn-rebind",
      providerTransactionId: "mon-rebind-1",
      statementDate: "2026-05-05",
      providerAmount: -40,
      merchant: "Synthetic Provisions",
      rawDescription: "SYN PROVISIONS 40A",
    });
    const firstBind = await decideStatement(
      ctx.db,
      ctx.actor,
      statementDecisionInput.parse({
        observationId: boundObs!.shortcode,
        accountId: cardA.output.id,
        application: {
          action: "book",
          kindOverride: "purchase",
          booking: { purchaseId: underBookedPurchase.output.id },
        },
      }),
    );
    expect(firstBind).toMatchObject({ status: "applied", gaps: [] });

    const conflictingRebind = await decideStatement(
      ctx.db,
      ctx.actor,
      statementDecisionInput.parse({
        observationId: boundObs!.shortcode,
        accountId: cardA.output.id,
        application: {
          action: "book",
          kindOverride: "purchase",
          booking: { purchaseId: otherPurchase.output.id },
        },
      }),
    );
    expect(conflictingRebind.status).toBe("waiting");
    expect(conflictingRebind.gaps[0]).toContain(
      "already settles another Purchase",
    );
  });

  it("applies purchaseId: null, reviewedVendorName, spendingCategoryId, costType, beneficiaries, and rejectedPurchaseIds", async () => {
    const { memberA, memberB, cardA, vendorRow, categoryRow } =
      await seedBasics();
    const q = getDb(ctx.db);

    // Existing matching Purchase that would auto-match if purchaseId: null weren't honored.
    const existingMatch = await createRepoEntity(ctx, "purchase", {
      vendorId: vendorRow.output.id,
      date: "2026-05-10",
      purchaserOverrideId: memberA.output.id,
      defaultTrade: "other",
    });
    await createRepoEntity(ctx, "expense", {
      purchaseId: existingMatch.output.id,
      name: "Synthetic Existing Order",
      cost: 25,
      date: "2026-05-10",
    });

    const standaloneObs = await recordMonarchRow({
      fingerprint: "syn-standalone-fields",
      providerTransactionId: "mon-standalone-1",
      statementDate: "2026-05-10",
      providerAmount: -25,
      merchant: "Mystery Terminal 44",
      rawDescription: "MYSTERY TERMINAL 44",
    });

    const standaloneResult = await decideStatement(
      ctx.db,
      ctx.actor,
      statementDecisionInput.parse({
        observationId: standaloneObs!.shortcode,
        accountId: cardA.output.id,
        application: {
          action: "book",
          kindOverride: "purchase",
          booking: {
            purchaseId: null,
            reviewedVendorName: "SYN PROVISIONS",
            spendingCategoryId: categoryRow.output.id,
            costType: "tools",
            beneficiaries: [{ partyId: memberB.output.id, weight: 1 }],
          },
        },
      }),
    );
    expect(standaloneResult).toMatchObject({ status: "applied", gaps: [] });

    const livePurchases = await q
      .select()
      .from(purchase)
      .where(notDeleted(purchase));
    expect(livePurchases).toHaveLength(2);
    const createdPurchase = livePurchases.find(
      (row) => row.id !== existingMatch.entityId,
    )!;
    expect(createdPurchase.vendorId).toBe(vendorRow.entityId);

    const [createdExpense] = await q
      .select()
      .from(expense)
      .where(
        and(eq(expense.purchaseId, createdPurchase.id), notDeleted(expense)),
      );
    expect(createdExpense).toMatchObject({
      spendingCategoryId: categoryRow.entityId,
      costType: "tools",
    });

    const attrs = await q
      .select()
      .from(expenseAttribution)
      .where(
        and(
          eq(expenseAttribution.expenseId, createdExpense!.id),
          notDeleted(expenseAttribution),
        ),
      );
    expect(attrs).toHaveLength(1);
    expect(attrs[0]).toMatchObject({
      role: "beneficiary",
      ledgerPartyId: memberB.entityId,
      weight: 1,
    });

    // rejectedPurchaseIds prevents auto-matching onto existingMatch.
    const rejectedObs = await recordMonarchRow({
      fingerprint: "syn-rejected-pur",
      providerTransactionId: "mon-rejected-pur-1",
      statementDate: "2026-05-10",
      providerAmount: -25,
      merchant: "Synthetic Provisions",
      rawDescription: "SYN PROVISIONS SECOND",
    });
    const rejectedResult = await decideStatement(
      ctx.db,
      ctx.actor,
      statementDecisionInput.parse({
        observationId: rejectedObs!.shortcode,
        accountId: cardA.output.id,
        application: {
          action: "book",
          kindOverride: "purchase",
          booking: {
            rejectedPurchaseIds: [existingMatch.output.id],
          },
        },
      }),
    );
    expect(rejectedResult).toMatchObject({ status: "applied", gaps: [] });
    const allocsOnExisting = await q
      .select()
      .from(financialTransactionAllocation)
      .where(
        and(
          eq(financialTransactionAllocation.purchaseId, existingMatch.entityId),
          notDeleted(financialTransactionAllocation),
        ),
      );
    expect(allocsOnExisting).toHaveLength(0);
  });

  it("promotes pending transactions to posted on re-import via acceptStatementHistory while holding changed-amount revisions", async () => {
    const { cardA } = await seedBasics();
    const q = getDb(ctx.db);

    // 1. Initial Monarch pull with two pending transactions.
    await recordMonarchRow({
      fingerprint: "syn-pending-pull-1",
      providerTransactionId: "mon-promote-same",
      statementDate: "2026-06-01",
      providerAmount: -35,
      merchant: "Synthetic Bakery",
      rawDescription: "SYNTHETIC BAKERY PENDING",
      providerStatus: "pending",
      dateKind: "posted",
      observedAt: "2026-06-01T10:00:00.000Z",
    });
    await recordMonarchRow({
      fingerprint: "syn-pending-pull-2",
      providerTransactionId: "mon-promote-tip-changed",
      statementDate: "2026-06-01",
      providerAmount: -40,
      merchant: "Synthetic Cafe",
      rawDescription: "SYNTHETIC CAFE PENDING",
      providerStatus: "pending",
      dateKind: "posted",
      observedAt: "2026-06-01T10:00:00.000Z",
    });

    const firstApply = await acceptStatementHistory(ctx.db, ctx.actor, {
      accounts: "all",
    });
    expect(firstApply.accepted).toBe(2);

    const beforeTxs = await q
      .select()
      .from(financialTransaction)
      .where(notDeleted(financialTransaction));
    expect(beforeTxs).toHaveLength(2);
    expect(beforeTxs.every((tx) => tx.status === "pending")).toBe(true);

    // 2. Subsequent Monarch pull:
    // - mon-promote-same posts with same amount ($35) and updated date -> should promote automatically!
    // - mon-promote-tip-changed posts with changed amount ($48) -> intake holds in revision_order_unknown!
    await recordMonarchRow({
      fingerprint: "syn-posted-pull-1",
      providerTransactionId: "mon-promote-same",
      statementDate: "2026-06-03",
      providerAmount: -35,
      merchant: "Synthetic Bakery",
      rawDescription: "SYNTHETIC BAKERY POSTED",
      providerStatus: "posted",
      dateKind: "posted",
      observedAt: "2026-06-03T10:00:00.000Z",
    });
    await recordMonarchRow({
      fingerprint: "syn-posted-pull-2",
      providerTransactionId: "mon-promote-tip-changed",
      statementDate: "2026-06-03",
      providerAmount: -48,
      merchant: "Synthetic Cafe",
      rawDescription: "SYNTHETIC CAFE POSTED",
      providerStatus: "posted",
      dateKind: "posted",
      observedAt: "2026-06-03T10:00:00.000Z",
    });

    // Preview accurately reports the promotable row as wouldAccept=1, newBookings=0.
    const preview = await acceptStatementHistory(ctx.db, ctx.actor, {
      accountId: cardA.output.id,
      preview: true,
    });
    expect(preview.preview?.accounts[cardA.output.id]).toMatchObject({
      wouldAccept: 1,
      newBookings: 0,
    });

    // Apply promotes the same-amount posted revision and leaves the changed-amount row untouched.
    const promoteApply = await acceptStatementHistory(ctx.db, ctx.actor, {
      accounts: "all",
    });
    expect(promoteApply.accepted).toBe(1);

    const afterTxs = await q
      .select()
      .from(financialTransaction)
      .where(notDeleted(financialTransaction));
    expect(afterTxs).toHaveLength(2);
    const bakeryTx = afterTxs.find((tx) => tx.merchant === "Synthetic Bakery")!;
    const cafeTx = afterTxs.find((tx) => tx.merchant === "Synthetic Cafe")!;
    expect(bakeryTx).toMatchObject({
      status: "posted",
      postedDate: "2026-06-03",
      amount: 3_500n,
    });
    expect(cafeTx).toMatchObject({
      status: "pending",
      amount: 4_000n,
    });

    // Replaying acceptStatementHistory is idempotent (0 accepted, 1 alreadyBooked in preview).
    const replay = await acceptStatementHistory(ctx.db, ctx.actor, {
      accounts: "all",
    });
    expect(replay.accepted).toBe(0);
    const postPreview = await acceptStatementHistory(ctx.db, ctx.actor, {
      accountId: cardA.output.id,
      preview: true,
    });
    expect(postPreview.preview?.accounts[cardA.output.id]).toMatchObject({
      wouldAccept: 0,
    });
  });

  it("refuses silently minting spend on reimbursement-only, future-only, or oversized-refund Purchases", async () => {
    const { memberA, cardA, vendorRow } = await seedBasics();
    const q = getDb(ctx.db);

    const futureOnlyPurchase = await createRepoEntity(ctx, "purchase", {
      vendorId: vendorRow.output.id,
      date: "2026-07-01",
      purchaserOverrideId: memberA.output.id,
      defaultTrade: "other",
    });
    await createRepoEntity(ctx, "expense", {
      purchaseId: futureOnlyPurchase.output.id,
      name: "Synthetic Planned Deposit",
      cost: 50,
      date: "2026-07-01",
      future: true,
    });

    const futureCharge = await recordMonarchRow({
      fingerprint: "syn-future-only",
      providerTransactionId: "mon-future-only-1",
      statementDate: "2026-07-02",
      providerAmount: -50,
      merchant: "Synthetic Provisions",
      rawDescription: "SYN PROVISIONS FUTURE",
    });
    const futureRes = await decideStatement(
      ctx.db,
      ctx.actor,
      statementDecisionInput.parse({
        observationId: futureCharge!.shortcode,
        accountId: cardA.output.id,
        application: {
          action: "book",
          kindOverride: "purchase",
          booking: { purchaseId: futureOnlyPurchase.output.id },
        },
      }),
    );
    expect(futureRes.status).toBe("waiting");
    expect(futureRes.gaps[0]).toContain("no matching unsettled vendor Expense");

    const positivePurchase = await createRepoEntity(ctx, "purchase", {
      vendorId: vendorRow.output.id,
      date: "2026-07-03",
      purchaserOverrideId: memberA.output.id,
      defaultTrade: "other",
    });
    await createRepoEntity(ctx, "expense", {
      purchaseId: positivePurchase.output.id,
      name: "Synthetic Positive Item",
      cost: 70,
      date: "2026-07-03",
    });
    const oversizedRefund = await recordMonarchRow({
      fingerprint: "syn-oversized-refund",
      providerTransactionId: "mon-oversized-refund-1",
      statementDate: "2026-07-04",
      providerAmount: 70,
      merchant: "Synthetic Provisions",
      rawDescription: "SYN PROVISIONS REFUND",
    });
    const refundRes = await decideStatement(
      ctx.db,
      ctx.actor,
      statementDecisionInput.parse({
        observationId: oversizedRefund!.shortcode,
        accountId: cardA.output.id,
        application: {
          action: "book",
          kindOverride: "refund",
          booking: { purchaseId: positivePurchase.output.id },
        },
      }),
    );
    expect(refundRes.status).toBe("waiting");
    expect(refundRes.gaps[0]).toContain("no matching unsettled vendor Expense");

    expect(
      await q
        .select()
        .from(financialTransactionAllocation)
        .where(notDeleted(financialTransactionAllocation)),
    ).toHaveLength(0);
    expect(
      await q.select().from(expense).where(notDeleted(expense)),
    ).toHaveLength(2);
  });

  it("leaves a cancelled Purchase cancelled with all offsets intact when post-restoration validation refuses", async () => {
    const { memberA, memberB, cardA, vendorRow } = await seedBasics();
    const q = getDb(ctx.db);

    const cancelledPurchase = await createRepoEntity(ctx, "purchase", {
      vendorId: vendorRow.output.id,
      date: "2026-07-10",
      purchaserOverrideId: memberA.output.id,
      displayLabel: "Synthetic Cancelled Order",
      defaultTrade: "other",
    });
    const originalExpense = await createRepoEntity(ctx, "expense", {
      purchaseId: cancelledPurchase.output.id,
      name: "Synthetic Cancelled Item",
      cost: 50,
      date: "2026-07-10",
    });
    const offsetExpense = await createRepoEntity(ctx, "expense", {
      purchaseId: cancelledPurchase.output.id,
      name: "Synthetic Cancellation Offset",
      cost: -50,
      date: "2026-07-10",
    });
    await q
      .update(expense)
      .set({ offsetsExpenseId: originalExpense.entityId })
      .where(eq(expense.id, offsetExpense.entityId));
    await q
      .update(purchase)
      .set({ lifecycleDisposition: "cancelled", statedTotal: 0n })
      .where(eq(purchase.id, cancelledPurchase.entityId));

    const obs = await recordMonarchRow({
      fingerprint: "syn-cancelled-refuse",
      providerTransactionId: "mon-cancelled-refuse-1",
      statementDate: "2026-07-11",
      providerAmount: -50,
      merchant: "Synthetic Provisions",
      rawDescription: "SYN PROVISIONS 50",
      providerStatus: "posted",
    });

    const result = await decideStatement(
      ctx.db,
      ctx.actor,
      statementDecisionInput.parse({
        observationId: obs!.shortcode,
        accountId: cardA.output.id,
        application: {
          action: "book",
          kindOverride: "purchase",
          booking: {
            purchaseId: cancelledPurchase.output.id,
            beneficiaries: [{ partyId: memberB.output.id, weight: 1 }],
          },
        },
      }),
    );

    expect(result.status).toBe("waiting");
    expect(result.gaps[0]).toContain("Beneficiaries apply only");

    const [purchaseAfter] = await q
      .select()
      .from(purchase)
      .where(eq(purchase.id, cancelledPurchase.entityId));
    expect(purchaseAfter).toMatchObject({
      lifecycleDisposition: "cancelled",
      statedTotal: 0n,
    });

    const liveExpensesAfter = await q
      .select()
      .from(expense)
      .where(
        and(
          eq(expense.purchaseId, cancelledPurchase.entityId),
          notDeleted(expense),
        ),
      );
    expect(liveExpensesAfter).toHaveLength(2);
    expect(
      liveExpensesAfter.some(
        (row) => row.offsetsExpenseId === originalExpense.entityId,
      ),
    ).toBe(true);

    expect(
      await q
        .select()
        .from(financialTransactionAllocation)
        .where(notDeleted(financialTransactionAllocation)),
    ).toHaveLength(0);

    // Unapplied booking decisions must also have been rolled back.
    const bookingDecisionRows = await q
      .select()
      .from(decision)
      .where(
        and(
          eq(decision.channel, "assignment"),
          eq(decision.slot, "purchaseId"),
        ),
      );
    expect(bookingDecisionRows).toHaveLength(0);
  });

  it("holds pending-to-posted history promotion when the observation amount differs from the accepted transaction", async () => {
    const { cardA } = await seedBasics();
    const q = getDb(ctx.db);

    const existingTx = await createRepoEntity(ctx, "financialTransaction", {
      accountId: cardA.output.id,
      kind: "purchase",
      status: "pending",
      amount: 45,
      transactionDate: "2026-07-15",
      merchant: "Synthetic Diner",
      rawDescription: "SYNTHETIC DINER 45",
    });

    // Attach a pending $40 observation to the $45 pending transaction without copying amount.
    const pending40 = await recordMonarchRow({
      fingerprint: "syn-mismatch-pending-40",
      providerTransactionId: "mon-mismatch-40",
      statementDate: "2026-07-15",
      providerAmount: -40,
      merchant: "Synthetic Diner",
      rawDescription: "SYNTHETIC DINER 40",
      providerStatus: "pending",
      dateKind: "posted",
      observedAt: "2026-07-15T10:00:00.000Z",
    });
    const attached = await decideStatement(
      ctx.db,
      ctx.actor,
      statementDecisionInput.parse({
        observationId: pending40!.shortcode,
        accountId: cardA.output.id,
        application: {
          action: "attach",
          transactionId: existingTx.output.id,
          fields: [],
        },
      }),
    );
    expect(attached).toMatchObject({
      status: "applied",
      transactionId: existingTx.output.id,
      gaps: [],
    });

    // The observation later posts at $40 (unchanged observation amount -> ready reviewState).
    const posted40 = await recordMonarchRow({
      fingerprint: "syn-mismatch-posted-40",
      providerTransactionId: "mon-mismatch-40",
      statementDate: "2026-07-17",
      providerAmount: -40,
      merchant: "Synthetic Diner",
      rawDescription: "SYNTHETIC DINER 40 POSTED",
      providerStatus: "posted",
      dateKind: "posted",
      observedAt: "2026-07-17T10:00:00.000Z",
    });

    // Preview reports the mismatch as held/skipped rather than wouldAccept.
    const preview = await acceptStatementHistory(ctx.db, ctx.actor, {
      accountId: cardA.output.id,
      preview: true,
    });
    expect(preview.preview?.accounts[cardA.output.id]).toMatchObject({
      wouldAccept: 0,
      newBookings: 0,
    });
    expect(preview.skipped.amount_mismatch).toBe(1);

    // Apply must NOT promote the $45 pending transaction.
    const apply = await acceptStatementHistory(ctx.db, ctx.actor, {
      accounts: "all",
    });
    expect(apply.accepted).toBe(0);

    // Direct refresh must also hold instead of promoting.
    const direct = await reconcileBankTransaction(ctx.db, posted40!.id, {
      actor: ctx.actor,
    });
    expect(direct).toMatchObject({
      kind: "needs_review",
      reason: "amount_mismatch",
    });

    const [txAfter] = await q
      .select()
      .from(financialTransaction)
      .where(eq(financialTransaction.id, existingTx.entityId));
    expect(txAfter).toMatchObject({
      status: "pending",
      postedDate: null,
      amount: 4_500n,
    });
  });

  it("writes confirmsMerchant: false for cross-Vendor or processor-labelled explicit settlements without polluting merchant inference", async () => {
    const { memberA, cardA } = await seedBasics();
    const q = getDb(ctx.db);

    const retailerVendor = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Outfitters",
      aliases: ["SYN OUTFITTERS"],
    });
    await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Pay Portal",
      aliases: ["SYN PAY PORTAL"],
    });

    const retailerPurchase = await createRepoEntity(ctx, "purchase", {
      vendorId: retailerVendor.output.id,
      date: "2026-07-20",
      purchaserOverrideId: memberA.output.id,
      defaultTrade: "other",
    });
    await createRepoEntity(ctx, "expense", {
      purchaseId: retailerPurchase.output.id,
      name: "Synthetic Jacket",
      cost: 90,
      date: "2026-07-20",
    });

    const processorObs = await recordMonarchRow({
      fingerprint: "syn-processor-label",
      providerTransactionId: "mon-processor-label-1",
      statementDate: "2026-07-21",
      providerAmount: -90,
      merchant: "Synthetic Pay Portal",
      rawDescription: "SYN PAY PORTAL *ORDER",
    });

    const settled = await decideStatement(
      ctx.db,
      ctx.actor,
      statementDecisionInput.parse({
        observationId: processorObs!.shortcode,
        accountId: cardA.output.id,
        application: {
          action: "book",
          kindOverride: "purchase",
          booking: { purchaseId: retailerPurchase.output.id },
        },
      }),
    );
    expect(settled).toMatchObject({ status: "applied", gaps: [] });

    const [alloc] = await q
      .select()
      .from(financialTransactionAllocation)
      .where(
        and(
          eq(
            financialTransactionAllocation.purchaseId,
            retailerPurchase.entityId,
          ),
          notDeleted(financialTransactionAllocation),
        ),
      );
    expect(alloc?.confirmsMerchant).toBe(false);

    const inference = await merchantVendorInferenceFor(
      ctx.db,
      "Synthetic Pay Portal",
    );
    expect(inference).toEqual({ status: "none", candidates: [] });
  });

  it("guards foreign-currency FX snap Expense changes inside drainHistory and rolls back on pre-existing Expense drift", async () => {
    const { memberA, cardA, vendorRow } = await seedBasics();
    const q = getDb(ctx.db);

    // 1. Seed a pending USD charge via Monarch and accept it.
    await recordMonarchRow({
      fingerprint: "syn-fx-drain-pending",
      providerTransactionId: "mon-fx-drain-1",
      statementDate: "2026-08-01",
      providerAmount: -110,
      merchant: "Synthetic Euro Shop",
      rawDescription: "SYNTHETIC EURO SHOP",
      providerStatus: "pending",
      dateKind: "posted",
      observedAt: "2026-08-01T10:00:00.000Z",
    });
    const first = await acceptStatementHistory(ctx.db, ctx.actor, {
      accounts: "all",
    });
    expect(first.accepted).toBe(1);

    const [pendingTx] = await q
      .select()
      .from(financialTransaction)
      .where(notDeleted(financialTransaction));
    expect(pendingTx?.status).toBe("pending");

    // 2. Link the pending $110 charge to a foreign EUR Purchase with an existing
    // estimated Expense at $105 (so posting at $110 would reprice that pre-existing Expense!).
    const foreignPurchase = await createRepoEntity(ctx, "purchase", {
      vendorId: vendorRow.output.id,
      date: "2026-08-01",
      purchaserOverrideId: memberA.output.id,
      defaultTrade: "other",
    });
    await q
      .update(purchase)
      .set({
        sourceCurrency: "EUR",
        sourceStatedTotalMinor: 10_000,
        statedTotal: 10_500n,
        fxStatus: "estimated",
        fxRate: 1.05,
        fxRateDate: "2026-08-01",
      })
      .where(eq(purchase.id, foreignPurchase.entityId));
    const foreignExpense = await createRepoEntity(ctx, "expense", {
      purchaseId: foreignPurchase.output.id,
      name: "Synthetic Imported Item",
      cost: 105,
      date: "2026-08-01",
    });
    await q
      .update(expense)
      .set({
        sourceCurrency: "EUR",
        sourceCostMinor: 10_000,
      })
      .where(eq(expense.id, foreignExpense.entityId));
    await q.insert(financialTransactionAllocation).values({
      transactionId: pendingTx!.id,
      purchaseId: foreignPurchase.entityId,
      amountMinor: 11_000n,
      confirmsMerchant: false,
    });

    // 3. Re-import the observation as posted ($110).
    await recordMonarchRow({
      fingerprint: "syn-fx-drain-posted",
      providerTransactionId: "mon-fx-drain-1",
      statementDate: "2026-08-03",
      providerAmount: -110,
      merchant: "Synthetic Euro Shop",
      rawDescription: "SYNTHETIC EURO SHOP POSTED",
      providerStatus: "posted",
      dateKind: "posted",
      observedAt: "2026-08-03T10:00:00.000Z",
    });

    // 4. Execute a drain page. FX snap runs inside the drain transaction,
    // triggers priorExpensesChanged, rolls back BOTH promotion and FX snap,
    // and stops the Run with stopReason="pre_existing_expense_changed".
    const drainRun = await createDrainRun(
      ctx.db,
      ctx.actor,
      {
        kind: DRAIN_KIND,
        accountId: cardA.output.id,
        from: null,
        to: null,
        ai: false,
        maxCostMicros: 0,
        bookAlways: false,
      },
      {
        kind: DRAIN_KIND,
        pagesCompleted: 0,
        accepted: 0,
        attached: 0,
        ignored: 0,
        held: 0,
        aiCostMicros: 0,
        expenseDeltaMinor: "0",
        nextAfter: null,
        stopReason: null,
        proofTierCounts: emptyBookingTally().proofTierCounts,
        alertsOpened: 0,
        missingFactsOpened: 0,
      },
    );

    await executeDrainStatementHistoryPage(ctx.db, {
      version: BACKGROUND_JOB_MESSAGE_VERSION,
      kind: DRAIN_KIND,
      runId: drainRun.id,
      page: 0,
    });

    const [runAfter] = await q
      .select()
      .from(runTable)
      .where(eq(runTable.id, drainRun.id));
    expect(runAfter?.status).toBe("needs_review");
    expect(runAfter?.progress).toMatchObject({
      pagesCompleted: 0,
      stopReason: "pre_existing_expense_changed",
    });

    const [txAfter] = await q
      .select()
      .from(financialTransaction)
      .where(eq(financialTransaction.id, pendingTx!.id));
    expect(txAfter?.status).toBe("pending");

    const [expenseAfter] = await q
      .select()
      .from(expense)
      .where(eq(expense.id, foreignExpense.entityId));
    expect(expenseAfter?.cost).toBe(10_500n);

    const [purchaseAfter] = await q
      .select()
      .from(purchase)
      .where(eq(purchase.id, foreignPurchase.entityId));
    expect(purchaseAfter?.fxStatus).toBe("estimated");
  });

  it("handles P2 rules: unresolved standalone reviewedVendorName waits, invalid rejectedPurchaseIds throws, newer distinct overrides older purchaseId, and refused booking decisions roll back", async () => {
    const { memberA, cardA, vendorRow } = await seedBasics();
    const q = getDb(ctx.db);

    // P2 #1: purchaseId: null + unresolved reviewedVendorName must NOT fall back
    // to statement labels ("Synthetic Provisions") and must return waiting + gap.
    const unresolvedObs = await recordMonarchRow({
      fingerprint: "syn-unresolved-reviewed-vendor",
      providerTransactionId: "mon-unresolved-vendor-1",
      statementDate: "2026-08-10",
      providerAmount: -32,
      merchant: "Synthetic Provisions",
      rawDescription: "SYN PROVISIONS 32",
    });
    const unresolvedRes = await decideStatement(
      ctx.db,
      ctx.actor,
      statementDecisionInput.parse({
        observationId: unresolvedObs!.shortcode,
        accountId: cardA.output.id,
        application: {
          action: "book",
          kindOverride: "purchase",
          booking: {
            purchaseId: null,
            reviewedVendorName: "Nonexistent Reviewed Vendor",
          },
        },
      }),
    );
    expect(unresolvedRes.status).toBe("waiting");
    expect(unresolvedRes.gaps[0]).toContain("vendor could not be resolved");
    expect(
      await q.select().from(purchase).where(notDeleted(purchase)),
    ).toHaveLength(0);
    // P2 #3: unapplied booking decisions from the waiting standalone call rolled back.
    expect(
      await q
        .select()
        .from(decision)
        .where(
          and(
            eq(decision.channel, "assignment"),
            eq(decision.slot, "vendorName"),
          ),
        ),
    ).toHaveLength(0);

    // P2 #2a: missing or deleted shortcode in rejectedPurchaseIds throws CONSTRAINT_VIOLATION.
    await expect(
      decideStatement(
        ctx.db,
        ctx.actor,
        statementDecisionInput.parse({
          observationId: unresolvedObs!.shortcode,
          accountId: cardA.output.id,
          application: {
            action: "book",
            kindOverride: "purchase",
            booking: {
              rejectedPurchaseIds: [parseShortcodeFor("purchase", "PUR-ZZZZ")],
            },
          },
        }),
      ),
    ).rejects.toThrow("A rejected Purchase is not live.");

    const deletedPur = await createRepoEntity(ctx, "purchase", {
      vendorId: vendorRow.output.id,
      date: "2026-08-10",
      purchaserOverrideId: memberA.output.id,
    });
    await deleteThroughKernel(ctx.db, ctx.actor, "purchase", [
      deletedPur.output.id,
    ]);
    await expect(
      decideStatement(
        ctx.db,
        ctx.actor,
        statementDecisionInput.parse({
          observationId: unresolvedObs!.shortcode,
          accountId: cardA.output.id,
          application: {
            action: "book",
            kindOverride: "purchase",
            booking: {
              rejectedPurchaseIds: [deletedPur.output.id],
            },
          },
        }),
      ),
    ).rejects.toThrow("A rejected Purchase is not live.");

    // P2 #2b: a newer identity:distinct rejection overrides an older assignment:purchaseId.
    const purA = await createRepoEntity(ctx, "purchase", {
      vendorId: vendorRow.output.id,
      date: "2026-08-12",
      purchaserOverrideId: memberA.output.id,
      defaultTrade: "other",
    });
    await createRepoEntity(ctx, "expense", {
      purchaseId: purA.output.id,
      name: "Synthetic Precedence Item",
      cost: 32,
      date: "2026-08-12",
    });
    const [txRow] = await q
      .select()
      .from(financialTransaction)
      .where(eq(financialTransaction.shortcode, unresolvedRes.transactionId!));
    const olderAt = new Date("2026-08-12T10:00:00.000Z");
    const newerAt = new Date("2026-08-12T11:00:00.000Z");
    await q.insert(decision).values({
      channel: "assignment",
      kind: "set",
      subject: `purchaseEvent:${txRow!.id}`,
      slot: "purchaseId",
      field: "purchaseId",
      value: purA.entityId,
      other: null,
      at: olderAt,
      actorKind: "member",
      actorId: ctx.actor.userId,
    });
    const [pairSubject, pairOther] = [
      `purchaseEvent:${txRow!.id}`,
      `purchase:${purA.entityId}`,
    ].sort();
    await q.insert(decision).values({
      channel: "identity",
      kind: "distinct",
      subject: pairSubject!,
      slot: pairOther!,
      field: null,
      value: null,
      other: pairOther!,
      at: newerAt,
      actorKind: "member",
      actorId: ctx.actor.userId,
    });

    const reconcileRes = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "transaction", transactionId: txRow!.id },
      { actor: ctx.actor },
    );
    expect(reconcileRes.kind).toBe("created_from_transaction");
    expect(
      await q
        .select()
        .from(financialTransactionAllocation)
        .where(
          and(
            eq(financialTransactionAllocation.purchaseId, purA.entityId),
            notDeleted(financialTransactionAllocation),
          ),
        ),
    ).toHaveLength(0);

    // P2 #3: refused rebind on an already-allocated transaction rolls back the
    // unapplied assignment:purchaseId decision so it cannot silently fire later.
    const purB = await createRepoEntity(ctx, "purchase", {
      vendorId: vendorRow.output.id,
      date: "2026-08-13",
      purchaserOverrideId: memberA.output.id,
      defaultTrade: "other",
    });
    await createRepoEntity(ctx, "expense", {
      purchaseId: purB.output.id,
      name: "Synthetic Rebind Target",
      cost: 32,
      date: "2026-08-13",
    });
    const refusedRebind = await decideStatement(
      ctx.db,
      ctx.actor,
      statementDecisionInput.parse({
        observationId: unresolvedObs!.shortcode,
        accountId: cardA.output.id,
        application: {
          action: "book",
          kindOverride: "purchase",
          booking: { purchaseId: purB.output.id },
        },
      }),
    );
    expect(refusedRebind.status).toBe("waiting");
    expect(refusedRebind.gaps[0]).toContain("already settles another Purchase");
    const persistedRebindDecisions = await q
      .select()
      .from(decision)
      .where(
        and(
          eq(decision.channel, "assignment"),
          eq(decision.slot, "purchaseId"),
          eq(decision.subject, `purchaseEvent:${txRow!.id}`),
        ),
      );
    expect(
      persistedRebindDecisions.some((row) => row.value === purB.entityId),
    ).toBe(false);
  });

  it("refuses attaching with a non-settlement kindOverride when the target is allocated to a Purchase or has booked Expenses, atomically", async () => {
    const { memberA, cardA, vendorRow } = await seedBasics();
    const q = getDb(ctx.db);

    // 1. Allocated-only transaction (no booked Expense on bookingTransactionCode).
    const existingPurchase = await createRepoEntity(ctx, "purchase", {
      vendorId: vendorRow.output.id,
      date: "2026-09-01",
      purchaserOverrideId: memberA.output.id,
      defaultTrade: "other",
    });
    await createRepoEntity(ctx, "expense", {
      purchaseId: existingPurchase.output.id,
      name: "Synthetic Allocated Item",
      cost: 45,
      date: "2026-09-01",
    });
    const allocatedTx = await createRepoEntity(ctx, "financialTransaction", {
      accountId: cardA.output.id,
      kind: "purchase",
      status: "posted",
      amount: 45,
      transactionDate: "2026-09-01",
      postedDate: "2026-09-02",
      merchant: "Synthetic Provisions",
      rawDescription: "SYN PROVISIONS 45",
      purchaseId: existingPurchase.output.id,
    });

    for (const kindOverride of [
      "account_transfer",
      "credit_card_payment",
      "other",
    ] as const) {
      const obs = await recordMonarchRow({
        fingerprint: `syn-non-settle-alloc-${kindOverride}`,
        providerTransactionId: `mon-non-settle-alloc-${kindOverride}`,
        statementDate: "2026-09-02",
        providerAmount: -45,
        merchant: "Synthetic Provisions",
        rawDescription: `SYN PROVISIONS ${kindOverride}`,
      });
      await expect(
        decideStatement(
          ctx.db,
          ctx.actor,
          statementDecisionInput.parse({
            observationId: obs!.shortcode,
            accountId: cardA.output.id,
            application: {
              action: kindOverride === "other" ? "supersede" : "attach",
              transactionId: allocatedTx.output.id,
              kindOverride,
              fields: [],
            },
          }),
        ),
      ).rejects.toMatchObject({
        reason: "CONSTRAINT_VIOLATION",
        message: expect.stringMatching(/allocation/i),
      });

      const [txAfter] = await q
        .select()
        .from(financialTransaction)
        .where(eq(financialTransaction.id, allocatedTx.entityId));
      expect(txAfter?.kind).toBe("purchase");

      const [occAfter] = await q
        .select()
        .from(sourceTransactionRecord)
        .where(eq(sourceTransactionRecord.id, obs!.eventId));
      expect(occAfter?.acceptedTransactionId).toBeNull();

      const decisionsAfter = await q
        .select()
        .from(decision)
        .where(eq(decision.subject, `bank:${obs!.eventId}`));
      expect(decisionsAfter).toHaveLength(0);
    }

    const allocsAfter = await q
      .select()
      .from(financialTransactionAllocation)
      .where(
        and(
          eq(
            financialTransactionAllocation.transactionId,
            allocatedTx.entityId,
          ),
          notDeleted(financialTransactionAllocation),
        ),
      );
    expect(allocsAfter).toHaveLength(1);

    // 2. Booked-Expense-only transaction (no live Purchase allocation).
    const bookedOnlyTx = await createRepoEntity(ctx, "financialTransaction", {
      accountId: cardA.output.id,
      kind: "purchase",
      status: "posted",
      amount: 33,
      transactionDate: "2026-09-03",
      postedDate: "2026-09-04",
      merchant: "Synthetic Provisions",
      rawDescription: "SYN PROVISIONS 33",
    });
    const bookedExpense = await createRepoEntity(ctx, "expense", {
      name: "Synthetic Booked Charge",
      cost: 33,
      date: "2026-09-03",
      trade: "other",
    });
    await q
      .update(expense)
      .set({ bookingTransactionCode: bookedOnlyTx.output.id })
      .where(eq(expense.id, bookedExpense.entityId));
    const bookedObs = await recordMonarchRow({
      fingerprint: "syn-non-settle-booked",
      providerTransactionId: "mon-non-settle-booked",
      statementDate: "2026-09-04",
      providerAmount: -33,
      merchant: "Synthetic Provisions",
      rawDescription: "SYN PROVISIONS BOOKED",
    });
    await expect(
      decideStatement(
        ctx.db,
        ctx.actor,
        statementDecisionInput.parse({
          observationId: bookedObs!.shortcode,
          accountId: cardA.output.id,
          application: {
            action: "attach",
            transactionId: bookedOnlyTx.output.id,
            kindOverride: "account_transfer",
            fields: [],
          },
        }),
      ),
    ).rejects.toMatchObject({
      reason: "CONSTRAINT_VIOLATION",
      message: expect.stringMatching(/booked Expense/i),
    });

    const [bookedTxAfter] = await q
      .select()
      .from(financialTransaction)
      .where(eq(financialTransaction.id, bookedOnlyTx.entityId));
    expect(bookedTxAfter?.kind).toBe("purchase");
    const [bookedExpenseAfter] = await q
      .select()
      .from(expense)
      .where(and(eq(expense.id, bookedExpense.entityId), notDeleted(expense)));
    expect(bookedExpenseAfter).toBeDefined();
    const [bookedOccAfter] = await q
      .select()
      .from(sourceTransactionRecord)
      .where(eq(sourceTransactionRecord.id, bookedObs!.eventId));
    expect(bookedOccAfter?.acceptedTransactionId).toBeNull();
    expect(
      await q
        .select()
        .from(decision)
        .where(eq(decision.subject, `bank:${bookedObs!.eventId}`)),
    ).toHaveLength(0);

    // 3. Transaction with BOTH an allocation and a booked Expense (booked through decideStatement).
    const fullObs = await recordMonarchRow({
      fingerprint: "syn-non-settle-both-1",
      providerTransactionId: "mon-non-settle-both-1",
      statementDate: "2026-09-05",
      providerAmount: -28,
      merchant: "Synthetic Provisions",
      rawDescription: "SYN PROVISIONS 28",
    });
    const bookedRes = await decideStatement(
      ctx.db,
      ctx.actor,
      statementDecisionInput.parse({
        observationId: fullObs!.shortcode,
        accountId: cardA.output.id,
        application: {
          action: "book",
          kindOverride: "purchase",
        },
      }),
    );
    expect(bookedRes).toMatchObject({ status: "applied", gaps: [] });

    // 3a. Re-deciding the already-accepted occurrence with action: "book" and non-settlement kindOverride refuses atomically.
    const decisionsBeforeRebook = await q
      .select()
      .from(decision)
      .where(eq(decision.subject, `bank:${fullObs!.eventId}`));
    await expect(
      decideStatement(
        ctx.db,
        ctx.actor,
        statementDecisionInput.parse({
          observationId: fullObs!.shortcode,
          accountId: cardA.output.id,
          application: {
            action: "book",
            kindOverride: "other",
          },
        }),
      ),
    ).rejects.toMatchObject({
      reason: "CONSTRAINT_VIOLATION",
      message: expect.stringMatching(/allocation.*booked Expense/i),
    });
    expect(
      await q
        .select()
        .from(decision)
        .where(eq(decision.subject, `bank:${fullObs!.eventId}`)),
    ).toHaveLength(decisionsBeforeRebook.length);

    // 3b. Attaching the already-accepted allocated/booked occurrence onto a DIFFERENT unallocated transaction
    // with kindOverride: "account_transfer" refuses before merging or reclassifying either row.
    const twinTarget = await createRepoEntity(ctx, "financialTransaction", {
      accountId: cardA.output.id,
      kind: "purchase",
      status: "posted",
      amount: 28,
      transactionDate: "2026-09-05",
      postedDate: "2026-09-05",
      merchant: "Synthetic Provisions",
      rawDescription: "SYN PROVISIONS 28 TWIN",
    });
    await expect(
      decideStatement(
        ctx.db,
        ctx.actor,
        statementDecisionInput.parse({
          observationId: fullObs!.shortcode,
          accountId: cardA.output.id,
          application: {
            action: "attach",
            transactionId: twinTarget.output.id,
            kindOverride: "account_transfer",
            fields: [],
          },
        }),
      ),
    ).rejects.toMatchObject({
      reason: "CONSTRAINT_VIOLATION",
      message: expect.stringMatching(/allocation.*booked Expense/i),
    });
    const [twinTargetAfter] = await q
      .select()
      .from(financialTransaction)
      .where(eq(financialTransaction.id, twinTarget.entityId));
    expect(twinTargetAfter?.kind).toBe("purchase");
    const [bookedRowAfter] = await q
      .select()
      .from(financialTransaction)
      .where(eq(financialTransaction.shortcode, bookedRes.transactionId!));
    expect(bookedRowAfter?.kind).toBe("purchase");
    expect(bookedRowAfter?.deletedAt).toBeNull();
  });

  it("allows settlement kindOverrides that match sign and refuses sign-conflicting settlement kindOverrides atomically", async () => {
    const { memberA, cardA, vendorRow } = await seedBasics();
    const q = getDb(ctx.db);

    const posPurchase = await createRepoEntity(ctx, "purchase", {
      vendorId: vendorRow.output.id,
      date: "2026-09-10",
      purchaserOverrideId: memberA.output.id,
      defaultTrade: "other",
    });
    await createRepoEntity(ctx, "expense", {
      purchaseId: posPurchase.output.id,
      name: "Synthetic Fee Item",
      cost: 15,
      date: "2026-09-10",
    });
    const posTx = await createRepoEntity(ctx, "financialTransaction", {
      accountId: cardA.output.id,
      kind: "purchase",
      status: "posted",
      amount: 15,
      transactionDate: "2026-09-10",
      postedDate: "2026-09-11",
      merchant: "Synthetic Provisions",
      rawDescription: "SYN PROVISIONS FEE",
      purchaseId: posPurchase.output.id,
    });

    // Sign-conflicting settlement kindOverride on a positive allocated charge refuses atomically.
    const badRefundObs = await recordMonarchRow({
      fingerprint: "syn-sign-conflict-refund",
      providerTransactionId: "mon-sign-conflict-refund",
      statementDate: "2026-09-11",
      providerAmount: -15,
      merchant: "Synthetic Provisions",
      rawDescription: "SYN PROVISIONS BAD REFUND",
    });
    await expect(
      decideStatement(
        ctx.db,
        ctx.actor,
        statementDecisionInput.parse({
          observationId: badRefundObs!.shortcode,
          accountId: cardA.output.id,
          application: {
            action: "attach",
            transactionId: posTx.output.id,
            kindOverride: "refund",
            fields: [],
          },
        }),
      ),
    ).rejects.toMatchObject({
      reason: "CONSTRAINT_VIOLATION",
      message: expect.stringMatching(/negative/i),
    });
    expect(
      await q
        .select()
        .from(decision)
        .where(eq(decision.subject, `bank:${badRefundObs!.eventId}`)),
    ).toHaveLength(0);

    // Compatible settlement kindOverrides (fee, interest, adjustment) succeed on a positive allocated charge.
    for (const kindOverride of ["fee", "interest", "adjustment"] as const) {
      const obs = await recordMonarchRow({
        fingerprint: `syn-settle-pos-${kindOverride}`,
        providerTransactionId: `mon-settle-pos-${kindOverride}`,
        statementDate: "2026-09-11",
        providerAmount: -15,
        merchant: "Synthetic Provisions",
        rawDescription: `SYN PROVISIONS ${kindOverride}`,
      });
      const res = await decideStatement(
        ctx.db,
        ctx.actor,
        statementDecisionInput.parse({
          observationId: obs!.shortcode,
          accountId: cardA.output.id,
          application: {
            action: "attach",
            transactionId: posTx.output.id,
            kindOverride,
            fields: [],
          },
        }),
      );
      expect(res).toMatchObject({
        status: "applied",
        transactionId: posTx.output.id,
        gaps: [],
      });
      const [txAfter] = await q
        .select()
        .from(financialTransaction)
        .where(eq(financialTransaction.id, posTx.entityId));
      expect(txAfter?.kind).toBe(kindOverride);
    }

    // Compatible settlement kindOverride (income) succeeds on a negative allocated credit.
    const negPurchase = await createRepoEntity(ctx, "purchase", {
      vendorId: vendorRow.output.id,
      date: "2026-09-12",
      purchaserOverrideId: memberA.output.id,
      defaultTrade: "other",
    });
    await createRepoEntity(ctx, "expense", {
      purchaseId: negPurchase.output.id,
      name: "Synthetic Disposal Proceeds",
      cost: -50,
      date: "2026-09-12",
    });
    const negTx = await createRepoEntity(ctx, "financialTransaction", {
      accountId: cardA.output.id,
      kind: "refund",
      status: "posted",
      amount: -50,
      transactionDate: "2026-09-12",
      postedDate: "2026-09-13",
      merchant: "Synthetic Marketplace",
      rawDescription: "SYN MARKETPLACE PAYOUT",
      purchaseId: negPurchase.output.id,
    });
    const incomeObs = await recordMonarchRow({
      fingerprint: "syn-settle-neg-income",
      providerTransactionId: "mon-settle-neg-income",
      statementDate: "2026-09-13",
      providerAmount: 50,
      merchant: "Synthetic Marketplace",
      rawDescription: "SYN MARKETPLACE PAYOUT",
    });
    const incomeRes = await decideStatement(
      ctx.db,
      ctx.actor,
      statementDecisionInput.parse({
        observationId: incomeObs!.shortcode,
        accountId: cardA.output.id,
        application: {
          action: "attach",
          transactionId: negTx.output.id,
          kindOverride: "income",
          fields: [],
        },
      }),
    );
    expect(incomeRes).toMatchObject({
      status: "applied",
      transactionId: negTx.output.id,
      gaps: [],
    });
    const [negTxAfter] = await q
      .select()
      .from(financialTransaction)
      .where(eq(financialTransaction.id, negTx.entityId));
    expect(negTxAfter?.kind).toBe("income");

    // Unallocated, unbooked transaction CAN be attached with a non-settlement kindOverride.
    const unallocatedTx = await createRepoEntity(ctx, "financialTransaction", {
      accountId: cardA.output.id,
      kind: "purchase",
      status: "posted",
      amount: 60,
      transactionDate: "2026-09-14",
      postedDate: "2026-09-15",
      merchant: "Synthetic Bank Transfer",
      rawDescription: "SYN BANK TRANSFER",
    });
    const transferObs = await recordMonarchRow({
      fingerprint: "syn-non-settle-clean",
      providerTransactionId: "mon-non-settle-clean",
      statementDate: "2026-09-15",
      providerAmount: -60,
      merchant: "Synthetic Bank Transfer",
      rawDescription: "SYN BANK TRANSFER",
    });
    const transferRes = await decideStatement(
      ctx.db,
      ctx.actor,
      statementDecisionInput.parse({
        observationId: transferObs!.shortcode,
        accountId: cardA.output.id,
        application: {
          action: "attach",
          transactionId: unallocatedTx.output.id,
          kindOverride: "account_transfer",
          fields: [],
        },
      }),
    );
    expect(transferRes).toMatchObject({
      status: "applied",
      transactionId: unallocatedTx.output.id,
      gaps: [],
    });
    const [unallocatedAfter] = await q
      .select()
      .from(financialTransaction)
      .where(eq(financialTransaction.id, unallocatedTx.entityId));
    expect(unallocatedAfter?.kind).toBe("account_transfer");
  });

  it("guards refreshAcceptedBankTransaction against blocked kind changes and transfer account changes without throwing, and clears stale attach kind decisions in createBankTransactions", async () => {
    const { memberA, memberB, cardA, cardB, vendorRow } = await seedBasics();
    const q = getDb(ctx.db);

    // 1. Accepted pending allocated purchase with a conflicting assignment:kind decision
    // returns needs_review (kind_change_blocked) without throwing, leaves the row unchanged,
    // surfaces in acceptStatementHistory.skipped, and returns a readable gap in decideStatement.
    const pur = await createRepoEntity(ctx, "purchase", {
      vendorId: vendorRow.output.id,
      date: "2026-10-01",
      purchaserOverrideId: memberA.output.id,
      defaultTrade: "other",
    });
    await createRepoEntity(ctx, "expense", {
      purchaseId: pur.output.id,
      name: "Synthetic Refresh Guard Item",
      cost: 42,
      date: "2026-10-01",
    });
    const pendingObs = await recordMonarchRow({
      fingerprint: "syn-refresh-guard-pending",
      providerTransactionId: "mon-refresh-guard-1",
      statementDate: "2026-10-01",
      providerAmount: -42,
      merchant: "Synthetic Provisions",
      rawDescription: "SYN PROVISIONS 42 PENDING",
      providerStatus: "pending",
      dateKind: "posted",
      observedAt: "2026-10-01T10:00:00.000Z",
    });
    const accepted = await decideStatement(
      ctx.db,
      ctx.actor,
      statementDecisionInput.parse({
        observationId: pendingObs!.shortcode,
        accountId: cardA.output.id,
        application: {
          action: "book",
          kindOverride: "purchase",
          booking: { purchaseId: pur.output.id },
        },
      }),
    );
    expect(accepted).toMatchObject({ status: "applied", gaps: [] });

    // Inject a stale/conflicting assignment:kind decision directly on bank:<event>.
    await q.insert(decision).values({
      channel: "assignment",
      subject: `bank:${pendingObs!.eventId}`,
      slot: "kind",
      field: "kind",
      kind: "set",
      value: "account_transfer",
      other: null,
      actorKind: "member",
      actorId: ctx.actor.userId,
    });
    const postedObs = await recordMonarchRow({
      fingerprint: "syn-refresh-guard-posted",
      providerTransactionId: "mon-refresh-guard-1",
      statementDate: "2026-10-03",
      providerAmount: -42,
      merchant: "Synthetic Provisions",
      rawDescription: "SYN PROVISIONS 42 POSTED",
      providerStatus: "posted",
      dateKind: "posted",
      observedAt: "2026-10-03T10:00:00.000Z",
    });

    const directRefresh = await reconcileBankTransaction(
      ctx.db,
      postedObs!.id,
      { actor: ctx.actor },
    );
    expect(directRefresh).toMatchObject({
      kind: "updated",
      changed: true,
    });

    const [txPromotedKeepingKind] = await q
      .select()
      .from(financialTransaction)
      .where(eq(financialTransaction.shortcode, accepted.transactionId!));
    expect(txPromotedKeepingKind).toMatchObject({
      kind: "purchase",
      status: "posted",
      postedDate: "2026-10-03",
    });

    // 2. Transfer-linked pending leg: a conflicting accountId decision keeps the
    // leg's current account while still promoting pending -> posted safely.
    const checkingA = await createRepoEntity(ctx, "financialAccount", {
      name: "Synthetic Checking Transfer A",
      ledgerPartyId: memberA.output.id,
      identity: { kind: "bank_account", accountType: "checking" },
      sourceAliases: [
        {
          source: "monarch",
          alias: "Synthetic Checking Transfer A (...3333)",
          externalAccountId: "syn-mon-chk-a",
        },
      ],
    });
    const checkingB = await createRepoEntity(ctx, "financialAccount", {
      name: "Synthetic Checking Transfer B",
      ledgerPartyId: memberA.output.id,
      identity: { kind: "bank_account", accountType: "checking" },
      sourceAliases: [
        {
          source: "monarch",
          alias: "Synthetic Checking Transfer B (...4444)",
          externalAccountId: "syn-mon-chk-b",
        },
      ],
    });
    const transferPending = await recordMonarchRow({
      fingerprint: "syn-xfer-refresh-pending",
      providerTransactionId: "mon-xfer-refresh-1",
      providerAccountId: "syn-mon-chk-a",
      accountDescriptor: "Synthetic Checking Transfer A (...3333)",
      statementDate: "2026-10-05",
      providerAmount: -120,
      merchant: "Synthetic Bank Move",
      rawDescription: "SYN BANK MOVE",
      sourceCategory: "Transfer",
      providerStatus: "pending",
      dateKind: "posted",
      observedAt: "2026-10-05T10:00:00.000Z",
    });
    const transferBooked = await decideStatement(
      ctx.db,
      ctx.actor,
      statementDecisionInput.parse({
        observationId: transferPending!.shortcode,
        accountId: checkingA.output.id,
        application: { action: "create", kindOverride: "account_transfer" },
      }),
    );
    expect(transferBooked.status).toBe("applied");

    await createLedgerTransfer(
      ctx.db,
      {
        fromPartyId: memberA.output.id,
        toPartyId: memberA.output.id,
        amount: 120,
        date: "2026-10-05",
        notes: null,
        sourceClaims: null,
        evidenceTransactionIds: [transferBooked.transactionId!],
      },
      ctx.actor,
    );

    const transferPosted = await recordMonarchRow({
      fingerprint: "syn-xfer-refresh-posted",
      providerTransactionId: "mon-xfer-refresh-1",
      providerAccountId: "syn-mon-chk-a",
      accountDescriptor: "Synthetic Checking Transfer A (...3333)",
      statementDate: "2026-10-07",
      providerAmount: -120,
      merchant: "Synthetic Bank Move",
      rawDescription: "SYN BANK MOVE POSTED",
      sourceCategory: "Transfer",
      providerStatus: "posted",
      dateKind: "posted",
      observedAt: "2026-10-07T10:00:00.000Z",
    });

    // Point accountId decision at checkingB -> replay keeps checkingA and still promotes to posted.
    await q.insert(decision).values({
      channel: "assignment",
      subject: `bank:${transferPending!.eventId}`,
      slot: "accountId",
      field: "accountId",
      kind: "set",
      value: checkingB.output.id,
      other: null,
      actorKind: "member",
      actorId: ctx.actor.userId,
    });
    const promotedTransfer = await reconcileBankTransaction(
      ctx.db,
      transferPosted!.id,
      { actor: ctx.actor },
    );
    expect(promotedTransfer).toMatchObject({
      kind: "updated",
      changed: true,
    });
    const [xferPromoted] = await q
      .select()
      .from(financialTransaction)
      .where(eq(financialTransaction.shortcode, transferBooked.transactionId!));
    expect(xferPromoted).toMatchObject({
      accountId: checkingA.entityId,
      status: "posted",
      postedDate: "2026-10-07",
    });

    // 3. createBankTransactions attaching to an existing transaction syncs bank:<event>'s
    // kind slot to the surviving transaction's kind even when an older conflicting decision existed (I1).
    const existingPur = await createRepoEntity(ctx, "purchase", {
      vendorId: vendorRow.output.id,
      date: "2026-10-10",
      purchaserOverrideId: memberB.output.id,
      defaultTrade: "other",
    });
    await createRepoEntity(ctx, "expense", {
      purchaseId: existingPur.output.id,
      name: "Synthetic Attach Clear Item",
      cost: 55,
      date: "2026-10-10",
    });
    const existingPending = await createRepoEntity(
      ctx,
      "financialTransaction",
      {
        accountId: cardB.output.id,
        kind: "purchase",
        status: "pending",
        amount: 55,
        transactionDate: "2026-10-10",
        merchant: "Synthetic Provisions",
        rawDescription: "SYN PROVISIONS 55",
        purchaseId: existingPur.output.id,
      },
    );
    const attachObsPending = await recordMonarchRow({
      fingerprint: "syn-cbt-attach-pending",
      providerTransactionId: "mon-cbt-attach-1",
      providerAccountId: "syn-mon-acct-b",
      accountDescriptor: "Synthetic Card Beta (...2222)",
      statementDate: "2026-10-10",
      providerAmount: -55,
      merchant: "Synthetic Provisions",
      rawDescription: "SYN PROVISIONS 55",
      providerStatus: "pending",
      dateKind: "posted",
      observedAt: "2026-10-10T10:00:00.000Z",
    });
    await q.insert(decision).values({
      channel: "assignment",
      subject: `bank:${attachObsPending!.eventId}`,
      slot: "kind",
      field: "kind",
      kind: "set",
      value: "account_transfer",
      other: null,
      actorKind: "member",
      actorId: ctx.actor.userId,
    });
    const [attachedViaCbt] = await createBankTransactions(
      ctx.db,
      [
        {
          accountId: cardB.entityId,
          data: {
            kind: "fee",
            proofTier: "proven",
            status: "pending",
            amount: 55,
            transactionDate: "2026-10-10",
            postedDate: null,
            merchant: "Synthetic Provisions",
            rawDescription: "SYN PROVISIONS 55",
            sourceCategory: null,
            notes: null,
            purchaseId: null,
            allocations: [],
            sourceRefs: [
              { source: "monarch", externalId: attachObsPending!.shortcode },
            ],
            merchantVendorId: null,
            itemizationExpectation: null,
          },
        },
      ],
      ctx.actor,
    );
    expect(attachedViaCbt?.id).toBe(existingPending.entityId);

    const attachObsPosted = await recordMonarchRow({
      fingerprint: "syn-cbt-attach-posted",
      providerTransactionId: "mon-cbt-attach-1",
      providerAccountId: "syn-mon-acct-b",
      accountDescriptor: "Synthetic Card Beta (...2222)",
      statementDate: "2026-10-12",
      providerAmount: -55,
      merchant: "Synthetic Provisions",
      rawDescription: "SYN PROVISIONS 55 POSTED",
      providerStatus: "posted",
      dateKind: "posted",
      observedAt: "2026-10-12T10:00:00.000Z",
    });
    const replayAfterCbt = await reconcileBankTransaction(
      ctx.db,
      attachObsPosted!.id,
      { actor: ctx.actor },
    );
    expect(replayAfterCbt).toMatchObject({ kind: "updated", changed: true });
    const [afterCbtRow] = await q
      .select()
      .from(financialTransaction)
      .where(eq(financialTransaction.id, existingPending.entityId));
    expect(afterCbtRow).toMatchObject({
      kind: "purchase",
      status: "posted",
      postedDate: "2026-10-12",
    });
  });

  it("refuses transfer-evidence amount/status/void changes and unallocated sign flips in decideStatement while allowing no-op updates", async () => {
    const { memberA, cardA } = await seedBasics();
    const q = getDb(ctx.db);

    const transferChecking = await createRepoEntity(ctx, "financialAccount", {
      name: "Synthetic Checking Evidence",
      ledgerPartyId: memberA.output.id,
      identity: { kind: "bank_account", accountType: "checking" },
      sourceAliases: [
        {
          source: "monarch",
          alias: "Synthetic Checking Evidence (...5555)",
          externalAccountId: "syn-mon-ev-chk",
        },
      ],
    });
    const transferLeg = await createRepoEntity(ctx, "financialTransaction", {
      accountId: transferChecking.output.id,
      kind: "account_transfer",
      status: "pending",
      amount: 100,
      transactionDate: "2026-10-20",
      merchant: "Synthetic Transfer Leg",
      rawDescription: "SYN TRANSFER LEG",
    });
    await createLedgerTransfer(
      ctx.db,
      {
        fromPartyId: memberA.output.id,
        toPartyId: memberA.output.id,
        amount: 100,
        date: "2026-10-20",
        notes: null,
        sourceClaims: null,
        evidenceTransactionIds: [transferLeg.output.id],
      },
      ctx.actor,
    );

    // 1. fields: ["amount"] that actually changes amount on a transfer leg refuses atomically.
    const diffAmountObs = await recordMonarchRow({
      fingerprint: "syn-ev-diff-amount",
      providerTransactionId: "mon-ev-diff-amount",
      providerAccountId: "syn-mon-ev-chk",
      accountDescriptor: "Synthetic Checking Evidence (...5555)",
      statementDate: "2026-10-20",
      providerAmount: -115,
      merchant: "Synthetic Transfer Leg",
      rawDescription: "SYN TRANSFER LEG 115",
      providerStatus: "pending",
    });
    await expect(
      decideStatement(
        ctx.db,
        ctx.actor,
        statementDecisionInput.parse({
          observationId: diffAmountObs!.shortcode,
          accountId: transferChecking.output.id,
          application: {
            action: "attach",
            transactionId: transferLeg.output.id,
            fields: ["amount"],
          },
        }),
      ),
    ).rejects.toMatchObject({
      reason: "CONSTRAINT_VIOLATION",
      message: expect.stringMatching(/ledger-transfer evidence/i),
    });
    expect(
      await q
        .select()
        .from(decision)
        .where(eq(decision.subject, `bank:${diffAmountObs!.eventId}`)),
    ).toHaveLength(0);

    // 2. fields: ["status"] on a pending transfer leg (same amount and account) SUCCEEDS
    // and promotes pending -> posted (A4).
    const postedStatusObs = await recordMonarchRow({
      fingerprint: "syn-ev-posted-status",
      providerTransactionId: "mon-ev-posted-status",
      providerAccountId: "syn-mon-ev-chk",
      accountDescriptor: "Synthetic Checking Evidence (...5555)",
      statementDate: "2026-10-21",
      providerAmount: -100,
      merchant: "Synthetic Transfer Leg",
      rawDescription: "SYN TRANSFER LEG POSTED",
      providerStatus: "posted",
    });
    const promotedAttach = await decideStatement(
      ctx.db,
      ctx.actor,
      statementDecisionInput.parse({
        observationId: postedStatusObs!.shortcode,
        accountId: transferChecking.output.id,
        application: {
          action: "attach",
          transactionId: transferLeg.output.id,
          fields: ["status"],
        },
      }),
    );
    expect(promotedAttach).toMatchObject({
      status: "applied",
      transactionId: transferLeg.output.id,
      gaps: [],
    });
    const [legAfterStatusPromote] = await q
      .select()
      .from(financialTransaction)
      .where(eq(financialTransaction.id, transferLeg.entityId));
    expect(legAfterStatusPromote?.status).toBe("posted");

    // 3. No-op fields: ["amount", "status"] (same amount, same status) on the transfer leg SUCCEEDS.
    const sameObs = await recordMonarchRow({
      fingerprint: "syn-ev-same-noop",
      providerTransactionId: "mon-ev-same-noop",
      providerAccountId: "syn-mon-ev-chk",
      accountDescriptor: "Synthetic Checking Evidence (...5555)",
      statementDate: "2026-10-20",
      providerAmount: -100,
      merchant: "Synthetic Transfer Leg",
      rawDescription: "SYN TRANSFER LEG SAME",
      providerStatus: "posted",
    });
    const noopAttach = await decideStatement(
      ctx.db,
      ctx.actor,
      statementDecisionInput.parse({
        observationId: sameObs!.shortcode,
        accountId: transferChecking.output.id,
        application: {
          action: "attach",
          transactionId: transferLeg.output.id,
          fields: ["amount", "status"],
        },
      }),
    );
    expect(noopAttach).toMatchObject({
      status: "applied",
      transactionId: transferLeg.output.id,
      gaps: [],
    });

    // 4. action: "void" on the now-accepted transfer leg refuses atomically.
    await expect(
      decideStatement(
        ctx.db,
        ctx.actor,
        statementDecisionInput.parse({
          observationId: sameObs!.shortcode,
          accountId: transferChecking.output.id,
          application: { action: "void" },
        }),
      ),
    ).rejects.toMatchObject({
      reason: "CONSTRAINT_VIOLATION",
      message: expect.stringMatching(/ledger-transfer evidence/i),
    });
    const [legAfterVoidRefusal] = await q
      .select()
      .from(financialTransaction)
      .where(eq(financialTransaction.id, transferLeg.entityId));
    expect(legAfterVoidRefusal?.status).toBe("posted");

    // 5. Re-voiding an already-void transaction changes nothing and succeeds.
    const alreadyVoidObs = await recordMonarchRow({
      fingerprint: "syn-already-void",
      providerTransactionId: "mon-already-void",
      statementDate: "2026-10-22",
      providerAmount: -18,
      merchant: "Synthetic Void Shop",
      rawDescription: "SYN VOID SHOP",
    });
    const firstVoid = await decideStatement(
      ctx.db,
      ctx.actor,
      statementDecisionInput.parse({
        observationId: alreadyVoidObs!.shortcode,
        accountId: cardA.output.id,
        application: { action: "void", kindOverride: "purchase" },
      }),
    );
    expect(firstVoid.status).toBe("applied");
    const secondVoid = await decideStatement(
      ctx.db,
      ctx.actor,
      statementDecisionInput.parse({
        observationId: alreadyVoidObs!.shortcode,
        accountId: cardA.output.id,
        application: { action: "void" },
      }),
    );
    expect(secondVoid).toMatchObject({
      status: "applied",
      transactionId: firstVoid.transactionId,
    });

    // 6. fields: ["amount"] without kindOverride flipping the sign of an unallocated
    // purchase, fee, or refund refuses atomically.
    for (const testCase of [
      {
        kind: "purchase" as const,
        initialAmount: 35,
        incomingProviderAmount: 35,
        expectedPattern: /positive/i,
      },
      {
        kind: "fee" as const,
        initialAmount: 12,
        incomingProviderAmount: 12,
        expectedPattern: /positive/i,
      },
      {
        kind: "refund" as const,
        initialAmount: -25,
        incomingProviderAmount: -25,
        expectedPattern: /negative/i,
      },
    ]) {
      const tx = await createRepoEntity(ctx, "financialTransaction", {
        accountId: cardA.output.id,
        kind: testCase.kind,
        status: "posted",
        amount: testCase.initialAmount,
        transactionDate: "2026-10-23",
        postedDate: "2026-10-23",
        merchant: `Synthetic Sign Flip ${testCase.kind}`,
        rawDescription: `SYN SIGN FLIP ${testCase.kind}`,
      });
      const flipObs = await recordMonarchRow({
        fingerprint: `syn-flip-${testCase.kind}`,
        providerTransactionId: `mon-flip-${testCase.kind}`,
        statementDate: "2026-10-23",
        providerAmount: testCase.incomingProviderAmount,
        merchant: `Synthetic Sign Flip ${testCase.kind}`,
        rawDescription: `SYN SIGN FLIP ${testCase.kind}`,
      });
      await expect(
        decideStatement(
          ctx.db,
          ctx.actor,
          statementDecisionInput.parse({
            observationId: flipObs!.shortcode,
            accountId: cardA.output.id,
            application: {
              action: "attach",
              transactionId: tx.output.id,
              fields: ["amount"],
            },
          }),
        ),
      ).rejects.toMatchObject({
        reason: "CONSTRAINT_VIOLATION",
        message: expect.stringMatching(testCase.expectedPattern),
      });
      expect(
        await q
          .select()
          .from(decision)
          .where(eq(decision.subject, `bank:${flipObs!.eventId}`)),
      ).toHaveLength(0);
    }
  });

  it("handles review repro sequences: stale kind sync on attach/merge, false-success refusals, explicit account mismatch, and transfer-leg booking refusal", async () => {
    const { memberA, cardA, vendorRow } = await seedBasics();
    const q = getDb(ctx.db);

    const makeAllocated = async (
      amount: number,
      status: "pending" | "posted",
      date: string,
    ) => {
      const pur = await createRepoEntity(ctx, "purchase", {
        vendorId: vendorRow.output.id,
        date,
        purchaserOverrideId: memberA.output.id,
        defaultTrade: "other",
      });
      await createRepoEntity(ctx, "expense", {
        purchaseId: pur.output.id,
        name: "Synthetic Repro Item",
        cost: amount,
        date,
      });
      return createRepoEntity(ctx, "financialTransaction", {
        accountId: cardA.output.id,
        kind: "purchase",
        status,
        amount,
        transactionDate: date,
        ...(status === "posted" ? { postedDate: date } : {}),
        merchant: "Synthetic Provisions",
        rawDescription: "SYN PROVISIONS",
        purchaseId: pur.output.id,
      });
    };

    // A1 & A2: waiting create stores kindOverride="account_transfer" (unmapped account);
    // later attach without override (equal amount AND mismatched amount) syncs bank:<event>
    // to the target's kind and leaves the target's kind and allocations intact.
    for (const [tag, obsAmount] of [
      ["a1", -42],
      ["a2", -43],
    ] as const) {
      const tx = await makeAllocated(42, "posted", "2026-11-01");
      const obs = await recordMonarchRow({
        fingerprint: `syn-repro-${tag}`,
        providerTransactionId: `mon-repro-${tag}`,
        providerAccountId: `unmapped-${tag}`,
        accountDescriptor: "Unmapped Account (...9999)",
        statementDate: "2026-11-01",
        providerAmount: obsAmount,
        merchant: "Synthetic Provisions",
        rawDescription: "SYN PROVISIONS",
      });
      const waited = await decideStatement(
        ctx.db,
        ctx.actor,
        statementDecisionInput.parse({
          observationId: obs!.shortcode,
          application: { action: "create", kindOverride: "account_transfer" },
        }),
      );
      expect(waited.status).toBe("waiting");

      const attached = await decideStatement(
        ctx.db,
        ctx.actor,
        statementDecisionInput.parse({
          observationId: obs!.shortcode,
          application: {
            action: "attach",
            transactionId: tx.output.id,
            fields: [],
          },
        }),
      );
      expect(attached).toMatchObject({
        status: "applied",
        transactionId: tx.output.id,
        gaps: [],
      });
      const [afterTx] = await q
        .select()
        .from(financialTransaction)
        .where(eq(financialTransaction.id, tx.entityId));
      expect(afterTx?.kind).toBe("purchase");
      const liveAllocs = await q
        .select()
        .from(financialTransactionAllocation)
        .where(
          and(
            eq(financialTransactionAllocation.transactionId, tx.entityId),
            notDeleted(financialTransactionAllocation),
          ),
        );
      expect(liveAllocs).toHaveLength(1);
    }

    // D1 & D2: stale account_transfer kind + attach with fields:["amount"] on allocated (D1)
    // and booked-only (D2) transactions never corrupts kind to account_transfer.
    const d1Tx = await makeAllocated(42, "posted", "2026-11-02");
    const d1Obs = await recordMonarchRow({
      fingerprint: "syn-repro-d1",
      providerTransactionId: "mon-repro-d1",
      statementDate: "2026-11-02",
      providerAmount: -43,
      merchant: "Synthetic Provisions",
      rawDescription: "SYN PROVISIONS",
    });
    await q.insert(decision).values({
      channel: "assignment",
      subject: `bank:${d1Obs!.eventId}`,
      slot: "kind",
      field: "kind",
      kind: "set",
      value: "account_transfer",
      other: null,
      actorKind: "member",
      actorId: ctx.actor.userId,
    });
    await expect(
      decideStatement(
        ctx.db,
        ctx.actor,
        statementDecisionInput.parse({
          observationId: d1Obs!.shortcode,
          accountId: cardA.output.id,
          application: {
            action: "attach",
            transactionId: d1Tx.output.id,
            fields: ["amount"],
          },
        }),
      ),
    ).rejects.toMatchObject({ reason: "CONSTRAINT_VIOLATION" });
    const [d1After] = await q
      .select()
      .from(financialTransaction)
      .where(eq(financialTransaction.id, d1Tx.entityId));
    expect(d1After).toMatchObject({ kind: "purchase", amount: 4_200n });

    const d2Tx = await createRepoEntity(ctx, "financialTransaction", {
      accountId: cardA.output.id,
      kind: "purchase",
      status: "posted",
      amount: 42,
      transactionDate: "2026-11-03",
      postedDate: "2026-11-03",
      merchant: "Synthetic Provisions",
      rawDescription: "SYN PROVISIONS",
    });
    const d2Exp = await createRepoEntity(ctx, "expense", {
      name: "Synthetic Booked D2",
      cost: 42,
      date: "2026-11-03",
      trade: "other",
    });
    await q
      .update(expense)
      .set({ bookingTransactionCode: d2Tx.output.id })
      .where(eq(expense.id, d2Exp.entityId));
    const d2Obs = await recordMonarchRow({
      fingerprint: "syn-repro-d2",
      providerTransactionId: "mon-repro-d2",
      providerAccountId: "unmapped-d2",
      accountDescriptor: "Unmapped Account (...9999)",
      statementDate: "2026-11-03",
      providerAmount: -43,
      merchant: "Synthetic Provisions",
      rawDescription: "SYN PROVISIONS",
    });
    await decideStatement(
      ctx.db,
      ctx.actor,
      statementDecisionInput.parse({
        observationId: d2Obs!.shortcode,
        application: { action: "create", kindOverride: "account_transfer" },
      }),
    );
    const d2Res = await decideStatement(
      ctx.db,
      ctx.actor,
      statementDecisionInput.parse({
        observationId: d2Obs!.shortcode,
        application: {
          action: "attach",
          transactionId: d2Tx.output.id,
          fields: ["amount"],
        },
      }),
    );
    expect(d2Res).toMatchObject({
      status: "applied",
      transactionId: d2Tx.output.id,
    });
    const [d2After] = await q
      .select()
      .from(financialTransaction)
      .where(eq(financialTransaction.id, d2Tx.entityId));
    expect(d2After).toMatchObject({ kind: "purchase", amount: 4_300n });

    // A3: attach with explicit accountId on another account to a transfer leg throws
    // CONSTRAINT_VIOLATION naming the leg and leaves no claim or Decision behind.
    const chkA = await createRepoEntity(ctx, "financialAccount", {
      name: "Synthetic Repro Chk A",
      ledgerPartyId: memberA.output.id,
      identity: { kind: "bank_account", accountType: "checking" },
      sourceAliases: [
        {
          source: "monarch",
          alias: "Synthetic Repro Chk A (...7777)",
          externalAccountId: "syn-repro-chk-a",
        },
      ],
    });
    const chkB = await createRepoEntity(ctx, "financialAccount", {
      name: "Synthetic Repro Chk B",
      ledgerPartyId: memberA.output.id,
      identity: { kind: "bank_account", accountType: "checking" },
      sourceAliases: [
        {
          source: "monarch",
          alias: "Synthetic Repro Chk B (...8888)",
          externalAccountId: "syn-repro-chk-b",
        },
      ],
    });
    const a3Leg = await createRepoEntity(ctx, "financialTransaction", {
      accountId: chkA.output.id,
      kind: "account_transfer",
      status: "pending",
      amount: 100,
      transactionDate: "2026-11-04",
      merchant: "Synthetic Leg",
      rawDescription: "SYN LEG",
    });
    await createLedgerTransfer(
      ctx.db,
      {
        fromPartyId: memberA.output.id,
        toPartyId: memberA.output.id,
        amount: 100,
        date: "2026-11-04",
        notes: null,
        sourceClaims: null,
        evidenceTransactionIds: [a3Leg.output.id],
      },
      ctx.actor,
    );
    const a3Obs = await recordMonarchRow({
      fingerprint: "syn-repro-a3",
      providerTransactionId: "mon-repro-a3",
      providerAccountId: "syn-repro-chk-b",
      accountDescriptor: "Synthetic Repro Chk B (...8888)",
      statementDate: "2026-11-04",
      providerAmount: -100,
      merchant: "Synthetic Leg",
      rawDescription: "SYN LEG",
    });
    await expect(
      decideStatement(
        ctx.db,
        ctx.actor,
        statementDecisionInput.parse({
          observationId: a3Obs!.shortcode,
          accountId: chkB.output.id,
          application: {
            action: "attach",
            transactionId: a3Leg.output.id,
            fields: [],
          },
        }),
      ),
    ).rejects.toMatchObject({
      reason: "CONSTRAINT_VIOLATION",
      message: expect.stringContaining(a3Leg.output.id),
    });
    const [a3Occ] = await q
      .select()
      .from(sourceTransactionRecord)
      .where(eq(sourceTransactionRecord.id, a3Obs!.eventId));
    expect(a3Occ?.acceptedTransactionId).toBeNull();
    expect(
      await q
        .select()
        .from(decision)
        .where(eq(decision.subject, `bank:${a3Obs!.eventId}`)),
    ).toHaveLength(0);

    // B1: create with kindOverride="account_transfer" that auto-attaches to an allocated
    // purchase twin throws CONSTRAINT_VIOLATION naming the twin and rolls back cleanly.
    const b1Tx = await makeAllocated(55, "pending", "2026-11-05");
    const b1Obs = await recordMonarchRow({
      fingerprint: "syn-repro-b1",
      providerTransactionId: "mon-repro-b1",
      statementDate: "2026-11-05",
      providerAmount: -55,
      merchant: "Synthetic Provisions",
      rawDescription: "SYN PROVISIONS",
      providerStatus: "pending",
    });
    await expect(
      decideStatement(
        ctx.db,
        ctx.actor,
        statementDecisionInput.parse({
          observationId: b1Obs!.shortcode,
          accountId: cardA.output.id,
          application: { action: "create", kindOverride: "account_transfer" },
        }),
      ),
    ).rejects.toMatchObject({
      reason: "CONSTRAINT_VIOLATION",
      message: expect.stringContaining(b1Tx.output.id),
    });
    const [b1Occ] = await q
      .select()
      .from(sourceTransactionRecord)
      .where(eq(sourceTransactionRecord.id, b1Obs!.eventId));
    expect(b1Occ?.acceptedTransactionId).toBeNull();
    expect(
      await q
        .select()
        .from(decision)
        .where(eq(decision.subject, `bank:${b1Obs!.eventId}`)),
    ).toHaveLength(0);

    // B2: create with sign-conflicting kindOverride="purchase" on a negative inflow throws
    // CONSTRAINT_VIOLATION and rolls back (no transaction, no decision).
    const b2Obs = await recordMonarchRow({
      fingerprint: "syn-repro-b2",
      providerTransactionId: "mon-repro-b2",
      statementDate: "2026-11-06",
      providerAmount: 55,
      merchant: "Synthetic Provisions",
      rawDescription: "SYN PROVISIONS",
      providerStatus: "pending",
    });
    await expect(
      decideStatement(
        ctx.db,
        ctx.actor,
        statementDecisionInput.parse({
          observationId: b2Obs!.shortcode,
          accountId: cardA.output.id,
          application: { action: "create", kindOverride: "purchase" },
        }),
      ),
    ).rejects.toMatchObject({
      reason: "CONSTRAINT_VIOLATION",
      message: expect.stringMatching(/purchase amounts must be positive/i),
    });
    const [b2Occ] = await q
      .select()
      .from(sourceTransactionRecord)
      .where(eq(sourceTransactionRecord.id, b2Obs!.eventId));
    expect(b2Occ?.acceptedTransactionId).toBeNull();
    expect(
      await q
        .select()
        .from(decision)
        .where(eq(decision.subject, `bank:${b2Obs!.eventId}`)),
    ).toHaveLength(0);

    // G1: created as account_transfer -> corrected to purchase -> merged into pending
    // allocated purchase -> posted replay promotes cleanly with kind="purchase".
    const g1Obs = await recordMonarchRow({
      fingerprint: "syn-repro-g1",
      providerTransactionId: "mon-repro-g1",
      statementDate: "2026-11-07",
      providerAmount: -58,
      merchant: "Synthetic Provisions",
      rawDescription: "SYN PROVISIONS",
      providerStatus: "pending",
      observedAt: "2026-11-07T10:00:00.000Z",
    });
    const g1Created = await decideStatement(
      ctx.db,
      ctx.actor,
      statementDecisionInput.parse({
        observationId: g1Obs!.shortcode,
        accountId: cardA.output.id,
        application: { action: "create", kindOverride: "account_transfer" },
      }),
    );
    await updateFinancialTransactions(
      ctx.db,
      [{ shortcode: g1Created.transactionId!, data: { kind: "purchase" } }],
      ctx.actor,
    );
    const g1Keeper = await makeAllocated(58, "pending", "2026-11-08");
    await mergeFinancialTransactionsCore(
      ctx.db,
      { keepId: g1Keeper.output.id, mergeIds: [g1Created.transactionId!] },
      ctx.actor,
    );
    const g1Posted = await recordMonarchRow({
      fingerprint: "syn-repro-g1p",
      providerTransactionId: "mon-repro-g1",
      statementDate: "2026-11-09",
      providerAmount: -58,
      merchant: "Synthetic Provisions",
      rawDescription: "SYN PROVISIONS",
      providerStatus: "posted",
      observedAt: "2026-11-09T10:00:00.000Z",
    });
    const g1Replay = await reconcileBankTransaction(ctx.db, g1Posted!.id, {
      actor: ctx.actor,
    });
    expect(g1Replay).toMatchObject({ kind: "updated", changed: true });
    const [g1After] = await q
      .select()
      .from(financialTransaction)
      .where(eq(financialTransaction.id, g1Keeper.entityId));
    expect(g1After).toMatchObject({ kind: "purchase", status: "posted" });

    // H1: book with kindOverride="purchase" + booking.purchaseId on a transfer leg
    // throws CONSTRAINT_VIOLATION and rolls back completely.
    const h1Obs = await recordMonarchRow({
      fingerprint: "syn-repro-h1",
      providerTransactionId: "mon-repro-h1",
      providerAccountId: "syn-repro-chk-a",
      accountDescriptor: "Synthetic Repro Chk A (...7777)",
      statementDate: "2026-11-10",
      providerAmount: -130,
      merchant: "Synthetic Provisions",
      rawDescription: "SYN PROVISIONS",
    });
    const h1Created = await decideStatement(
      ctx.db,
      ctx.actor,
      statementDecisionInput.parse({
        observationId: h1Obs!.shortcode,
        accountId: chkA.output.id,
        application: { action: "create", kindOverride: "account_transfer" },
      }),
    );
    await createLedgerTransfer(
      ctx.db,
      {
        fromPartyId: memberA.output.id,
        toPartyId: memberA.output.id,
        amount: 130,
        date: "2026-11-10",
        notes: null,
        sourceClaims: null,
        evidenceTransactionIds: [h1Created.transactionId!],
      },
      ctx.actor,
    );
    const h1Pur = await createRepoEntity(ctx, "purchase", {
      vendorId: vendorRow.output.id,
      date: "2026-11-10",
      purchaserOverrideId: memberA.output.id,
      defaultTrade: "other",
    });
    await createRepoEntity(ctx, "expense", {
      purchaseId: h1Pur.output.id,
      name: "Synthetic H1 Item",
      cost: 130,
      date: "2026-11-10",
    });
    await expect(
      decideStatement(
        ctx.db,
        ctx.actor,
        statementDecisionInput.parse({
          observationId: h1Obs!.shortcode,
          application: {
            action: "book",
            kindOverride: "purchase",
            booking: { purchaseId: h1Pur.output.id },
          },
        }),
      ),
    ).rejects.toMatchObject({
      reason: "CONSTRAINT_VIOLATION",
      message: expect.stringMatching(/ledger-transfer evidence/i),
    });
    const [h1After] = await q
      .select()
      .from(financialTransaction)
      .where(eq(financialTransaction.shortcode, h1Created.transactionId!));
    expect(h1After?.kind).toBe("account_transfer");
    expect(h1After?.ledgerTransferId).not.toBeNull();
    const h1Allocs = await q
      .select()
      .from(financialTransactionAllocation)
      .where(
        and(
          eq(financialTransactionAllocation.transactionId, h1After!.id),
          notDeleted(financialTransactionAllocation),
        ),
      );
    expect(h1Allocs).toHaveLength(0);

    // Failed attach (e.g. attaching to a void transaction) throws CONSTRAINT_VIOLATION
    // and leaves no acceptedTransactionId claim or Decision behind.
    const voidTarget = await createRepoEntity(ctx, "financialTransaction", {
      accountId: cardA.output.id,
      kind: "purchase",
      status: "void",
      amount: 19,
      transactionDate: "2026-11-11",
      merchant: "Synthetic Void Target",
      rawDescription: "SYN VOID TARGET",
    });
    const voidAttachObs = await recordMonarchRow({
      fingerprint: "syn-repro-void-attach",
      providerTransactionId: "mon-repro-void-attach",
      statementDate: "2026-11-11",
      providerAmount: -19,
      merchant: "Synthetic Void Target",
      rawDescription: "SYN VOID TARGET",
    });
    await expect(
      decideStatement(
        ctx.db,
        ctx.actor,
        statementDecisionInput.parse({
          observationId: voidAttachObs!.shortcode,
          accountId: cardA.output.id,
          application: {
            action: "attach",
            transactionId: voidTarget.output.id,
            fields: [],
          },
        }),
      ),
    ).rejects.toMatchObject({
      reason: "CONSTRAINT_VIOLATION",
      message: expect.stringMatching(/accepted_transaction_inactive/i),
    });
    const [voidAttachOcc] = await q
      .select()
      .from(sourceTransactionRecord)
      .where(eq(sourceTransactionRecord.id, voidAttachObs!.eventId));
    expect(voidAttachOcc?.acceptedTransactionId).toBeNull();
    expect(
      await q
        .select()
        .from(decision)
        .where(eq(decision.subject, `bank:${voidAttachObs!.eventId}`)),
    ).toHaveLength(0);
  });

  const provisionsRow = (
    id: string,
    over: Partial<Parameters<typeof recordMonarchRow>[0]> = {},
  ) =>
    recordMonarchRow({
      fingerprint: id,
      providerTransactionId: id,
      statementDate: "2026-10-10",
      providerAmount: -55,
      merchant: "Synthetic Provisions",
      rawDescription: "SYN PROVISIONS",
      ...over,
    });

  const transactionRow = async (shortcode: string) => {
    const rows = await getDb(ctx.db)
      .select()
      .from(financialTransaction)
      .where(
        eq(
          financialTransaction.shortcode,
          parseShortcodeFor("financialTransaction", shortcode),
        ),
      );
    return rows[0]!;
  };

  const acceptedTransactionId = async (eventId: string) => {
    const rows = await getDb(ctx.db)
      .select()
      .from(sourceTransactionRecord)
      .where(eq(sourceTransactionRecord.eventId, eventId as never));
    return rows.find((row) => row.id === row.eventId)?.acceptedTransactionId;
  };

  const provisionsTransaction = (
    accountId: string,
    date: string,
    over: Record<string, unknown> = {},
  ) =>
    createRepoEntity(ctx, "financialTransaction", {
      accountId,
      kind: "purchase",
      status: "posted",
      amount: 55,
      transactionDate: date,
      postedDate: date,
      merchant: "Synthetic Provisions",
      rawDescription: "SYN PROVISIONS",
      ...over,
    } as never);

  it("keeps a member's kind edit that waited behind a merge when the statement replays", async () => {
    const { cardA } = await seedBasics();
    const obs = await provisionsRow("syn-queue", {
      providerStatus: "pending",
      observedAt: "2026-10-10T10:00:00.000Z",
    });
    const created = await decideStatement(
      ctx.db,
      ctx.actor,
      statementDecisionInput.parse({
        observationId: obs!.shortcode,
        accountId: cardA.output.id,
        application: { action: "create", kindOverride: "account_transfer" },
      }),
    );
    await updateFinancialTransactions(
      ctx.db,
      [{ shortcode: created.transactionId!, data: { kind: "purchase" } }],
      ctx.actor,
    );
    const keeper = await provisionsTransaction(cardA.output.id, "2026-10-11", {
      status: "pending",
      postedDate: null,
    });

    let edit: Promise<unknown> | undefined;
    await withMoneyLock(ctx.db, async (tx) => {
      edit = updateFinancialTransactions(
        ctx.db,
        [{ shortcode: keeper.output.id, data: { kind: "fee" } }],
        ctx.actor,
      );
      // Let the edit start its transaction and queue on the money lock.
      await new Promise((resolve) => setTimeout(resolve, 400));
      await mergeFinancialTransactionsCore(
        tx,
        {
          keepId: keeper.output.id,
          mergeIds: [created.transactionId!],
        },
        ctx.actor,
      );
    });
    await edit;
    expect((await transactionRow(keeper.output.id)).kind).toBe("fee");

    const posted = await provisionsRow("syn-queue", {
      fingerprint: "syn-queue-posted",
      statementDate: "2026-10-12",
      observedAt: "2026-10-12T10:00:00.000Z",
    });
    await reconcileBankTransaction(ctx.db, posted!.id, { actor: ctx.actor });
    expect(await transactionRow(keeper.output.id)).toMatchObject({
      kind: "fee",
      status: "posted",
    });
  });

  it("refuses to report success when an ignored row belongs to another transaction", async () => {
    const { cardA } = await seedBasics();
    const first = await provisionsTransaction(cardA.output.id, "2026-10-10");
    const second = await provisionsTransaction(cardA.output.id, "2026-10-13");
    const obs = await provisionsRow("syn-ignored");
    const attach = (transactionId: string) =>
      decideStatement(
        ctx.db,
        ctx.actor,
        statementDecisionInput.parse({
          observationId: obs!.shortcode,
          application: { action: "attach", transactionId, fields: [] },
        }),
      );
    await attach(first.output.id);
    await withTransaction(ctx.db, (tx) =>
      updateSourceObservationJudgments(
        tx,
        [obs!.id],
        {
          disposition: "ignored",
          dispositionReason: "not_a_purchase",
          dispositionNote: "Synthetic",
        },
        ctx.actor,
      ),
    );

    await expect(attach(second.output.id)).rejects.toMatchObject({
      reason: "CONSTRAINT_VIOLATION",
    });
    expect(await acceptedTransactionId(obs!.eventId)).toBe(first.entityId);
  });

  it("accepts an existing transaction even when its Purchase still needs review", async () => {
    const { cardA, memberA, vendorRow } = await seedBasics();
    for (const orderId of ["SYN-1", "SYN-2"]) {
      const pur = await createRepoEntity(ctx, "purchase", {
        vendorId: vendorRow.output.id,
        date: "2026-10-10",
        purchaserOverrideId: memberA.output.id,
        defaultTrade: "other",
        orderId,
      });
      await createRepoEntity(ctx, "expense", {
        purchaseId: pur.output.id,
        name: `Synthetic ${orderId}`,
        cost: 55,
        date: "2026-10-10",
      });
    }
    const target = await provisionsTransaction(cardA.output.id, "2026-10-10");
    const obs = await provisionsRow("syn-accept");
    const listed = (await listSourceTransactionRecords(ctx.db, {})).data.find(
      (row) => row.id === obs!.shortcode,
    )!;
    const [owner] = await getDb(ctx.db)
      .select()
      .from(sourceTransactionRecord)
      .where(eq(sourceTransactionRecord.id, obs!.eventId));

    await withTransaction(ctx.db, (tx) =>
      resolveSourceIdentity(
        tx,
        obs!.id,
        {
          decision: "accept_existing",
          expectedDisposition: "open",
          expectedFactFingerprint: listed.factFingerprint,
          expectedOccurrenceVersion: owner!.version,
          expectedAcceptedTransactionId: null,
          historicalTransactionIds: [],
          accountId: cardA.output.id,
          transactionId: target.output.id,
          note: "Synthetic",
          judgment: { disposition: "open" },
        } as never,
        ctx.actor,
      ),
    );
    expect(await acceptedTransactionId(obs!.eventId)).toBe(target.entityId);
  });

  it("keeps the chosen link on an unclassified loan row while it waits, but refuses a kind it cannot apply", async () => {
    const { vendorRow } = await seedBasics();
    const household = await createRepoEntity(ctx, "ledgerParty", {
      name: "Synthetic Household",
      kind: "household",
    });
    const loan = await createRepoEntity(ctx, "financialAccount", {
      name: "Synthetic Loan",
      ledgerPartyId: household.output.id,
      providerVendorId: vendorRow.output.id,
      identity: { kind: "loan" },
      sourceAliases: [
        {
          source: "monarch",
          alias: "Synthetic Loan (...3333)",
          externalAccountId: "syn-loan",
        },
      ],
    });
    const adjustment = {
      merchant: "SYN MISC ADJ",
      rawDescription: "SYN MISC ADJ",
    };
    const target = await provisionsTransaction(loan.output.id, "2026-10-10", {
      kind: "account_transfer",
      ...adjustment,
    });
    const obs = await provisionsRow("syn-loan-row", {
      providerAccountId: "syn-loan",
      accountDescriptor: "Synthetic Loan (...3333)",
      providerStatus: "pending",
      observedAt: "2026-10-10T10:00:00.000Z",
      ...adjustment,
    });
    const attach = (kindOverride?: string, transactionId = target.output.id) =>
      decideStatement(
        ctx.db,
        ctx.actor,
        statementDecisionInput.parse({
          observationId: obs!.shortcode,
          application: {
            action: "attach",
            transactionId,
            fields: [],
            ...(kindOverride ? { kindOverride } : {}),
          },
        }),
      );

    await expect(attach("other")).rejects.toMatchObject({
      reason: "CONSTRAINT_VIOLATION",
    });
    expect(await acceptedTransactionId(obs!.eventId)).toBeNull();

    expect(await attach()).toMatchObject({
      status: "waiting",
      gaps: ["Loan movement requires review."],
    });
    expect(await acceptedTransactionId(obs!.eventId)).toBe(target.entityId);

    // Moving the held row to another transaction is refused, so the other
    // transaction's kind can't reach this one on a later replay.
    const other = await provisionsTransaction(loan.output.id, "2026-10-20", {
      ...adjustment,
    });
    await getDb(ctx.db)
      .insert(decision)
      .values({
        channel: "assignment",
        subject: `bank:${obs!.eventId}`,
        slot: "kind",
        field: "kind",
        kind: "set",
        value: "account_transfer",
        other: null,
        actorKind: "member",
        actorId: ctx.actor.userId,
      });
    await expect(attach(undefined, other.output.id)).rejects.toMatchObject({
      reason: "CONSTRAINT_VIOLATION",
    });
    const recognised = await provisionsRow("syn-loan-row", {
      fingerprint: "syn-loan-row-2",
      providerAccountId: "syn-loan",
      accountDescriptor: "Synthetic Loan (...3333)",
      merchant: "PROPERTY TAX",
      rawDescription: "PROPERTY TAX DISBURSEMENT",
      statementDate: "2026-10-12",
      observedAt: "2026-10-12T10:00:00.000Z",
    });
    await reconcileBankTransaction(ctx.db, recognised!.id, {
      actor: ctx.actor,
    });
    expect((await transactionRow(target.output.id)).kind).toBe(
      "account_transfer",
    );
  });

  it("says to change the matched transaction's kind when an unallocated twin has another kind", async () => {
    const { cardA } = await seedBasics();
    const twin = await provisionsTransaction(cardA.output.id, "2026-10-10", {
      kind: "other",
      status: "pending",
      postedDate: null,
    });
    const obs = await provisionsRow("syn-twin", { providerStatus: "pending" });
    await expect(
      decideStatement(
        ctx.db,
        ctx.actor,
        statementDecisionInput.parse({
          observationId: obs!.shortcode,
          accountId: cardA.output.id,
          application: { action: "create", kindOverride: "purchase" },
        }),
      ),
    ).rejects.toMatchObject({
      reason: "CONSTRAINT_VIOLATION",
      message: expect.stringContaining(
        "change that transaction's kind first, then retry",
      ),
    });
    expect((await transactionRow(twin.output.id)).kind).toBe("other");
  });
});
