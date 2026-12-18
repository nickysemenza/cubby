import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { recordSourceTransactionRecordsInput } from "@cubby/schemas/source-transaction-record";
import { statementDecisionInput } from "@cubby/schemas/statement-decision";
import { and, eq } from "drizzle-orm";
import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  expense,
  expenseAttribution,
  financialTransaction,
  financialTransactionAllocation,
  purchase,
  sourceTransactionRecord,
} from "~/server/db/schema";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";
import { deleteThroughKernel } from "~/server/testing/entity-kernel";

import { recordSourceTransactionRecords } from "./source-transaction-record";
import { decideStatement } from "./statement-decisions";
import { acceptStatementHistory } from "./statement-history";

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
    // existing expenses ($100) are already 100% settled. Booking onto the same
    // Purchase allocates the charge AND appends one balanced aggregate Expense
    // carrying spendingCategoryId + costType, without creating a bare duplicate Purchase.
    const extraTip = await recordMonarchRow({
      fingerprint: "syn-split-3",
      providerTransactionId: "mon-split-3",
      statementDate: "2026-05-03",
      providerAmount: -8,
      merchant: "Synthetic Provisions",
      rawDescription: "SYN PROVISIONS EXTRA TIP",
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
            spendingCategoryId: categoryRow.output.id,
            costType: "services",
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
    const tipExpense = expensesAfter.find((row) => row.cost === 800n);
    expect(tipExpense).toMatchObject({
      spendingCategoryId: categoryRow.entityId,
      costType: "services",
      bookingTransactionCode: res3.transactionId,
    });
    const allocsAfter = await q
      .select()
      .from(financialTransactionAllocation)
      .where(
        and(
          eq(financialTransactionAllocation.purchaseId, splitPurchase.entityId),
          notDeleted(financialTransactionAllocation),
        ),
      );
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
});
