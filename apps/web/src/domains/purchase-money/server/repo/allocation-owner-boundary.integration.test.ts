import { createHash, randomUUID } from "node:crypto";

import { systemActor } from "@cubby/schemas/context";
import {
  parseEntityId,
  type PurchaseId,
  type VendorId,
  type LedgerPartyId,
} from "@cubby/schemas/identifiers";
import type { ExtractedOrderCandidate } from "@cubby/schemas/purchase-import";
import { and, asc, eq, inArray, or, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { digestValue } from "~/domains/financial-transaction/server/policy/booking-fingerprint";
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
import { entityIdentity } from "~/server/db/retained-tables";
import {
  auditLog,
  decision,
  expense,
  expenseAttribution,
  externalSource,
  financialTransaction,
  financialTransactionAllocation,
  purchase,
  sourceOrderObservation,
} from "~/server/db/schema";
import { writeReceipt } from "~/server/db/write-recorder-schema";
import { findUnsettledOrdersWithBankDuplicatesDetailed } from "~/server/generic/problems/repo/unsettled-order-duplicates";

const sha256 = (value: string) =>
  createHash("sha256").update(value).digest("hex");

const ONE_HOUR_MS = 60 * 60 * 1000;

const readLiveAllocations = (
  db: ReturnType<typeof getDb>,
  transactionId: typeof financialTransactionAllocation.$inferSelect.transactionId,
) =>
  db
    .select()
    .from(financialTransactionAllocation)
    .where(
      and(
        eq(financialTransactionAllocation.transactionId, transactionId),
        notDeleted(financialTransactionAllocation),
      ),
    );

const readTransactionAudits = (
  db: ReturnType<typeof getDb>,
  transactionId: string,
) =>
  db
    .select({ changes: auditLog.changes })
    .from(auditLog)
    .where(
      and(
        eq(auditLog.entityKind, "financialTransaction"),
        eq(auditLog.entityId, transactionId),
      ),
    );

async function verifiedChargeWriter(
  ctx: ReturnType<typeof withTestDb>,
  accountId: typeof financialTransaction.$inferSelect.accountId,
  merchant: string,
  fixtureKey: string,
) {
  await getDb(ctx.db)
    .insert(externalSource)
    .values({ slug: "monarch", label: "Monarch" })
    .onConflictDoNothing();
  const importBatch = await insertFieldsFixture(ctx.db, "transactionImport", {
    source: "monarch",
    label: `${fixtureKey}.csv`,
    fingerprint: sha256(fixtureKey),
    dateKind: "posted",
  });
  return async (opts: {
    amountMinor: bigint;
    date: string;
    providerId: string;
    rawDescription: string;
  }) => {
    const ft = await insertFieldsFixture(ctx.db, "financialTransaction", {
      accountId: accountId,
      kind: "purchase",
      status: "posted",
      transactionDate: opts.date,
      postedDate: opts.date,
      amount: opts.amountMinor,
      merchant: merchant,
      rawDescription: opts.rawDescription,
    });
    const strId = parseEntityId("sourceTransactionRecord", randomUUID());
    await insertFieldsFixture(ctx.db, "sourceTransactionRecord", {
      id: strId,
      eventId: strId,
      source: "monarch",
      batchId: importBatch.id,
      identityScope: `monarch:${accountId}`,
      identityKind: "provider",
      providerIdentity: `${opts.providerId}:${strId}`,
      providerTransactionId: opts.providerId,
      accountId: accountId,
      accountDescriptor: merchant,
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
}

async function saveSplitOrder(
  db: ReturnType<typeof getDb>,
  vendorId: NonNullable<typeof sourceOrderObservation.$inferSelect.vendorId>,
  ledgerPartyId: NonNullable<
    typeof sourceOrderObservation.$inferSelect.ledgerPartyId
  >,
  merchant: string,
  orderId: string,
  source: string,
  orderedAt: string,
  legs: readonly { title: string; amount: number; chargedOn: string }[],
) {
  const id = randomUUID();
  const observation = {
    id,
    vendorId,
    ledgerPartyId,
    orderKey: orderId,
    purchaseId: null,
    sourceKind: "vendor_export" as const,
    sourceExternalKey: `synthetic:${source}`,
    sourceClaimId: null,
    extraction: {
      status: "ready" as const,
      candidate: {
        orderId,
        merchant,
        orderedAt,
        currency: "USD",
        sourceEvent: "confirmation",
        printedGrandTotal: legs.reduce((total, leg) => total + leg.amount, 0),
        lines: legs.map(({ title, amount }) => ({
          title,
          amount,
          lineKind: "principal",
        })),
        payments: legs.map(({ amount, chargedOn }, index) => ({
          amount,
          chargedAt: `${chargedOn}T12:00:00.000Z`,
          cardLastFour: "4242",
          tender: "card",
          description: `Leg ${index + 1}`,
        })),
      } satisfies ExtractedOrderCandidate,
    },
  };
  const checksum = sha256(source);
  await db.insert(sourceOrderObservation).values({
    ...observation,
    checksum,
    contentFingerprint: checksum,
    productBindings: [],
    factKeys: [
      `row:SourceOrderObservation:${id}`,
      ...orderObservationFactKeys(observation),
    ],
  });
  return id;
}

async function seedGroupedDonor(
  ctx: ReturnType<typeof withTestDb>,
  accountId: typeof financialTransaction.$inferSelect.accountId,
  vendor: { id: VendorId; name: string },
  purchaserOverrideId: LedgerPartyId,
  input: {
    day: string;
    postedDate: string;
    amount: bigint;
    rawDescription?: string;
    statedTotal?: bigint;
  },
) {
  const lumpTx = await insertFieldsFixture(ctx.db, "financialTransaction", {
    accountId,
    kind: "purchase",
    status: "posted",
    transactionDate: input.day,
    postedDate: input.postedDate,
    amount: input.amount,
    merchant: vendor.name,
    ...(input.rawDescription !== undefined && {
      rawDescription: input.rawDescription,
    }),
  });
  const lump = await createPurchaseEventRecord(
    ctx.db,
    "purchase",
    {
      vendorId: vendor.id,
      date: input.day,
      purchaserOverrideId,
      ...(input.statedTotal !== undefined && {
        statedTotal: input.statedTotal,
      }),
    },
    ctx.actor,
  );
  await createPurchaseEventRecord(
    ctx.db,
    "expense",
    {
      purchaseId: lump.id,
      name: vendor.name,
      cost: input.amount,
      date: input.day,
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
            amountMinor: input.amount,
            confirmsMerchant: false,
          },
        ],
      },
    ],
    ctx.actor,
    { merchantConfirmation: "explicit" },
  );
  return { lumpTx, lump, seeded };
}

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

    const { lump, lumpTx, seeded } = await seedGroupedDonor(
      ctx,
      account.id,
      store,
      member.id,
      {
        day: "2026-04-11",
        postedDate: "2026-04-11",
        amount: 6400n,
        rawDescription: "SYNTHETIC CEDAR HARDWARE #01",
      },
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

    const allocsAfterFold = await readLiveAllocations(db, lumpTx.id);
    expect(allocsAfterFold).toHaveLength(1);
    expect(allocsAfterFold[0]!.id).toBe(origAllocId);
    expect(allocsAfterFold[0]!.purchaseId).toBe(order.id);
    expect(allocsAfterFold[0]!.amountMinor).toBe(6400n);

    const purchasesAfterFold = await db
      .select({ id: purchase.id, updatedAt: purchase.updatedAt })
      .from(purchase)
      .where(inArray(purchase.id, [order.id, lump.id]));
    expect(purchasesAfterFold).toHaveLength(2);
    for (const row of purchasesAfterFold) {
      expect(row.updatedAt.getTime()).toBeGreaterThan(beforeFold.getTime());
    }

    const txAuditsAfterFold = await readTransactionAudits(db, lumpTx.id);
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

    const allocsAfterUndo = await readLiveAllocations(db, lumpTx.id);
    expect(allocsAfterUndo).toHaveLength(1);
    expect(allocsAfterUndo[0]!.id).toBe(origAllocId);
    expect(allocsAfterUndo[0]!.purchaseId).toBe(lump.id);
    expect(allocsAfterUndo[0]!.confirmsMerchant).toBe(false);

    const purchasesAfterUndo = await db
      .select({ id: purchase.id, updatedAt: purchase.updatedAt })
      .from(purchase)
      .where(inArray(purchase.id, [order.id, lump.id]));
    expect(purchasesAfterUndo).toHaveLength(2);
    for (const row of purchasesAfterUndo) {
      expect(row.updatedAt.getTime()).toBeGreaterThan(
        updatedAtBeforeUndo.get(row.id)!,
      );
    }

    const txAuditsAfterUndo = await readTransactionAudits(db, lumpTx.id);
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

    const seedVerifiedTx = await verifiedChargeWriter(
      ctx,
      account.id,
      store.name,
      "synthetic-multi-set",
    );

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

    const obsId = await saveSplitOrder(
      db,
      store.id,
      member.id,
      store.name,
      "SYN-MULTI-200",
      "multi-200",
      "2026-05-01",
      [
        { title: "Synthetic oak shelf", amount: 40, chargedOn: "2026-05-02" },
        { title: "Synthetic brackets", amount: 25, chargedOn: "2026-05-03" },
      ],
    );

    const folded = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: obsId },
      { actor: ctx.actor },
    );
    if (folded.kind !== "merged_duplicate" || !folded.settlementFoldId) {
      throw new Error(`Expected settlement fold result, got ${folded.kind}`);
    }

    const survivorId = parseEntityId("purchase", folded.purchaseId);
    const tx1AllocAfterFold = await readLiveAllocations(db, tx1.id);
    expect(tx1AllocAfterFold).toHaveLength(1);
    expect(tx1AllocAfterFold[0]!.id).toBe(lumpAllocId);
    expect(tx1AllocAfterFold[0]!.purchaseId).toBe(survivorId);

    const tx2AllocAfterFold = await readLiveAllocations(db, tx2.id);
    expect(tx2AllocAfterFold).toHaveLength(1);
    expect(tx2AllocAfterFold[0]!.purchaseId).toBe(survivorId);
    const createdAllocId = tx2AllocAfterFold[0]!.id;

    // Normalized financialTransaction AuditLog emitted for tx2 via commitSettlementAllocations.
    const allocationAudits = async (transactionId: typeof tx2.id) =>
      (await readTransactionAudits(db, transactionId)).map(
        (entry) => entry.changes?.allocations,
      );
    const survivorLeg1 = `${folded.purchaseShortcode}:40.00`;
    const survivorLeg2 = `${folded.purchaseShortcode}:25.00`;
    const lumpSlice = `${lump1Result.purchaseShortcode}:40.00`;
    expect(await allocationAudits(tx1.id)).toContainEqual({
      from: [lumpSlice],
      to: [survivorLeg1],
    });
    expect(await allocationAudits(tx2.id)).toContainEqual({
      from: [],
      to: [survivorLeg2],
    });

    const purchasesBeforeUndo = await db
      .select({ id: purchase.id, updatedAt: purchase.updatedAt })
      .from(purchase)
      .where(inArray(purchase.id, [survivorId, lump1.id]));
    expect(purchasesBeforeUndo).toHaveLength(2);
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
    expect(await allocationAudits(tx1.id)).toContainEqual({
      from: [survivorLeg1],
      to: [lumpSlice],
    });
    expect(await allocationAudits(tx2.id)).toContainEqual({
      from: [survivorLeg2],
      to: [],
    });

    const touchedAfterUndo = await db
      .select({ id: purchase.id, updatedAt: purchase.updatedAt })
      .from(purchase)
      .where(inArray(purchase.id, [survivorId, lump1.id]));
    expect(touchedAfterUndo).toHaveLength(2);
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
    expect(loserAllocBAfter?.deletedAt).toBeInstanceOf(Date);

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
    expect(splitDeadAfter?.deletedAt).toBeInstanceOf(Date);

    const purchasesAfterMerge = await db
      .select({ id: purchase.id, updatedAt: purchase.updatedAt })
      .from(purchase)
      .where(inArray(purchase.id, [survivor.id, dead.id]));
    expect(purchasesAfterMerge).toHaveLength(2);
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
    ).rejects.toThrow(
      "Allocations must sum to the transaction amount: got 30.00, expected 45.00.",
    );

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
    ).rejects.toThrow(
      "Allocations must sum to the transaction amount: got 45.00, expected 99.00.",
    );
    const rowsAfterRefusals = await db
      .select({
        id: financialTransactionAllocation.id,
        transactionId: financialTransactionAllocation.transactionId,
        purchaseId: financialTransactionAllocation.purchaseId,
        amountMinor: financialTransactionAllocation.amountMinor,
      })
      .from(financialTransactionAllocation)
      .where(
        and(
          inArray(financialTransactionAllocation.transactionId, [
            txSplitDel.id,
            wrongAmountTx.id,
          ]),
          notDeleted(financialTransactionAllocation),
        ),
      );
    expect(rowsAfterRefusals).toMatchObject(
      expect.arrayContaining([
        {
          id: oneSliceId,
          transactionId: txSplitDel.id,
          purchaseId: toDelete.id,
          amountMinor: 1500n,
        },
        expect.objectContaining({
          transactionId: txSplitDel.id,
          purchaseId: sibling.id,
          amountMinor: 3000n,
        }),
      ]),
    );
    expect(rowsAfterRefusals).toHaveLength(2);

    const beforeDelete = await stampPurchasesBack([sibling.id]);
    await deletePurchases(ctx.db, [toDelete.shortcode], ctx.actor);

    const remainingSplit = await readLiveAllocations(db, txSplitDel.id);
    expect(remainingSplit).toEqual([]);

    const [siblingAfter] = await db
      .select({ updatedAt: purchase.updatedAt })
      .from(purchase)
      .where(eq(purchase.id, sibling.id));
    expect(siblingAfter!.updatedAt.getTime()).toBeGreaterThan(
      beforeDelete.getTime(),
    );

    const delAudits = await readTransactionAudits(db, txSplitDel.id);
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

    const { lump, lumpTx, seeded } = await seedGroupedDonor(
      ctx,
      account.id,
      store,
      member.id,
      {
        day: "2026-04-11",
        postedDate: "2026-04-11",
        amount: 5500n,
        rawDescription: "SYNTHETIC ALPINE ATELIER #EU",
      },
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

  it("un-retires a survivor USD lump expense retired by inline FX snap on grouped undo (Expense, Entity, and ExpenseAttribution)", async () => {
    const db = getDb(ctx.db);
    const { member, account } = await seedMemberAndCard("FxRetireUndo");
    const store = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Dolomite Gear",
    });

    // Survivor order has a priced foreign item line (€50.00 covering the full
    // foreign stated total, initially $27.50) plus an existing replaceable USD
    // lump expense ($27.50) with a beneficiary attribution (sum = $55.00).
    // Settling the order triggers inline FX snap to re-price the foreign line
    // to $55.00 AND retire the redundant USD lump expense via rejectPurchaseEventWhere.
    const order = await createPurchaseEventRecord(
      ctx.db,
      "purchase",
      {
        vendorId: store.id,
        date: "2026-04-14",
        orderId: "SYN-EUR-RET-1",
        statedTotal: 5500n,
        sourceCurrency: "EUR",
        sourceStatedTotalMinor: 5000,
        fxStatus: "estimated",
        fxRate: 1.09,
        fxRateDate: "2026-04-14",
        purchaserOverrideId: member.id,
      },
      ctx.actor,
    );
    const foreignItem = await createPurchaseEventRecord(
      ctx.db,
      "expense",
      {
        purchaseId: order.id,
        name: "Synthetic merino shell",
        cost: 2750n,
        sourceCurrency: "EUR",
        sourceCostMinor: 5000,
        date: "2026-04-14",
        costType: "materials",
        trade: "other",
        lineKind: "principal",
        lineBasis: "item_line",
        economicRole: "vendor",
      },
      ctx.actor,
    );
    const survivorUsdLump = await createPurchaseEventRecord(
      ctx.db,
      "expense",
      {
        purchaseId: order.id,
        name: "Synthetic Dolomite Gear",
        cost: 2750n,
        date: "2026-04-14",
        costType: "materials",
        trade: "other",
        lineKind: "principal",
        lineBasis: "allocation",
        economicRole: "vendor",
      },
      ctx.actor,
    );
    const survivorLumpAttr = await createPurchaseEventRecord(
      ctx.db,
      "ExpenseAttribution",
      {
        expenseId: survivorUsdLump.id,
        role: "beneficiary",
        ledgerPartyId: member.id,
        weight: 1,
      },
      ctx.actor,
    );

    const {
      lump: donorLump,
      lumpTx,
      seeded,
    } = await seedGroupedDonor(ctx, account.id, store, member.id, {
      day: "2026-04-15",
      postedDate: "2026-04-15",
      amount: 5500n,
      rawDescription: "SYNTHETIC DOLOMITE GEAR #EU",
    });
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

    // Inline FX snap retired the redundant USD lump (Expense + Entity + ExpenseAttribution)
    // and priced the foreign item line at $55.00.
    const [retiredExpAfterFold] = await db
      .select({ deletedAt: expense.deletedAt })
      .from(expense)
      .where(eq(expense.id, survivorUsdLump.id));
    expect(retiredExpAfterFold?.deletedAt).toBeInstanceOf(Date);

    const [retiredEntityAfterFold] = await db
      .select({ deletedAt: entityIdentity.deletedAt })
      .from(entityIdentity)
      .where(eq(entityIdentity.id, survivorUsdLump.id));
    expect(retiredEntityAfterFold?.deletedAt).toBeInstanceOf(Date);

    const [retiredAttrAfterFold] = await db
      .select({ deletedAt: expenseAttribution.deletedAt })
      .from(expenseAttribution)
      .where(eq(expenseAttribution.id, survivorLumpAttr.id));
    expect(retiredAttrAfterFold?.deletedAt).toBeInstanceOf(Date);

    const [pricedItemAfterFold] = await db
      .select({ cost: expense.cost })
      .from(expense)
      .where(eq(expense.id, foreignItem.id));
    expect(pricedItemAfterFold?.cost).toBe(5500n);

    const undone = await undoGroupedDuplicateSettlementReconcile(
      ctx.db,
      ctx.actor,
      {
        orderPurchaseId: order.id,
        reconcileId: reconciled.reconcileId,
      },
    );
    expect(undone.restoredAllocations).toBe(1);

    const liveOrderExpensesAfterUndo = await db
      .select({ id: expense.id, cost: expense.cost })
      .from(expense)
      .where(and(eq(expense.purchaseId, order.id), notDeleted(expense)));
    expect(liveOrderExpensesAfterUndo).toHaveLength(2);
    expect(
      liveOrderExpensesAfterUndo.find((e) => e.id === survivorUsdLump.id)?.cost,
    ).toBe(2750n);
    expect(
      liveOrderExpensesAfterUndo.find((e) => e.id === foreignItem.id)?.cost,
    ).toBe(2750n);

    const [restoredEntityAfterUndo] = await db
      .select({ deletedAt: entityIdentity.deletedAt })
      .from(entityIdentity)
      .where(eq(entityIdentity.id, survivorUsdLump.id));
    expect(restoredEntityAfterUndo?.deletedAt).toBeNull();

    const [restoredAttrAfterUndo] = await db
      .select({ deletedAt: expenseAttribution.deletedAt })
      .from(expenseAttribution)
      .where(eq(expenseAttribution.id, survivorLumpAttr.id));
    expect(restoredAttrAfterUndo?.deletedAt).toBeNull();

    const [allocAfterUndo] = await db
      .select()
      .from(financialTransactionAllocation)
      .where(eq(financialTransactionAllocation.id, origAllocId));
    expect(allocAfterUndo?.purchaseId).toBe(donorLump.id);
    expect(allocAfterUndo?.deletedAt).toBeNull();
    expect(await allocationDefects()).toEqual([]);
  });

  it("refuses order-set fold undo when a subsequent manual FX-rate-only edit changed the survivor", async () => {
    const db = getDb(ctx.db);
    const { member, account } = await seedMemberAndCard("FxRateDrift");
    const store = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Timber Optics",
    });

    const seedVerifiedTx = await verifiedChargeWriter(
      ctx,
      account.id,
      store.name,
      "synthetic-fx-rate-drift",
    );

    const tx1 = await seedVerifiedTx({
      amountMinor: 3000n,
      date: "2026-08-02",
      providerId: "syn-fxdrift-1",
      rawDescription: "SYNTHETIC TIMBER OPTICS #1",
    });
    const lump1Result = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "transaction", transactionId: tx1.id },
      { actor: systemActor() },
    );
    expect(lump1Result.kind).toBe("created_from_transaction");

    await seedVerifiedTx({
      amountMinor: 2000n,
      date: "2026-08-03",
      providerId: "syn-fxdrift-2",
      rawDescription: "SYNTHETIC TIMBER OPTICS #2",
    });

    // Pre-existing EUR order Purchase that the multi-charge fold converges onto.
    const existingOrder = await createPurchaseEventRecord(
      ctx.db,
      "purchase",
      {
        vendorId: store.id,
        date: "2026-08-01",
        orderId: "SYN-FXDRIFT-300",
        statedTotal: 5000n,
        sourceCurrency: "EUR",
        sourceStatedTotalMinor: 4500,
        fxStatus: "estimated",
        fxRate: 1.1,
        fxRateDate: "2026-08-01",
        purchaserOverrideId: member.id,
      },
      ctx.actor,
    );
    await createPurchaseEventRecord(
      ctx.db,
      "expense",
      {
        purchaseId: existingOrder.id,
        name: "Synthetic lens cap",
        cost: 3000n,
        sourceCurrency: "EUR",
        sourceCostMinor: 2700,
        date: "2026-08-01",
        costType: "materials",
        trade: "other",
        lineKind: "principal",
        lineBasis: "item_line",
        economicRole: "vendor",
      },
      ctx.actor,
    );
    await createPurchaseEventRecord(
      ctx.db,
      "expense",
      {
        purchaseId: existingOrder.id,
        name: "Synthetic strap",
        cost: 2000n,
        sourceCurrency: "EUR",
        sourceCostMinor: 1800,
        date: "2026-08-01",
        costType: "materials",
        trade: "other",
        lineKind: "principal",
        lineBasis: "item_line",
        economicRole: "vendor",
      },
      ctx.actor,
    );

    const obsId = await saveSplitOrder(
      db,
      store.id,
      member.id,
      store.name,
      "SYN-FXDRIFT-300",
      "fxdrift-300",
      "2026-08-01",
      [
        { title: "Synthetic lens cap", amount: 30, chargedOn: "2026-08-02" },
        { title: "Synthetic strap", amount: 20, chargedOn: "2026-08-03" },
      ],
    );

    const folded = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: obsId },
      { actor: ctx.actor },
    );
    if (folded.kind !== "merged_duplicate" || !folded.settlementFoldId) {
      throw new Error(`Expected settlement fold result, got ${folded.kind}`);
    }
    const survivorId = parseEntityId("purchase", folded.purchaseId);
    expect(survivorId).toBe(existingOrder.id);

    // Apply a subsequent manual FX-rate-only edit on the foreign-currency survivor
    // (leaving statedTotal, sourceCurrency, sourceStatedTotalMinor, expenses, and allocations unchanged).
    await db
      .update(purchase)
      .set({
        fxStatus: "manual",
        fxRate: 1.15,
        fxRateDate: "2026-08-05",
      })
      .where(eq(purchase.id, survivorId));

    // Order-set undo MUST detect the FX field change in the dependency digest,
    // refuse undo, and leave the manual FX rate untouched.
    await expect(
      undoOrderSettlementSetFold(
        ctx.db,
        { purchaseId: survivorId, foldId: folded.settlementFoldId },
        ctx.actor,
      ),
    ).rejects.toMatchObject({ reason: "CONSTRAINT_VIOLATION" });

    const [survivorAfterRefusal] = await db
      .select({
        fxStatus: purchase.fxStatus,
        fxRate: purchase.fxRate,
        fxRateDate: purchase.fxRateDate,
      })
      .from(purchase)
      .where(eq(purchase.id, survivorId));
    expect(survivorAfterRefusal).toEqual({
      fxStatus: "manual",
      fxRate: 1.15,
      fxRateDate: "2026-08-05",
    });
  });

  it("does not resurrect a superseded ExpenseAttribution on a non-retired survivor expense during grouped undo", async () => {
    const db = getDb(ctx.db);
    const { member: memberA, account } = await seedMemberAndCard("AttrA");
    const memberB = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic Member AttrB",
      kind: "member",
    });
    const store = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Glassworks",
    });

    // The inline FX snap reprices both foreign item lines when folded with a bank lump.
    const order = await createPurchaseEventRecord(
      ctx.db,
      "purchase",
      {
        vendorId: store.id,
        date: "2026-05-10",
        orderId: "SYN-FX-ATTR-100",
        statedTotal: 5000n,
        sourceCurrency: "EUR",
        sourceStatedTotalMinor: 4500,
        fxStatus: "estimated",
        fxRate: 1.1111,
        fxRateDate: "2026-05-10",
        purchaserOverrideId: memberA.id,
      },
      ctx.actor,
    );
    const foreignItem = await createPurchaseEventRecord(
      ctx.db,
      "expense",
      {
        purchaseId: order.id,
        name: "Synthetic blown carafe",
        cost: 2400n,
        sourceCurrency: "EUR",
        sourceCostMinor: 2500,
        date: "2026-05-10",
        costType: "materials",
        trade: "other",
        lineKind: "principal",
        lineBasis: "item_line",
        economicRole: "vendor",
      },
      ctx.actor,
    );
    const foreignItem2 = await createPurchaseEventRecord(
      ctx.db,
      "expense",
      {
        purchaseId: order.id,
        name: "Synthetic matching tumbler",
        cost: 2600n,
        sourceCurrency: "EUR",
        sourceCostMinor: 2000,
        date: "2026-05-10",
        costType: "materials",
        trade: "other",
        lineKind: "principal",
        lineBasis: "item_line",
        economicRole: "vendor",
      },
      ctx.actor,
    );
    const [oldAttr] = await db
      .insert(expenseAttribution)
      .values({
        expenseId: foreignItem.id,
        role: "beneficiary",
        ledgerPartyId: memberA.id,
        weight: 10000,
      })
      .returning();
    expect(oldAttr).toBeDefined();

    await seedGroupedDonor(ctx, account.id, store, memberA.id, {
      day: "2026-05-11",
      postedDate: "2026-05-12",
      amount: 5000n,
      statedTotal: 5000n,
    });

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

    const [pricedItem] = await db
      .select({ cost: expense.cost, deletedAt: expense.deletedAt })
      .from(expense)
      .where(eq(expense.id, foreignItem.id));
    expect(pricedItem?.cost).toBe(2778n);
    expect(pricedItem?.deletedAt).toBeNull();

    const [pricedItem2] = await db
      .select({ cost: expense.cost, deletedAt: expense.deletedAt })
      .from(expense)
      .where(eq(expense.id, foreignItem2.id));
    expect(pricedItem2?.cost).toBe(2222n);
    expect(pricedItem2?.deletedAt).toBeNull();

    // Post-fold, a member supersedes the live expense's beneficiary attribution
    // (`memberA` -> `memberB`).
    await db
      .update(expenseAttribution)
      .set({ deletedAt: new Date() })
      .where(eq(expenseAttribution.id, oldAttr!.id));
    const [newAttr] = await db
      .insert(expenseAttribution)
      .values({
        expenseId: foreignItem.id,
        role: "beneficiary",
        ledgerPartyId: memberB.id,
        weight: 10000,
      })
      .returning();
    expect(newAttr).toBeDefined();

    // Undo restores both line costs back to pre-fold values (2400n & 2600n),
    // while leaving the superseded `oldAttr` tombstoned (never resurrected) and `newAttr` live.
    const undone = await undoGroupedDuplicateSettlementReconcile(
      ctx.db,
      ctx.actor,
      {
        orderPurchaseId: order.id,
        reconcileId: reconciled.reconcileId,
      },
    );
    expect(undone.restoredAllocations).toBe(1);

    const [itemAfterUndo] = await db
      .select({ cost: expense.cost, deletedAt: expense.deletedAt })
      .from(expense)
      .where(eq(expense.id, foreignItem.id));
    expect(itemAfterUndo?.cost).toBe(2400n);
    expect(itemAfterUndo?.deletedAt).toBeNull();

    const [item2AfterUndo] = await db
      .select({ cost: expense.cost, deletedAt: expense.deletedAt })
      .from(expense)
      .where(eq(expense.id, foreignItem2.id));
    expect(item2AfterUndo?.cost).toBe(2600n);
    expect(item2AfterUndo?.deletedAt).toBeNull();

    const [oldAttrAfterUndo] = await db
      .select({ deletedAt: expenseAttribution.deletedAt })
      .from(expenseAttribution)
      .where(eq(expenseAttribution.id, oldAttr!.id));
    expect(oldAttrAfterUndo?.deletedAt).toBeInstanceOf(Date);

    const [newAttrAfterUndo] = await db
      .select({ deletedAt: expenseAttribution.deletedAt })
      .from(expenseAttribution)
      .where(eq(expenseAttribution.id, newAttr!.id));
    expect(newAttrAfterUndo?.deletedAt).toBeNull();
    expect(await allocationDefects()).toEqual([]);
  });

  it("undoes a legacy pre-M1b order-set receipt whose dependency digest omits FX fields", async () => {
    const db = getDb(ctx.db);
    const { member, account } = await seedMemberAndCard("LegacyReceipt");
    const store = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Legacy Foundry",
    });

    const seedVerifiedTx = await verifiedChargeWriter(
      ctx,
      account.id,
      store.name,
      "synthetic-legacy-receipt",
    );

    const tx1 = await seedVerifiedTx({
      amountMinor: 3000n,
      date: "2026-09-02",
      providerId: "syn-legacy-1",
      rawDescription: "SYNTHETIC LEGACY FOUNDRY #1",
    });
    const lump1Result = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "transaction", transactionId: tx1.id },
      { actor: systemActor() },
    );
    if (lump1Result.kind !== "created_from_transaction") {
      throw new Error(`Expected created_from_transaction`);
    }
    const lump1Id = parseEntityId("purchase", lump1Result.purchaseId);

    const tx2 = await seedVerifiedTx({
      amountMinor: 2000n,
      date: "2026-09-03",
      providerId: "syn-legacy-2",
      rawDescription: "SYNTHETIC LEGACY FOUNDRY #2",
    });

    // Legacy receipts can undo a fold onto an existing order because the
    // inverse does not delete any item lines created by the fold.
    const existingOrder = await createPurchaseEventRecord(
      ctx.db,
      "purchase",
      {
        vendorId: store.id,
        date: "2026-09-01",
        orderId: "SYN-LEGACY-900",
        statedTotal: 5000n,
        purchaserOverrideId: member.id,
      },
      ctx.actor,
    );
    for (const [name, cost] of [
      ["Synthetic anvil", 3000n],
      ["Synthetic tongs", 2000n],
    ] as const) {
      await createPurchaseEventRecord(
        ctx.db,
        "expense",
        {
          purchaseId: existingOrder.id,
          name,
          cost,
          date: "2026-09-01",
          costType: "materials",
          trade: "other",
          lineKind: "principal",
          lineBasis: "item_line",
        },
        ctx.actor,
      );
    }

    const obsId = await saveSplitOrder(
      db,
      store.id,
      member.id,
      store.name,
      "SYN-LEGACY-900",
      "legacy-900",
      "2026-09-01",
      [
        { title: "Synthetic anvil", amount: 30, chargedOn: "2026-09-02" },
        { title: "Synthetic tongs", amount: 20, chargedOn: "2026-09-03" },
      ],
    );

    const folded = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: obsId },
      { actor: ctx.actor },
    );
    if (folded.kind !== "merged_duplicate" || !folded.settlementFoldId) {
      throw new Error(`Expected settlement fold result, got ${folded.kind}`);
    }
    const survivorId = parseEntityId("purchase", folded.purchaseId);
    expect(survivorId).toBe(existingOrder.id);

    // Load the persisted M1b receipt and rewrite it into the exact pre-M1b
    // shape, before FX and full Expense snapshots were part of the digest.
    const [receiptRow] = await db
      .select()
      .from(decision)
      .where(
        and(
          eq(decision.channel, "assignment"),
          eq(decision.subject, `settlementSetFold:${survivorId}`),
          eq(decision.slot, "settlementSetFold"),
        ),
      );
    expect(receiptRow).toBeDefined();
    const rawValue = receiptRow!.value as Record<string, unknown>;
    expect(rawValue.digestIncludesFx).toBe(true);
    expect(rawValue.createdNewSurvivor).toBe(false);
    expect(rawValue.createdExpenseIds).toEqual([]);

    const retiredLumps = rawValue.retiredLumps as Array<{
      purchaseId: string;
      lumpExpenseId: string;
    }>;
    const lumpPurchaseIds = retiredLumps.map((l) =>
      parseEntityId("purchase", l.purchaseId),
    );
    const lumpExpenseIds = retiredLumps.map((l) =>
      parseEntityId("expense", l.lumpExpenseId),
    );
    const legTxIds = [tx1.id, tx2.id];
    const [
      [surv],
      survExpenses,
      survAllocs,
      lumpPurchases,
      lumpExpenses,
      identities,
      txRows,
      txAllocs,
      obsRows,
    ] = await Promise.all([
      db.select().from(purchase).where(eq(purchase.id, survivorId)).limit(1),
      db
        .select()
        .from(expense)
        .where(and(eq(expense.purchaseId, survivorId), notDeleted(expense)))
        .orderBy(asc(expense.id)),
      db
        .select()
        .from(financialTransactionAllocation)
        .where(
          and(
            eq(financialTransactionAllocation.purchaseId, survivorId),
            notDeleted(financialTransactionAllocation),
          ),
        )
        .orderBy(asc(financialTransactionAllocation.id)),
      db
        .select({
          id: purchase.id,
          deletedAt: purchase.deletedAt,
          vendorId: purchase.vendorId,
          orderId: purchase.orderId,
        })
        .from(purchase)
        .where(inArray(purchase.id, lumpPurchaseIds))
        .orderBy(asc(purchase.id)),
      db
        .select({
          id: expense.id,
          purchaseId: expense.purchaseId,
          deletedAt: expense.deletedAt,
          cost: expense.cost,
        })
        .from(expense)
        .where(inArray(expense.id, lumpExpenseIds))
        .orderBy(asc(expense.id)),
      db
        .select({
          id: entityIdentity.id,
          deletedAt: entityIdentity.deletedAt,
          mergedIntoId: entityIdentity.mergedIntoId,
        })
        .from(entityIdentity)
        .where(
          or(
            inArray(entityIdentity.id, [
              survivorId,
              ...lumpPurchaseIds,
              ...lumpExpenseIds,
            ]),
            eq(entityIdentity.mergedIntoId, survivorId),
          ),
        )
        .orderBy(asc(entityIdentity.id)),
      db
        .select({
          id: financialTransaction.id,
          status: financialTransaction.status,
          kind: financialTransaction.kind,
          amount: financialTransaction.amount,
          proofTier: financialTransaction.proofTier,
          deletedAt: financialTransaction.deletedAt,
        })
        .from(financialTransaction)
        .where(inArray(financialTransaction.id, legTxIds))
        .orderBy(asc(financialTransaction.id)),
      db
        .select({
          id: financialTransactionAllocation.id,
          transactionId: financialTransactionAllocation.transactionId,
          purchaseId: financialTransactionAllocation.purchaseId,
          amountMinor: financialTransactionAllocation.amountMinor,
          confirmsMerchant: financialTransactionAllocation.confirmsMerchant,
        })
        .from(financialTransactionAllocation)
        .where(
          and(
            inArray(financialTransactionAllocation.transactionId, legTxIds),
            notDeleted(financialTransactionAllocation),
          ),
        )
        .orderBy(asc(financialTransactionAllocation.id)),
      db
        .select({
          id: sourceOrderObservation.id,
          purchaseId: sourceOrderObservation.purchaseId,
        })
        .from(sourceOrderObservation)
        .where(
          or(
            eq(sourceOrderObservation.id, obsId),
            eq(sourceOrderObservation.purchaseId, survivorId),
          ),
        )
        .orderBy(asc(sourceOrderObservation.id)),
    ]);

    const legacyDigest = digestValue({
      survivor: surv
        ? {
            id: surv.id,
            deleted: surv.deletedAt !== null,
            vendorId: surv.vendorId,
            orderId: surv.orderId,
            date: surv.date,
            statedTotal: surv.statedTotal?.toString() ?? null,
            vendorAccountId: surv.vendorAccountId,
            purchaserOverrideId: surv.purchaserOverrideId,
            sourceCurrency: surv.sourceCurrency,
            sourceStatedTotalMinor:
              surv.sourceStatedTotalMinor?.toString() ?? null,
            notes: surv.notes,
            defaultTrade: surv.defaultTrade,
            defaultProjectId: surv.defaultProjectId,
            spendingCategoryId: surv.spendingCategoryId,
            lifecycleDisposition: surv.lifecycleDisposition,
          }
        : null,
      survivorExpenses: survExpenses.map((e) => ({
        id: e.id,
        name: e.name,
        cost: e.cost?.toString() ?? null,
        date: e.date,
        lineBasis: e.lineBasis,
        lineKind: e.lineKind,
        productId: e.productId,
        projectId: e.projectId,
        spendingCategoryId: e.spendingCategoryId,
        trade: e.trade,
        notes: e.notes,
      })),
      survivorAllocs: survAllocs.map((a) => ({
        id: a.id,
        transactionId: a.transactionId,
        amountMinor: a.amountMinor.toString(),
        confirmsMerchant: a.confirmsMerchant,
      })),
      lumpPurchases: lumpPurchases.map((p) => ({
        id: p.id,
        deleted: p.deletedAt !== null,
        vendorId: p.vendorId,
        orderId: p.orderId,
      })),
      lumpExpenses: lumpExpenses.map((e) => ({
        id: e.id,
        purchaseId: e.purchaseId,
        deleted: e.deletedAt !== null,
        cost: e.cost?.toString() ?? null,
      })),
      identities: identities.map((row) => ({
        id: row.id,
        deleted: row.deletedAt !== null,
        mergedIntoId: row.mergedIntoId,
      })),
      transactions: txRows.map((row) => ({
        id: row.id,
        status: row.status,
        kind: row.kind,
        amount: row.amount.toString(),
        proofTier: row.proofTier,
        deleted: row.deletedAt !== null,
      })),
      txAllocs: txAllocs.map((a) => ({
        id: a.id,
        transactionId: a.transactionId,
        purchaseId: a.purchaseId,
        amountMinor: a.amountMinor.toString(),
        confirmsMerchant: a.confirmsMerchant,
      })),
      observations: obsRows.map((o) => ({
        id: o.id,
        purchaseId: o.purchaseId,
      })),
      survivorShipments: [],
      survivorAttachments: [],
      survivorOrderAliases: [],
      survivorEmailLinks: [],
      survivorEmailLinkDecisions: [],
      survivorImportOrders: [],
    });

    // Confirm legacy and M1b digests genuinely differ (so backward-compat is exercised).
    expect(legacyDigest).not.toBe(rawValue.afterDigest);

    const legacyReceipt: Record<string, unknown> = {
      ...rawValue,
      afterDigest: legacyDigest,
    };
    delete legacyReceipt.digestIncludesFx;
    delete legacyReceipt.survivorExpensesBefore;
    delete legacyReceipt.expenseDigestVersion;
    // Model an original fold from before shared receipts and the FX digest.
    const foldAudit = and(
      eq(auditLog.entityKind, "purchase"),
      eq(auditLog.entityId, survivorId),
      sql`${auditLog.changes} #>> '{settlementSetConverged,to,foldId}' = ${folded.settlementFoldId}`,
    );
    const [audit] = await db
      .select({
        receiptId: sql<string>`${auditLog.changes} #>> '{mergeReceiptId,to}'`,
      })
      .from(auditLog)
      .where(foldAudit);
    if (!audit?.receiptId)
      throw new Error("Expected a shared receipt to remove");
    await db.delete(writeReceipt).where(eq(writeReceipt.id, audit.receiptId));
    await db
      .update(auditLog)
      .set({
        changes: sql`${auditLog.changes} - 'mergedFrom' - 'mergeReceiptId'`,
      })
      .where(foldAudit);
    await db.insert(decision).values({
      channel: receiptRow!.channel,
      subject: receiptRow!.subject,
      slot: receiptRow!.slot,
      field: receiptRow!.field,
      kind: receiptRow!.kind,
      value: legacyReceipt as (typeof decision.$inferInsert)["value"],
      other: receiptRow!.other,
      actorKind: receiptRow!.actorKind,
      actorId: receiptRow!.actorId,
      at: new Date(receiptRow!.at.getTime() + ONE_HOUR_MS),
    });

    // Legacy pre-M1b receipt MUST still validate against the pre-M1b digest and undo cleanly.
    const undone = await undoOrderSettlementSetFold(
      ctx.db,
      { purchaseId: survivorId, foldId: folded.settlementFoldId },
      ctx.actor,
    );
    expect(undone.replayed).toBe(false);
    expect(undone.restoredLumpPurchaseIds).toEqual([lump1Id]);
    expect(undone.removedAllocationIds).toHaveLength(1);
    expect(await allocationDefects()).toEqual([]);
    await expect(
      undoOrderSettlementSetFold(
        ctx.db,
        { purchaseId: survivorId, foldId: folded.settlementFoldId },
        ctx.actor,
      ),
    ).resolves.toEqual({ ...undone, replayed: true });
  });
});
