import { createHash, randomUUID } from "node:crypto";

import { systemActor } from "@cubby/schemas/context";
import { parseEntityId, type PurchaseId } from "@cubby/schemas/identifiers";
import type { ExtractedOrderCandidate } from "@cubby/schemas/purchase-import";
import { and, eq, inArray, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { allocationIntegrityDefectSql } from "~/domains/financial-transaction/server/repo/financial-allocation-integrity";
import {
  commitSettlementAllocations,
  restoreSettlementAllocations,
  repointTransactionAllocations,
} from "~/domains/financial-transaction/server/repo/financial-transaction-allocations";
import { mergeFinancialTransactionsCore } from "~/domains/financial-transaction/server/repo/merge-financial-transactions";
import { createPurchaseEventRecord } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { mergeTwinFinancialTransactions } from "~/domains/financial-transaction/server/repo/reconcile-bank-transaction";
import { orderObservationFactKeys } from "~/domains/purchase-money/server/policy/payment-keys";
import {
  applyGroupedDuplicateSettlementReconcile,
  reconcilePurchaseOrder,
  undoGroupedDuplicateSettlementReconcile,
  undoOrderSettlementSetFold,
} from "~/domains/purchase-money/server/repo/reconcile-purchase-order";
import {
  deletePurchases,
  mergePurchases,
} from "~/domains/purchase/server/repo/purchase";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  auditLog,
  expense,
  externalSource,
  financialTransactionAllocation,
  purchase,
  sourceOrderObservation,
} from "~/server/db/schema";
import { findUnsettledOrdersWithBankDuplicatesDetailed } from "~/server/generic/problems/repo/unsettled-order-duplicates";

const sha256 = (value: string) =>
  createHash("sha256").update(value).digest("hex");

const ONE_HOUR_MS = 60 * 60 * 1000;

describe("Wave M1b: retired direct FinancialTransactionAllocation writers & owner helpers", () => {
  const ctx = withTestDb();

  async function seedMemberAndCard(suffix: string) {
    const member = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: `Synthetic Member ${suffix}`,
      kind: "member",
    });
    const account = await insertFieldsFixture(ctx.db, "financialAccount", {
      name: `Synthetic Card ${suffix}`,
      ledgerPartyId: member.id,
      identity: { kind: "credit_card", network: "visa" },
      cardNumbers: [
        {
          last4: "4242",
          kind: "primary",
          validFrom: null,
          validTo: null,
          note: null,
        },
      ],
    });
    return { member, account };
  }

  async function allocationDefects() {
    return getDb(ctx.db).execute(
      sql`SELECT ft.id FROM "FinancialTransaction" ft
          WHERE ft."deletedAt" IS NULL AND ${allocationIntegrityDefectSql("ft")}`,
      "objects",
    );
  }

  async function stampPurchasesBack(purchaseIds: readonly PurchaseId[]) {
    const past = new Date(Date.now() - ONE_HOUR_MS);
    await getDb(ctx.db)
      .update(purchase)
      .set({ updatedAt: past })
      .where(inArray(purchase.id, [...purchaseIds]));
    return past;
  }

  it("preserves allocation IDs, emits symmetric AuditLog, and touches old & new Purchase.updatedAt across grouped fold and undo", async () => {
    const db = getDb(ctx.db);
    const { member, account } = await seedMemberAndCard("Grouped");
    const store = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Cedar Hardware",
    });

    const order = await createPurchaseEventRecord(
      ctx.db,
      "purchase",
      {
        vendorId: store.id,
        date: "2026-04-10",
        orderId: "SYN-GRP-100",
        statedTotal: 6400n,
        purchaserOverrideId: member.id,
      },
      ctx.actor,
    );
    await createPurchaseEventRecord(
      ctx.db,
      "expense",
      {
        purchaseId: order.id,
        name: "Synthetic brass hinges",
        cost: 6400n,
        date: "2026-04-10",
        costType: "materials",
        trade: "other",
        lineKind: "principal",
        lineBasis: "item_line",
        economicRole: "vendor",
      },
      ctx.actor,
    );

    const lumpTx = await insertFieldsFixture(ctx.db, "financialTransaction", {
      accountId: account.id,
      kind: "purchase",
      status: "posted",
      transactionDate: "2026-04-11",
      postedDate: "2026-04-11",
      amount: 6400n,
      merchant: store.name,
      rawDescription: "SYNTHETIC CEDAR HARDWARE #01",
    });
    const lump = await createPurchaseEventRecord(
      ctx.db,
      "purchase",
      {
        vendorId: store.id,
        date: "2026-04-11",
        purchaserOverrideId: member.id,
      },
      ctx.actor,
    );
    await createPurchaseEventRecord(
      ctx.db,
      "expense",
      {
        purchaseId: lump.id,
        name: store.name,
        cost: 6400n,
        date: "2026-04-11",
        costType: "materials",
        trade: "other",
        lineKind: "principal",
        lineBasis: "allocation",
        economicRole: "vendor",
        bookingTransactionCode: lumpTx.shortcode,
      },
      ctx.actor,
    );
    const seeded = await commitSettlementAllocations(
      ctx.db,
      [
        {
          transactionId: lumpTx.id,
          next: [
            {
              purchaseId: lump.id,
              amountMinor: 6400n,
              confirmsMerchant: false,
            },
          ],
        },
      ],
      ctx.actor,
      { merchantConfirmation: "explicit" },
    );
    const origAllocId = seeded.allocationsByTransaction.get(lumpTx.id)![0]!.id;

    const beforeFold = await stampPurchasesBack([order.id, lump.id]);
    const [group] = await findUnsettledOrdersWithBankDuplicatesDetailed(
      ctx.db,
      { orderPurchaseId: order.id },
    );
    expect(group).toBeDefined();

    const reconciled = await applyGroupedDuplicateSettlementReconcile(
      ctx.db,
      ctx.actor,
      {
        orderPurchaseId: order.id,
        candidateKey: group!.item.candidates[0]!.candidateKey,
        expectedReviewDigest: group!.item.reviewDigest,
      },
    );

    const allocsAfterFold = await db
      .select()
      .from(financialTransactionAllocation)
      .where(
        and(
          eq(financialTransactionAllocation.transactionId, lumpTx.id),
          notDeleted(financialTransactionAllocation),
        ),
      );
    expect(allocsAfterFold).toHaveLength(1);
    expect(allocsAfterFold[0]!.id).toBe(origAllocId);
    expect(allocsAfterFold[0]!.purchaseId).toBe(order.id);
    expect(allocsAfterFold[0]!.amountMinor).toBe(6400n);

    const purchasesAfterFold = await db
      .select({ id: purchase.id, updatedAt: purchase.updatedAt })
      .from(purchase)
      .where(inArray(purchase.id, [order.id, lump.id]));
    for (const row of purchasesAfterFold) {
      expect(row.updatedAt.getTime()).toBeGreaterThan(beforeFold.getTime());
    }

    const txAuditsAfterFold = await db
      .select()
      .from(auditLog)
      .where(
        and(
          eq(auditLog.entityKind, "financialTransaction"),
          eq(auditLog.entityId, lumpTx.id),
        ),
      );
    expect(
      txAuditsAfterFold.map((entry) => entry.changes?.allocations),
    ).toContainEqual({
      from: [`${lump.shortcode}:64.00`],
      to: [`${order.shortcode}:64.00`],
    });
    expect(await allocationDefects()).toEqual([]);

    // Undo grouped fold: allocation ID stays identical, symmetric AuditLog emitted, both Purchases touched.
    const updatedAtBeforeUndo = new Map(
      purchasesAfterFold.map((row) => [row.id, row.updatedAt.getTime()]),
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    const undone = await undoGroupedDuplicateSettlementReconcile(
      ctx.db,
      ctx.actor,
      {
        orderPurchaseId: order.id,
        reconcileId: reconciled.reconcileId,
      },
    );
    expect(undone.restoredAllocations).toBe(1);

    const allocsAfterUndo = await db
      .select()
      .from(financialTransactionAllocation)
      .where(
        and(
          eq(financialTransactionAllocation.transactionId, lumpTx.id),
          notDeleted(financialTransactionAllocation),
        ),
      );
    expect(allocsAfterUndo).toHaveLength(1);
    expect(allocsAfterUndo[0]!.id).toBe(origAllocId);
    expect(allocsAfterUndo[0]!.purchaseId).toBe(lump.id);
    expect(allocsAfterUndo[0]!.confirmsMerchant).toBe(false);

    const purchasesAfterUndo = await db
      .select({ id: purchase.id, updatedAt: purchase.updatedAt })
      .from(purchase)
      .where(inArray(purchase.id, [order.id, lump.id]));
    for (const row of purchasesAfterUndo) {
      expect(row.updatedAt.getTime()).toBeGreaterThan(
        updatedAtBeforeUndo.get(row.id)!,
      );
    }

    const txAuditsAfterUndo = await db
      .select()
      .from(auditLog)
      .where(
        and(
          eq(auditLog.entityKind, "financialTransaction"),
          eq(auditLog.entityId, lumpTx.id),
        ),
      );
    expect(
      txAuditsAfterUndo.map((entry) => entry.changes?.allocations),
    ).toContainEqual({
      from: [`${order.shortcode}:64.00`],
      to: [`${lump.shortcode}:64.00`],
    });
    expect(await allocationDefects()).toEqual([]);
  });

  it("preserves bank-lump allocation ID, emits symmetric audits, and restores cleanly on multi-charge order fold undo", async () => {
    const db = getDb(ctx.db);
    const { member, account } = await seedMemberAndCard("MultiSet");
    const store = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Birch Supply",
    });

    await db
      .insert(externalSource)
      .values({ slug: "monarch", label: "Monarch" })
      .onConflictDoNothing();
    const importBatch = await insertFieldsFixture(ctx.db, "transactionImport", {
      source: "monarch",
      label: "synthetic-multi-set.csv",
      fingerprint: sha256("synthetic-multi-set"),
      dateKind: "posted",
    });
    const seedVerifiedTx = async (opts: {
      amountMinor: bigint;
      date: string;
      providerId: string;
      rawDescription: string;
    }) => {
      const ft = await insertFieldsFixture(ctx.db, "financialTransaction", {
        accountId: account.id,
        kind: "purchase",
        status: "posted",
        transactionDate: opts.date,
        postedDate: opts.date,
        amount: opts.amountMinor,
        merchant: store.name,
        rawDescription: opts.rawDescription,
      });
      const strId = parseEntityId("sourceTransactionRecord", randomUUID());
      await insertFieldsFixture(ctx.db, "sourceTransactionRecord", {
        id: strId,
        eventId: strId,
        source: "monarch",
        batchId: importBatch.id,
        identityScope: `monarch:${account.id}`,
        identityKind: "provider",
        providerIdentity: `${opts.providerId}:${strId}`,
        providerTransactionId: opts.providerId,
        accountId: account.id,
        accountDescriptor: store.name,
        statementDate: opts.date,
        amount: opts.amountMinor,
        providerAmount: opts.amountMinor,
        rawDescription: opts.rawDescription,
        providerStatus: "posted",
        factFingerprint: `${opts.providerId}:${strId}`,
        acceptedTransactionId: ft.id,
      });
      return ft;
    };

    // Leg 1: existing bank lump ($40.00) created via reconcilePurchaseOrder -> commitSettlementAllocations.
    const tx1 = await seedVerifiedTx({
      amountMinor: 4000n,
      date: "2026-05-02",
      providerId: "syn-m1b-leg-1",
      rawDescription: "SYNTHETIC BIRCH SUPPLY #1",
    });
    const lump1Result = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "transaction", transactionId: tx1.id },
      { actor: systemActor() },
    );
    expect(lump1Result.kind).toBe("created_from_transaction");
    if (lump1Result.kind !== "created_from_transaction") {
      throw new Error(
        `Expected created_from_transaction, got ${lump1Result.kind}`,
      );
    }
    const lump1 = { id: parseEntityId("purchase", lump1Result.purchaseId) };
    const lumpAllocId = lump1Result.allocationId;

    // Leg 2: unallocated posted charge ($25.00).
    const tx2 = await seedVerifiedTx({
      amountMinor: 2500n,
      date: "2026-05-03",
      providerId: "syn-m1b-leg-2",
      rawDescription: "SYNTHETIC BIRCH SUPPLY #2",
    });

    const obsId = randomUUID();
    const obsRow = {
      id: obsId,
      vendorId: store.id,
      orderKey: "SYN-MULTI-200",
      purchaseId: null,
      sourceKind: "vendor_export" as const,
      sourceExternalKey: "synthetic:multi-200",
      sourceClaimId: null,
      ledgerPartyId: member.id,
      extraction: {
        status: "ready" as const,
        candidate: {
          orderId: "SYN-MULTI-200",
          merchant: store.name,
          orderedAt: "2026-05-01",
          currency: "USD",
          sourceEvent: "confirmation" as const,
          printedGrandTotal: 65,
          lines: [
            { title: "Synthetic oak shelf", amount: 40, lineKind: "principal" },
            { title: "Synthetic brackets", amount: 25, lineKind: "principal" },
          ],
          payments: [
            {
              amount: 40,
              chargedAt: "2026-05-02T12:00:00.000Z",
              cardLastFour: "4242",
              tender: "card",
              description: "Leg 1",
            },
            {
              amount: 25,
              chargedAt: "2026-05-03T12:00:00.000Z",
              cardLastFour: "4242",
              tender: "card",
              description: "Leg 2",
            },
          ],
        } satisfies ExtractedOrderCandidate,
      },
    };
    await db.insert(sourceOrderObservation).values({
      ...obsRow,
      checksum: sha256("multi-200"),
      contentFingerprint: sha256("multi-200"),
      productBindings: [],
      factKeys: [
        `row:SourceOrderObservation:${obsId}`,
        ...orderObservationFactKeys(obsRow),
      ],
    });

    const folded = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: obsId },
      { actor: ctx.actor },
    );
    expect(folded.kind).toBe("merged_duplicate");
    if (folded.kind !== "merged_duplicate" || !folded.settlementFoldId) {
      throw new Error(`Expected settlement fold result, got ${folded.kind}`);
    }

    const survivorId = parseEntityId("purchase", folded.purchaseId);
    const tx1AllocAfterFold = await db
      .select()
      .from(financialTransactionAllocation)
      .where(
        and(
          eq(financialTransactionAllocation.transactionId, tx1.id),
          notDeleted(financialTransactionAllocation),
        ),
      );
    expect(tx1AllocAfterFold).toHaveLength(1);
    expect(tx1AllocAfterFold[0]!.id).toBe(lumpAllocId);
    expect(tx1AllocAfterFold[0]!.purchaseId).toBe(survivorId);

    const tx2AllocAfterFold = await db
      .select()
      .from(financialTransactionAllocation)
      .where(
        and(
          eq(financialTransactionAllocation.transactionId, tx2.id),
          notDeleted(financialTransactionAllocation),
        ),
      );
    expect(tx2AllocAfterFold).toHaveLength(1);
    expect(tx2AllocAfterFold[0]!.purchaseId).toBe(survivorId);
    const createdAllocId = tx2AllocAfterFold[0]!.id;

    // Normalized financialTransaction AuditLog emitted for tx2 via commitSettlementAllocations.
    const tx2AuditsAfterFold = await db
      .select()
      .from(auditLog)
      .where(
        and(
          eq(auditLog.entityKind, "financialTransaction"),
          eq(auditLog.entityId, tx2.id),
        ),
      );
    expect(
      tx2AuditsAfterFold.map((entry) => entry.changes?.allocations),
    ).toContainEqual({
      from: [],
      to: [`${folded.purchaseShortcode}:25.00`],
    });

    const purchasesBeforeUndo = await db
      .select({ id: purchase.id, updatedAt: purchase.updatedAt })
      .from(purchase)
      .where(inArray(purchase.id, [survivorId, lump1.id]));
    const updatedAtBeforeUndo = new Map(
      purchasesBeforeUndo.map((row) => [row.id, row.updatedAt.getTime()]),
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    const undone = await undoOrderSettlementSetFold(
      ctx.db,
      { purchaseId: survivorId, foldId: folded.settlementFoldId },
      ctx.actor,
    );
    expect(undone.removedAllocationIds).toEqual([createdAllocId]);

    // Leg 1 allocation restored in-place with original ID; leg 2 allocation cleanly hard-deleted.
    const [tx1Restored] = await db
      .select()
      .from(financialTransactionAllocation)
      .where(eq(financialTransactionAllocation.id, lumpAllocId));
    expect(tx1Restored?.purchaseId).toBe(lump1.id);
    expect(tx1Restored?.deletedAt).toBeNull();
    expect(tx1Restored?.confirmsMerchant).toBe(true);

    const tx2RemainingRows = await db
      .select()
      .from(financialTransactionAllocation)
      .where(eq(financialTransactionAllocation.id, createdAllocId));
    expect(tx2RemainingRows).toEqual([]);

    const touchedAfterUndo = await db
      .select({ id: purchase.id, updatedAt: purchase.updatedAt })
      .from(purchase)
      .where(inArray(purchase.id, [survivorId, lump1.id]));
    for (const row of touchedAfterUndo) {
      expect(row.updatedAt.getTime()).toBeGreaterThan(
        updatedAtBeforeUndo.get(row.id)!,
      );
    }
    expect(await allocationDefects()).toEqual([]);

    // Clean re-reconcile after undo proves no stale tombstone blocks convergence.
    const refolded = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: obsId },
      { actor: ctx.actor },
    );
    expect(refolded.kind).toBe("merged_duplicate");
    expect(await allocationDefects()).toEqual([]);
  });

  it("repoints twin allocations and dedupes duplicate transaction merges with exact conservation and AuditLog", async () => {
    const db = getDb(ctx.db);
    const { member, account } = await seedMemberAndCard("TxMerge");
    const store = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Alder Goods",
    });

    // Case A: Twin merge repoints loser allocation -> keeper preserving exact allocation ID.
    const purchaseA = await createPurchaseEventRecord(
      ctx.db,
      "purchase",
      {
        vendorId: store.id,
        date: "2026-06-01",
        purchaserOverrideId: member.id,
      },
      ctx.actor,
    );
    const keeperA = await insertFieldsFixture(ctx.db, "financialTransaction", {
      accountId: account.id,
      kind: "purchase",
      status: "posted",
      transactionDate: "2026-06-01",
      postedDate: "2026-06-02",
      amount: 4250n,
      merchant: store.name,
    });
    const loserA = await insertFieldsFixture(ctx.db, "financialTransaction", {
      accountId: account.id,
      kind: "purchase",
      status: "pending",
      transactionDate: "2026-06-01",
      postedDate: null,
      amount: 4250n,
      merchant: store.name,
    });
    const seededA = await commitSettlementAllocations(
      ctx.db,
      [
        {
          transactionId: loserA.id,
          next: [
            {
              purchaseId: purchaseA.id,
              amountMinor: 4250n,
              confirmsMerchant: true,
            },
          ],
        },
      ],
      ctx.actor,
      { merchantConfirmation: "explicit" },
    );
    const origAllocA = seededA.allocationsByTransaction.get(loserA.id)![0]!.id;

    const beforeTwin = await stampPurchasesBack([purchaseA.id]);
    const twinMerged = await mergeTwinFinancialTransactions(
      ctx.db,
      keeperA.id,
      loserA.id,
      ctx.actor,
    );
    expect(twinMerged.repointedAllocations).toBe(1);

    const [movedA] = await db
      .select()
      .from(financialTransactionAllocation)
      .where(eq(financialTransactionAllocation.id, origAllocA));
    expect(movedA?.transactionId).toBe(keeperA.id);
    expect(movedA?.purchaseId).toBe(purchaseA.id);
    expect(movedA?.amountMinor).toBe(4250n);

    const [purchaseAAfter] = await db
      .select({ updatedAt: purchase.updatedAt })
      .from(purchase)
      .where(eq(purchase.id, purchaseA.id));
    expect(purchaseAAfter!.updatedAt.getTime()).toBeGreaterThan(
      beforeTwin.getTime(),
    );

    const twinAudits = await db
      .select()
      .from(auditLog)
      .where(
        and(
          eq(auditLog.entityKind, "financialTransaction"),
          inArray(auditLog.entityId, [keeperA.id, loserA.id]),
        ),
      );
    expect(
      twinAudits
        .filter((entry) => entry.entityId === keeperA.id)
        .map((entry) => entry.changes?.allocations),
    ).toContainEqual({
      from: [],
      to: [`${purchaseA.shortcode}:42.50`],
    });
    expect(
      twinAudits
        .filter((entry) => entry.entityId === loserA.id)
        .map((entry) => entry.changes?.allocations),
    ).toContainEqual({
      from: [`${purchaseA.shortcode}:42.50`],
      to: [],
    });

    // Case B: Duplicate merge dedupes same-Purchase allocations via commitSettlementAllocations.
    const purchaseB = await createPurchaseEventRecord(
      ctx.db,
      "purchase",
      {
        vendorId: store.id,
        date: "2026-06-05",
        purchaserOverrideId: member.id,
      },
      ctx.actor,
    );
    await createPurchaseEventRecord(
      ctx.db,
      "expense",
      {
        purchaseId: purchaseB.id,
        name: "Synthetic cedar planter",
        cost: 3300n,
        date: "2026-06-05",
        costType: "materials",
        trade: "other",
        lineKind: "principal",
        lineBasis: "item_line",
        economicRole: "vendor",
      },
      ctx.actor,
    );
    const keeperB = await insertFieldsFixture(ctx.db, "financialTransaction", {
      accountId: account.id,
      kind: "purchase",
      status: "posted",
      transactionDate: "2026-06-05",
      postedDate: "2026-06-06",
      amount: 3300n,
      merchant: store.name,
    });
    const loserB = await insertFieldsFixture(ctx.db, "financialTransaction", {
      accountId: account.id,
      kind: "purchase",
      status: "posted",
      transactionDate: "2026-06-05",
      postedDate: "2026-06-06",
      amount: 3300n,
      merchant: store.name,
    });
    const seededB = await commitSettlementAllocations(
      ctx.db,
      [
        {
          transactionId: keeperB.id,
          next: [
            {
              purchaseId: purchaseB.id,
              amountMinor: 3300n,
              confirmsMerchant: false,
            },
          ],
        },
        {
          transactionId: loserB.id,
          next: [
            {
              purchaseId: purchaseB.id,
              amountMinor: 3300n,
              confirmsMerchant: true,
            },
          ],
        },
      ],
      ctx.actor,
      { merchantConfirmation: "explicit" },
    );
    const keeperAllocBId = seededB.allocationsByTransaction.get(keeperB.id)![0]!
      .id;
    const loserAllocBId = seededB.allocationsByTransaction.get(loserB.id)![0]!
      .id;

    const beforeDedupe = await stampPurchasesBack([purchaseB.id]);
    await mergeFinancialTransactionsCore(
      ctx.db,
      { keepId: keeperB.shortcode, mergeIds: [loserB.shortcode] },
      ctx.actor,
    );

    const [keeperAllocBAfter] = await db
      .select()
      .from(financialTransactionAllocation)
      .where(eq(financialTransactionAllocation.id, keeperAllocBId));
    expect(keeperAllocBAfter?.deletedAt).toBeNull();
    expect(keeperAllocBAfter?.confirmsMerchant).toBe(true);

    const [loserAllocBAfter] = await db
      .select()
      .from(financialTransactionAllocation)
      .where(eq(financialTransactionAllocation.id, loserAllocBId));
    expect(loserAllocBAfter?.deletedAt).not.toBeNull();

    const [purchaseBAfter] = await db
      .select({ updatedAt: purchase.updatedAt })
      .from(purchase)
      .where(eq(purchase.id, purchaseB.id));
    expect(purchaseBAfter!.updatedAt.getTime()).toBeGreaterThan(
      beforeDedupe.getTime(),
    );
    expect(await allocationDefects()).toEqual([]);
  });

  it("folds and clears Purchase allocations through owner helpers with conservation, AuditLog, and guard refusals", async () => {
    const db = getDb(ctx.db);
    const { member, account } = await seedMemberAndCard("PurchaseOps");
    const store = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Maple Mill",
    });

    const survivor = await createPurchaseEventRecord(
      ctx.db,
      "purchase",
      {
        vendorId: store.id,
        date: "2026-07-01",
        purchaserOverrideId: member.id,
      },
      ctx.actor,
    );
    const dead = await createPurchaseEventRecord(
      ctx.db,
      "purchase",
      {
        vendorId: store.id,
        date: "2026-07-01",
        purchaserOverrideId: member.id,
      },
      ctx.actor,
    );

    const txSingle = await insertFieldsFixture(ctx.db, "financialTransaction", {
      accountId: account.id,
      kind: "purchase",
      status: "posted",
      transactionDate: "2026-07-01",
      postedDate: "2026-07-02",
      amount: 2000n,
      merchant: store.name,
    });
    const txSplit = await insertFieldsFixture(ctx.db, "financialTransaction", {
      accountId: account.id,
      kind: "purchase",
      status: "posted",
      transactionDate: "2026-07-01",
      postedDate: "2026-07-02",
      amount: 5000n,
      merchant: store.name,
    });

    const seeded = await commitSettlementAllocations(
      ctx.db,
      [
        {
          transactionId: txSingle.id,
          next: [
            {
              purchaseId: dead.id,
              amountMinor: 2000n,
              confirmsMerchant: false,
            },
          ],
        },
        {
          transactionId: txSplit.id,
          next: [
            {
              purchaseId: dead.id,
              amountMinor: 1500n,
              confirmsMerchant: true,
            },
            {
              purchaseId: survivor.id,
              amountMinor: 3500n,
              confirmsMerchant: false,
            },
          ],
        },
      ],
      ctx.actor,
      { merchantConfirmation: "explicit" },
    );
    const singleAllocId = seeded.allocationsByTransaction.get(txSingle.id)![0]!
      .id;
    const splitDeadAllocId = seeded.allocationsByTransaction
      .get(txSplit.id)!
      .find((a) => a.purchaseId === dead.id)!.id;
    const splitSurvAllocId = seeded.allocationsByTransaction
      .get(txSplit.id)!
      .find((a) => a.purchaseId === survivor.id)!.id;

    const beforeMerge = await stampPurchasesBack([survivor.id, dead.id]);
    await mergePurchases(
      ctx.db,
      { keepId: survivor.shortcode, mergeIds: [dead.shortcode] },
      ctx.actor,
    );

    const [singleAfter] = await db
      .select()
      .from(financialTransactionAllocation)
      .where(eq(financialTransactionAllocation.id, singleAllocId));
    expect(singleAfter?.purchaseId).toBe(survivor.id);
    expect(singleAfter?.deletedAt).toBeNull();
    expect(singleAfter?.amountMinor).toBe(2000n);

    const [splitSurvAfter] = await db
      .select()
      .from(financialTransactionAllocation)
      .where(eq(financialTransactionAllocation.id, splitSurvAllocId));
    expect(splitSurvAfter?.deletedAt).toBeNull();
    expect(splitSurvAfter?.amountMinor).toBe(5000n);
    expect(splitSurvAfter?.confirmsMerchant).toBe(true);

    const [splitDeadAfter] = await db
      .select()
      .from(financialTransactionAllocation)
      .where(eq(financialTransactionAllocation.id, splitDeadAllocId));
    expect(splitDeadAfter?.deletedAt).not.toBeNull();

    const purchasesAfterMerge = await db
      .select({ id: purchase.id, updatedAt: purchase.updatedAt })
      .from(purchase)
      .where(inArray(purchase.id, [survivor.id, dead.id]));
    for (const row of purchasesAfterMerge) {
      expect(row.updatedAt.getTime()).toBeGreaterThan(beforeMerge.getTime());
    }

    // Delete a Purchase sharing a split transaction: whole split clears cleanly and touches sibling.
    const toDelete = await createPurchaseEventRecord(
      ctx.db,
      "purchase",
      {
        vendorId: store.id,
        date: "2026-07-05",
        purchaserOverrideId: member.id,
      },
      ctx.actor,
    );
    const sibling = await createPurchaseEventRecord(
      ctx.db,
      "purchase",
      {
        vendorId: store.id,
        date: "2026-07-05",
        purchaserOverrideId: member.id,
      },
      ctx.actor,
    );
    const txSplitDel = await insertFieldsFixture(
      ctx.db,
      "financialTransaction",
      {
        accountId: account.id,
        kind: "purchase",
        status: "posted",
        transactionDate: "2026-07-05",
        postedDate: "2026-07-06",
        amount: 4500n,
        merchant: store.name,
      },
    );
    const seededDel = await commitSettlementAllocations(
      ctx.db,
      [
        {
          transactionId: txSplitDel.id,
          next: [
            { purchaseId: toDelete.id, amountMinor: 1500n },
            { purchaseId: sibling.id, amountMinor: 3000n },
          ],
        },
      ],
      ctx.actor,
      { merchantConfirmation: "explicit" },
    );
    const oneSliceId = seededDel.allocationsByTransaction.get(
      txSplitDel.id,
    )![0]!.id;

    // Owner helper refuses partial removal that violates minor-unit conservation.
    await expect(
      restoreSettlementAllocations(
        ctx.db,
        { removeAllocationIds: [oneSliceId] },
        ctx.actor,
      ),
    ).rejects.toThrow(/allocation|sum|amount/i);

    // Owner helper refuses repoint onto a transaction with a mismatched amount.
    const wrongAmountTx = await insertFieldsFixture(
      ctx.db,
      "financialTransaction",
      {
        accountId: account.id,
        kind: "purchase",
        status: "posted",
        transactionDate: "2026-07-05",
        postedDate: "2026-07-06",
        amount: 9900n,
        merchant: store.name,
      },
    );
    await expect(
      repointTransactionAllocations(
        ctx.db,
        { fromTransactionId: txSplitDel.id, toTransactionId: wrongAmountTx.id },
        ctx.actor,
      ),
    ).rejects.toThrow(/allocation|sum|amount/i);

    const beforeDelete = await stampPurchasesBack([sibling.id]);
    await deletePurchases(ctx.db, [toDelete.shortcode], ctx.actor);

    const remainingSplit = await db
      .select()
      .from(financialTransactionAllocation)
      .where(
        and(
          eq(financialTransactionAllocation.transactionId, txSplitDel.id),
          notDeleted(financialTransactionAllocation),
        ),
      );
    expect(remainingSplit).toEqual([]);

    const [siblingAfter] = await db
      .select({ updatedAt: purchase.updatedAt })
      .from(purchase)
      .where(eq(purchase.id, sibling.id));
    expect(siblingAfter!.updatedAt.getTime()).toBeGreaterThan(
      beforeDelete.getTime(),
    );

    const delAudits = await db
      .select()
      .from(auditLog)
      .where(
        and(
          eq(auditLog.entityKind, "financialTransaction"),
          eq(auditLog.entityId, txSplitDel.id),
        ),
      );
    expect(delAudits.map((entry) => entry.changes?.allocations)).toContainEqual(
      {
        from: [
          `${sibling.shortcode}:30.00`,
          `${toDelete.shortcode}:15.00`,
        ].sort(),
        to: [],
      },
    );
    expect(await allocationDefects()).toEqual([]);
  });

  it("keeps grouped undo valid when settling an estimated foreign-currency order triggers FX snap", async () => {
    const db = getDb(ctx.db);
    const { member, account } = await seedMemberAndCard("ForeignGrouped");
    const store = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Alpine Atelier",
    });

    const order = await createPurchaseEventRecord(
      ctx.db,
      "purchase",
      {
        vendorId: store.id,
        date: "2026-04-10",
        orderId: "SYN-EUR-GRP-1",
        statedTotal: 5500n,
        sourceCurrency: "EUR",
        sourceStatedTotalMinor: 5000,
        fxStatus: "estimated",
        fxRate: 1.09,
        fxRateDate: "2026-04-10",
        purchaserOverrideId: member.id,
      },
      ctx.actor,
    );
    const orderExpense = await createPurchaseEventRecord(
      ctx.db,
      "expense",
      {
        purchaseId: order.id,
        name: "Synthetic wool throw",
        cost: 5500n,
        sourceCurrency: "EUR",
        sourceCostMinor: 5000,
        date: "2026-04-10",
        costType: "materials",
        trade: "other",
        lineKind: "principal",
        lineBasis: "item_line",
        economicRole: "vendor",
      },
      ctx.actor,
    );

    const lumpTx = await insertFieldsFixture(ctx.db, "financialTransaction", {
      accountId: account.id,
      kind: "purchase",
      status: "posted",
      transactionDate: "2026-04-11",
      postedDate: "2026-04-11",
      amount: 5500n,
      merchant: store.name,
      rawDescription: "SYNTHETIC ALPINE ATELIER #EU",
    });
    const lump = await createPurchaseEventRecord(
      ctx.db,
      "purchase",
      {
        vendorId: store.id,
        date: "2026-04-11",
        purchaserOverrideId: member.id,
      },
      ctx.actor,
    );
    await createPurchaseEventRecord(
      ctx.db,
      "expense",
      {
        purchaseId: lump.id,
        name: store.name,
        cost: 5500n,
        date: "2026-04-11",
        costType: "materials",
        trade: "other",
        lineKind: "principal",
        lineBasis: "allocation",
        economicRole: "vendor",
        bookingTransactionCode: lumpTx.shortcode,
      },
      ctx.actor,
    );
    const seeded = await commitSettlementAllocations(
      ctx.db,
      [
        {
          transactionId: lumpTx.id,
          next: [
            {
              purchaseId: lump.id,
              amountMinor: 5500n,
              confirmsMerchant: false,
            },
          ],
        },
      ],
      ctx.actor,
      { merchantConfirmation: "explicit" },
    );
    const origAllocId = seeded.allocationsByTransaction.get(lumpTx.id)![0]!.id;

    const [group] = await findUnsettledOrdersWithBankDuplicatesDetailed(
      ctx.db,
      { orderPurchaseId: order.id },
    );
    expect(group).toBeDefined();

    const reconciled = await applyGroupedDuplicateSettlementReconcile(
      ctx.db,
      ctx.actor,
      {
        orderPurchaseId: order.id,
        candidateKey: group!.item.candidates[0]!.candidateKey,
        expectedReviewDigest: group!.item.reviewDigest,
      },
    );

    // FX snap ran inside the fold transaction before sealing `afterDigest`.
    const [orderAfterFold] = await db
      .select({
        fxStatus: purchase.fxStatus,
        fxRate: purchase.fxRate,
        fxRateDate: purchase.fxRateDate,
        statedTotal: purchase.statedTotal,
      })
      .from(purchase)
      .where(eq(purchase.id, order.id));
    expect(orderAfterFold).toMatchObject({
      fxStatus: "settled",
      fxRate: 1.1,
      fxRateDate: null,
      statedTotal: 5500n,
    });

    // Grouped undo succeeds without RECORD_WORK_STALE and restores pre-fold FX state + allocation ID.
    const undone = await undoGroupedDuplicateSettlementReconcile(
      ctx.db,
      ctx.actor,
      {
        orderPurchaseId: order.id,
        reconcileId: reconciled.reconcileId,
      },
    );
    expect(undone.restoredAllocations).toBe(1);

    const [orderAfterUndo] = await db
      .select({
        fxStatus: purchase.fxStatus,
        fxRate: purchase.fxRate,
        fxRateDate: purchase.fxRateDate,
        statedTotal: purchase.statedTotal,
      })
      .from(purchase)
      .where(eq(purchase.id, order.id));
    expect(orderAfterUndo).toMatchObject({
      fxStatus: "estimated",
      fxRate: 1.09,
      fxRateDate: "2026-04-10",
      statedTotal: 5500n,
    });

    const [expenseAfterUndo] = await db
      .select({ cost: expense.cost })
      .from(expense)
      .where(eq(expense.id, orderExpense.id));
    expect(expenseAfterUndo?.cost).toBe(5500n);

    const [allocAfterUndo] = await db
      .select()
      .from(financialTransactionAllocation)
      .where(eq(financialTransactionAllocation.id, origAllocId));
    expect(allocAfterUndo?.purchaseId).toBe(lump.id);
    expect(allocAfterUndo?.deletedAt).toBeNull();
    expect(await allocationDefects()).toEqual([]);
  });
});
