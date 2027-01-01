import { randomUUID } from "node:crypto";

import { systemActor } from "@cubby/schemas/context";
import {
  decisionActorKind,
  decisionChannel,
  decisionKind,
} from "@cubby/schemas/field-provenance";
import {
  type FinancialAccountId,
  type LedgerPartyId,
  parseEntityId,
  parseShortcodeFor,
  type VendorId,
} from "@cubby/schemas/identifiers";
import { and, eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { convergeFinanceDuplicatesPage } from "~/domains/financial-transaction/server/operations/converge-finance-duplicates";
import { updateBankTransactions } from "~/domains/financial-transaction/server/repo/bank-mutations";
import { seedBankTransaction } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import { updateFinancialTransactions } from "~/domains/financial-transaction/server/repo/financial-transaction";
import { createPurchaseEventRecords } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { SETTLEMENT_ADJUSTMENT_FIELD } from "~/domains/purchase-money/server/policy/cross-store-merge";
import { appendOrderEvidence } from "~/domains/purchase-money/server/repo/order-evidence";
import {
  reconcilePurchaseOrder,
  restoreFoldedPurchases,
  undoOrderSettlementSetFold,
} from "~/domains/purchase-money/server/repo/reconcile-purchase-order";
import { sourceOrderKey } from "~/domains/purchase-money/server/repo/source-order-key";
import {
  foldPurchasePair,
  mergePurchases,
} from "~/domains/purchase/server/repo/purchase";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  auditLog,
  browserOrderLocator,
  decision,
  decisionCurrentState,
  exchangeRate,
  expense,
  externalSource,
  financialTransactionAllocation,
  needsYouQuestion,
  purchase,
  purchasePaymentEvidence,
  sourceOrderObservation,
} from "~/server/db/schema";
import {
  readWriteReceiptHeader,
  withWriteReceipt,
} from "~/server/db/write-recorder";
import {
  runLatestUndoableMerge,
  runUndoMerge,
} from "~/server/generic/merge/operations/merge-undo.server";
import {
  diffDatabaseSnapshots,
  diffExactWholeDatabase,
  refreshOracleReadSnapshots,
  runWiredMergeAndUndo,
  snapshotAllPublicTables,
} from "~/server/generic/merge/operations/write-recorder-oracle.fixtures";

const ORDER_DATE = "2026-09-12";
const BANK_MERCHANT = "SYNTHETIC GATEWAY 404";
const UUID_REGEX =
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/iu;
const RAW_SCOPE_REGEX =
  /\b(?:vendor|product|purchase|financialTransaction|purchaseEvent|email):[0-9a-f-]{8,}/iu;

const codeOf = (row: { shortcode: string }) =>
  parseShortcodeFor("purchase", row.shortcode);

function assertPublicConflictOutput(output: {
  reason: string;
  changedRecords: ReadonlyArray<{ record: string; reason: string }>;
}) {
  expect(output.reason).not.toMatch(UUID_REGEX);
  expect(output.reason).not.toMatch(RAW_SCOPE_REGEX);
  for (const item of output.changedRecords) {
    expect(item.record).not.toMatch(UUID_REGEX);
    expect(item.record).not.toMatch(RAW_SCOPE_REGEX);
    expect(item.reason).not.toMatch(UUID_REGEX);
    expect(item.reason).not.toMatch(RAW_SCOPE_REGEX);
  }
}

async function getUndoableReceiptId(
  db: Parameters<typeof runLatestUndoableMerge>[0],
  survivorCode: string,
): Promise<string> {
  const latest = await runLatestUndoableMerge(db, { id: survivorCode });
  expect(latest.status).toBe("undoable");
  if (latest.status !== "undoable") {
    throw new Error(
      `Expected undoable merge for ${survivorCode}, got ${latest.status}`,
    );
  }
  return latest.receiptId;
}

describe("write recorder: Purchase merge and undo oracle suite", () => {
  const ctx = withTestDb();

  async function seedWorld() {
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic Purchase Member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const orderStore = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Order Shop",
    });
    const bankStore = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Gateway Store",
    });
    const cardAccount = await insertWithShortcode(ctx.db, "financialAccount", {
      name: "Synthetic Visa Card",
      ledgerPartyId: party.id,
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
      sourceAliases: [],
      notes: null,
    });
    return { party, orderStore, bankStore, cardAccount };
  }

  async function seedOrder(
    world: Awaited<ReturnType<typeof seedWorld>>,
    input: {
      vendorId?: VendorId;
      orderId: string | null;
      lines: readonly {
        name: string;
        costMinor: bigint;
        lineKind?: "principal" | "tax" | "shipping" | "discount";
        sourceCurrency?: string | null;
        sourceCostMinor?: number | null;
      }[];
      statedTotalMinor?: bigint | null;
      purchaserOverrideId?: LedgerPartyId | null;
      sourceCurrency?: string | null;
      sourceStatedTotalMinor?: number | null;
      fxStatus?: "estimated" | "settled" | "manual" | null;
      fxRate?: number | null;
      fxRateDate?: string | null;
      date?: string;
    },
  ) {
    const date = input.date ?? ORDER_DATE;
    const sum = input.lines.reduce((s, l) => s + l.costMinor, 0n);
    const p = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: input.vendorId ?? world.orderStore.id,
      orderId: input.orderId,
      date,
      statedTotal:
        input.statedTotalMinor === undefined ? sum : input.statedTotalMinor,
      purchaserOverrideId:
        input.purchaserOverrideId === undefined
          ? world.party.id
          : input.purchaserOverrideId,
      ...(input.sourceCurrency
        ? {
            sourceCurrency: input.sourceCurrency,
            sourceStatedTotalMinor: input.sourceStatedTotalMinor ?? null,
            fxStatus: input.fxStatus ?? "estimated",
            fxRate: input.fxRate ?? null,
            fxRateDate: input.fxRateDate ?? null,
          }
        : {}),
    });
    const expenses = [];
    for (const line of input.lines) {
      expenses.push(
        await insertWithShortcode(ctx.db, "expense", {
          purchaseId: p.id,
          name: line.name,
          cost: line.costMinor,
          date,
          costType: "materials",
          trade: "other",
          lineKind: line.lineKind ?? "principal",
          lineBasis: "item_line",
          economicRole: "vendor",
          future: false,
          ...(line.sourceCurrency
            ? {
                sourceCurrency: line.sourceCurrency,
                sourceCostMinor: line.sourceCostMinor ?? null,
              }
            : {}),
        }),
      );
    }
    return { purchase: p, expenses };
  }

  async function seedBankDonor(
    world: Awaited<ReturnType<typeof seedWorld>>,
    input: {
      amountMinor: bigint;
      accountId?: FinancialAccountId;
      vendorId?: VendorId;
      merchant?: string;
      orderId?: string | null;
      date?: string;
      status?: "posted" | "pending";
      notes?: string | null;
    },
  ) {
    const date = input.date ?? ORDER_DATE;
    const bankPurchase = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: input.vendorId ?? world.bankStore.id,
      orderId: input.orderId ?? null,
      date,
      statedTotal: input.amountMinor,
      notes: input.notes ?? null,
    });
    const txRow = await seedBankTransaction(ctx.db, {
      accountId: input.accountId ?? world.cardAccount.id,
      amount: input.amountMinor,
      kind: "purchase",
      status: input.status ?? "posted",
      merchant: input.merchant ?? BANK_MERCHANT,
      rawDescription: input.merchant ?? BANK_MERCHANT,
      transactionDate: date,
      postedDate: date,
    });
    await createPurchaseEventRecords(
      ctx.db,
      "FinancialTransactionAllocation",
      [
        {
          transactionId: txRow.id,
          purchaseId: bankPurchase.id,
          amountMinor: input.amountMinor,
          confirmsMerchant: true,
        },
      ],
      ctx.actor,
    );
    const lump = await insertWithShortcode(ctx.db, "expense", {
      purchaseId: bankPurchase.id,
      name: input.merchant ?? BANK_MERCHANT,
      cost: input.amountMinor,
      date,
      costType: "services",
      trade: "other",
      lineKind: "principal",
      lineBasis: "allocation",
      economicRole: "vendor",
      future: false,
      bookingTransactionCode: txRow.shortcode,
    });
    return { purchase: bankPurchase, tx: txRow, lump };
  }

  it("1. same-store order plus bank charge: records receipt on mergedFrom audit and restores whole DB", async () => {
    const world = await seedWorld();
    const order = await seedOrder(world, {
      orderId: "SYN-SAME-1",
      lines: [
        { name: "Synthetic Kettle", costMinor: 3200n },
        { name: "Shipping", costMinor: 300n, lineKind: "shipping" },
      ],
    });
    const bankDonor = await seedBankDonor(world, {
      vendorId: world.orderStore.id,
      merchant: world.orderStore.name,
      amountMinor: 3500n,
      notes: "Synthetic bank charge note",
    });

    const report = await runWiredMergeAndUndo(
      ctx.db,
      { survivorCode: order.purchase.shortcode, actor: ctx.actor },
      () =>
        mergePurchases(
          ctx.db,
          {
            keepId: codeOf(order.purchase),
            mergeIds: [codeOf(bankDonor.purchase)],
          },
          ctx.actor,
        ),
    );

    expect(report.diff.unexplained).toEqual([]);
    expect(report.entityKindCountDiff).toEqual({});

    // Verify mergeReceiptId was logged on the survivor's mergedFrom audit entry.
    const auditRows = await getDb(ctx.db)
      .select({ changes: auditLog.changes })
      .from(auditLog)
      .where(eq(auditLog.entityId, order.purchase.id));
    const mergeAudit = auditRows.find(
      (r) => r.changes && "mergedFrom" in r.changes,
    );
    expect(mergeAudit?.changes?.mergeReceiptId).toEqual({
      from: null,
      to: report.receiptStats.receiptId,
    });
  });

  it("1b. order identity transfer: donor orderId moves to null-orderId survivor and restores cleanly on undo without unique-index collision", async () => {
    const world = await seedWorld();
    const unnumberedSurvivor = await seedOrder(world, {
      orderId: null,
      lines: [{ name: "Synthetic Lamp Shade", costMinor: 2800n }],
    });
    const numberedDonor = await seedOrder(world, {
      orderId: "SYN-ORD-TRANSFER-1",
      lines: [{ name: "Synthetic Lamp Shade", costMinor: 2800n }],
    });

    const report = await runWiredMergeAndUndo(
      ctx.db,
      { survivorCode: unnumberedSurvivor.purchase.shortcode, actor: ctx.actor },
      () =>
        mergePurchases(
          ctx.db,
          {
            keepId: codeOf(unnumberedSurvivor.purchase),
            mergeIds: [codeOf(numberedDonor.purchase)],
            sameOrder: true,
          },
          ctx.actor,
        ),
    );

    expect(report.diff.unexplained).toEqual([]);
    expect(report.entityKindCountDiff).toEqual({});

    const [restoredSurvivor] = await getDb(ctx.db)
      .select({ orderId: purchase.orderId })
      .from(purchase)
      .where(eq(purchase.id, unnumberedSurvivor.purchase.id));
    const [restoredDonor] = await getDb(ctx.db)
      .select({ orderId: purchase.orderId, deletedAt: purchase.deletedAt })
      .from(purchase)
      .where(eq(purchase.id, numberedDonor.purchase.id));
    expect(restoredSurvivor?.orderId).toBeNull();
    expect(restoredDonor).toEqual({
      orderId: "SYN-ORD-TRANSFER-1",
      deletedAt: null,
    });
  });

  it("2. cross-store merge with ±1¢ difference and settlement adjustment line restores cleanly", async () => {
    const world = await seedWorld();
    const order = await seedOrder(world, {
      orderId: "SYN-CROSS-ADJ-1",
      lines: [{ name: "Synthetic Sensor", costMinor: 2500n }],
    });
    const donor = await seedBankDonor(world, {
      vendorId: world.bankStore.id,
      amountMinor: 2501n,
    });

    await refreshOracleReadSnapshots(ctx.db);
    const before = await snapshotAllPublicTables(ctx.db);

    await mergePurchases(
      ctx.db,
      {
        keepId: codeOf(order.purchase),
        mergeIds: [codeOf(donor.purchase)],
      },
      ctx.actor,
    );

    // Confirm the adjustment Expense, confirmsMerchant=false, and provenance Decision were written.
    const postLines = await getDb(ctx.db)
      .select({ cost: expense.cost, lineKind: expense.lineKind })
      .from(expense)
      .where(
        and(eq(expense.purchaseId, order.purchase.id), notDeleted(expense)),
      );
    expect(postLines.filter((l) => l.lineKind === "other_adjustment")).toEqual([
      { cost: 1n, lineKind: "other_adjustment" },
    ]);
    const [postAlloc] = await getDb(ctx.db)
      .select({
        purchaseId: financialTransactionAllocation.purchaseId,
        confirmsMerchant: financialTransactionAllocation.confirmsMerchant,
      })
      .from(financialTransactionAllocation)
      .where(
        and(
          eq(financialTransactionAllocation.transactionId, donor.tx.id),
          notDeleted(financialTransactionAllocation),
        ),
      );
    expect(postAlloc).toEqual({
      purchaseId: order.purchase.id,
      confirmsMerchant: false,
    });
    const [adjDecision] = await getDb(ctx.db)
      .select({ kind: decisionCurrentState.kind })
      .from(decisionCurrentState)
      .where(
        and(
          eq(decisionCurrentState.channel, "assignment"),
          eq(decisionCurrentState.subject, `purchase:${order.purchase.id}`),
          eq(decisionCurrentState.slot, SETTLEMENT_ADJUSTMENT_FIELD),
        ),
      );
    expect(adjDecision?.kind).toBe("set");

    const receiptId = await getUndoableReceiptId(
      ctx.db,
      order.purchase.shortcode,
    );
    const undone = await runUndoMerge(
      ctx.db,
      { id: order.purchase.shortcode, receiptId },
      ctx.actor,
    );
    expect(undone).toMatchObject({ status: "undone" });

    // confirmsMerchant restored to true on donor's allocation and adjustment line removed.
    const [restoredAlloc] = await getDb(ctx.db)
      .select({
        purchaseId: financialTransactionAllocation.purchaseId,
        confirmsMerchant: financialTransactionAllocation.confirmsMerchant,
      })
      .from(financialTransactionAllocation)
      .where(
        and(
          eq(financialTransactionAllocation.transactionId, donor.tx.id),
          notDeleted(financialTransactionAllocation),
        ),
      );
    expect(restoredAlloc).toEqual({
      purchaseId: donor.purchase.id,
      confirmsMerchant: true,
    });

    await refreshOracleReadSnapshots(ctx.db);
    const after = await snapshotAllPublicTables(ctx.db);
    const diff = diffDatabaseSnapshots(before, after, {
      expectedUndonePairs: [
        {
          entityKind: "purchase",
          survivorId: order.purchase.id,
          donorId: donor.purchase.id,
        },
      ],
    });
    expect(diff.unexplained).toEqual([]);
  });

  it("3. cross-store merge with gift card / store credit evidence published inside the recorded section restores cleanly", async () => {
    const world = await seedWorld();
    const order = await seedOrder(world, {
      orderId: "SYN-GIFT-1",
      lines: [{ name: "Synthetic Speaker", costMinor: 10000n }],
    });
    // Observation carries stored_value payment evidence not yet published to PurchasePaymentEvidence.
    const [obs] = await appendOrderEvidence(ctx.db, [
      {
        orderKey: sourceOrderKey({
          vendorId: world.orderStore.id,
          orderId: "SYN-GIFT-1",
        }),
        input: {
          vendorId: world.orderStore.id,
          vendorAccountId: null,
          ledgerPartyId: world.party.id,
          runId: null,
          source: {
            kind: "mail_message" as const,
            externalKey: "mail:syn-gift-1",
            checksum: "a".repeat(64),
          },
          primaryDocumentImageId: null,
          screenshotImageId: null,
          extraction: {
            status: "ready" as const,
            candidate: {
              orderId: "SYN-GIFT-1",
              orderedAt: ORDER_DATE,
              merchant: world.orderStore.name,
              currency: "USD",
              printedGrandTotal: 100,
              sourceEvent: "confirmation" as const,
              lines: [
                {
                  title: "Synthetic Speaker",
                  amount: 100,
                  costType: "materials" as const,
                  lineKind: "principal" as const,
                },
              ],
              payments: [
                { tender: "stored_value" as const, amount: 25 },
                {
                  tender: "card" as const,
                  amount: 75,
                  cardLastFour: "4242",
                },
              ],
            },
          },
        },
      },
    ]);
    await getDb(ctx.db)
      .update(sourceOrderObservation)
      .set({ purchaseId: order.purchase.id })
      .where(eq(sourceOrderObservation.id, obs!.id));
    // Clear auto-published PurchasePaymentEvidence so cross-store merge publishes it itself.
    await getDb(ctx.db)
      .delete(purchasePaymentEvidence)
      .where(eq(purchasePaymentEvidence.orderObservationId, obs!.id));

    const donor = await seedBankDonor(world, {
      vendorId: world.bankStore.id,
      amountMinor: 7500n,
    });

    await refreshOracleReadSnapshots(ctx.db);
    const before = await snapshotAllPublicTables(ctx.db);

    await mergePurchases(
      ctx.db,
      {
        keepId: codeOf(order.purchase),
        mergeIds: [codeOf(donor.purchase)],
      },
      ctx.actor,
    );

    const publishedEvidence = await getDb(ctx.db)
      .select()
      .from(purchasePaymentEvidence)
      .where(
        and(
          eq(purchasePaymentEvidence.orderObservationId, obs!.id),
          notDeleted(purchasePaymentEvidence),
        ),
      );
    expect(publishedEvidence.length).toBeGreaterThan(0);

    const receiptId = await getUndoableReceiptId(
      ctx.db,
      order.purchase.shortcode,
    );
    const undone = await runUndoMerge(
      ctx.db,
      { id: order.purchase.shortcode, receiptId },
      ctx.actor,
    );
    expect(undone).toMatchObject({ status: "undone" });

    await refreshOracleReadSnapshots(ctx.db);
    const after = await snapshotAllPublicTables(ctx.db);
    const diff = diffDatabaseSnapshots(before, after, {
      expectedUndonePairs: [
        {
          entityKind: "purchase",
          survivorId: order.purchase.id,
          donorId: donor.purchase.id,
        },
      ],
    });
    expect(diff.unexplained).toEqual([]);
  });

  it("4. foreign-currency snap (same-store and cross-store) runs inside the recorded section and restores pre-snap FX figures on undo", async () => {
    const world = await seedWorld();
    await getDb(ctx.db).insert(exchangeRate).values({
      baseCurrency: "EUR",
      quoteCurrency: "USD",
      rateDate: ORDER_DATE,
      rate: 1.1,
      source: "frankfurter",
    });

    for (const crossStore of [false, true]) {
      const order = await seedOrder(world, {
        orderId: crossStore ? "SYN-FX-CROSS" : "SYN-FX-SAME",
        sourceCurrency: "EUR",
        sourceStatedTotalMinor: 5000,
        fxStatus: "estimated",
        fxRate: 1.1,
        fxRateDate: ORDER_DATE,
        statedTotalMinor: 5500n,
        lines: [
          {
            name: "Synthetic Euro Part A",
            costMinor: 3300n,
            sourceCurrency: "EUR",
            sourceCostMinor: 3000,
          },
          {
            name: "Synthetic Euro Part B",
            costMinor: 2200n,
            sourceCurrency: "EUR",
            sourceCostMinor: 2000,
          },
        ],
      });
      const donor = await seedBankDonor(world, {
        vendorId: crossStore ? world.bankStore.id : world.orderStore.id,
        merchant: crossStore ? BANK_MERCHANT : world.orderStore.name,
        amountMinor: 5650n,
      });

      await refreshOracleReadSnapshots(ctx.db);
      const before = await snapshotAllPublicTables(ctx.db);

      await mergePurchases(
        ctx.db,
        {
          keepId: codeOf(order.purchase),
          mergeIds: [codeOf(donor.purchase)],
        },
        ctx.actor,
      );

      // FX snap MUST have happened inside the merge transaction!
      const [snapped] = await getDb(ctx.db)
        .select({
          fxStatus: purchase.fxStatus,
          statedTotal: purchase.statedTotal,
        })
        .from(purchase)
        .where(eq(purchase.id, order.purchase.id));
      expect(snapped?.fxStatus).toBe("settled");
      expect(snapped?.statedTotal).toBe(5650n);

      const receiptId = await getUndoableReceiptId(
        ctx.db,
        order.purchase.shortcode,
      );
      const undone = await runUndoMerge(
        ctx.db,
        { id: order.purchase.shortcode, receiptId },
        ctx.actor,
      );
      expect(undone.status).toBe("undone");

      const [restored] = await getDb(ctx.db)
        .select({
          fxStatus: purchase.fxStatus,
          statedTotal: purchase.statedTotal,
        })
        .from(purchase)
        .where(eq(purchase.id, order.purchase.id));
      expect(restored?.fxStatus).toBe("estimated");
      expect(restored?.statedTotal).toBe(5500n);

      await refreshOracleReadSnapshots(ctx.db);
      const after = await snapshotAllPublicTables(ctx.db);
      const diff = diffDatabaseSnapshots(before, after, {
        expectedUndonePairs: [
          {
            entityKind: "purchase",
            survivorId: order.purchase.id,
            donorId: donor.purchase.id,
          },
        ],
      });
      expect(diff.unexplained).toEqual([]);
    }
  });

  it("5. split charges with several donors restore every donor Purchase, placeholder Expense, and allocation", async () => {
    const world = await seedWorld();
    const order = await seedOrder(world, {
      orderId: "SYN-SPLIT-MULTI-1",
      lines: [
        { name: "Synthetic Box 1", costMinor: 3000n },
        { name: "Synthetic Box 2", costMinor: 2000n },
      ],
    });
    const donor1 = await seedBankDonor(world, {
      vendorId: world.bankStore.id,
      amountMinor: 3000n,
    });
    const donor2 = await seedBankDonor(world, {
      vendorId: world.bankStore.id,
      amountMinor: 2000n,
    });

    const report = await runWiredMergeAndUndo(
      ctx.db,
      { survivorCode: order.purchase.shortcode, actor: ctx.actor },
      () =>
        mergePurchases(
          ctx.db,
          {
            keepId: codeOf(order.purchase),
            mergeIds: [codeOf(donor1.purchase), codeOf(donor2.purchase)],
          },
          ctx.actor,
        ),
    );

    expect(report.mergeResult.mergeSummary.merged).toBe(2);
    expect(report.diff.unexplained).toEqual([]);
    expect(report.entityKindCountDiff).toEqual({});
  });

  it("6. stacked merges: merge B then C into A, refuse out-of-order undo of first, then unwind C then B cleanly", async () => {
    const world = await seedWorld();
    const purchaseA = await seedOrder(world, {
      orderId: "SYN-STACK-A",
      lines: [
        { name: "Synthetic Stack Item 1", costMinor: 3000n },
        { name: "Synthetic Stack Item 2", costMinor: 2000n },
      ],
    });
    const purchaseB = await seedBankDonor(world, {
      vendorId: world.orderStore.id,
      merchant: world.orderStore.name,
      amountMinor: 3000n,
    });
    const purchaseC = await seedBankDonor(world, {
      vendorId: world.orderStore.id,
      merchant: world.orderStore.name,
      amountMinor: 2000n,
    });

    await refreshOracleReadSnapshots(ctx.db);
    const beforeBoth = await snapshotAllPublicTables(ctx.db);

    // Merge B into A -> receipt R1
    await mergePurchases(
      ctx.db,
      {
        keepId: codeOf(purchaseA.purchase),
        mergeIds: [codeOf(purchaseB.purchase)],
      },
      ctx.actor,
    );
    const r1 = await getUndoableReceiptId(ctx.db, purchaseA.purchase.shortcode);

    // Merge C into A -> receipt R2
    await mergePurchases(
      ctx.db,
      {
        keepId: codeOf(purchaseA.purchase),
        mergeIds: [codeOf(purchaseC.purchase)],
      },
      ctx.actor,
    );
    const r2 = await getUndoableReceiptId(ctx.db, purchaseA.purchase.shortcode);
    expect(r2).not.toBe(r1);

    // Attempting to undo R1 while R2 is still live MUST refuse and change nothing.
    const beforeRefused = await snapshotAllPublicTables(ctx.db, {
      includeReceipts: true,
    });
    const refusedR1 = await runUndoMerge(
      ctx.db,
      { id: purchaseA.purchase.shortcode, receiptId: r1 },
      ctx.actor,
    );
    expect(refusedR1.status).toBe("refused");
    if (refusedR1.status === "refused") assertPublicConflictOutput(refusedR1);
    const afterRefused = await snapshotAllPublicTables(ctx.db, {
      includeReceipts: true,
    });
    expect(diffExactWholeDatabase(beforeRefused, afterRefused)).toEqual([]);

    // Unwind in reverse order: R2 then R1.
    const undoR2 = await runUndoMerge(
      ctx.db,
      { id: purchaseA.purchase.shortcode, receiptId: r2 },
      ctx.actor,
    );
    expect(undoR2.status).toBe("undone");

    const undoR1 = await runUndoMerge(
      ctx.db,
      { id: purchaseA.purchase.shortcode, receiptId: r1 },
      ctx.actor,
    );
    expect(undoR1.status).toBe("undone");

    await refreshOracleReadSnapshots(ctx.db);
    const afterBoth = await snapshotAllPublicTables(ctx.db);
    const diff = diffDatabaseSnapshots(beforeBoth, afterBoth, {
      expectedUndonePairs: [
        {
          entityKind: "purchase",
          survivorId: purchaseA.purchase.id,
          donorId: purchaseB.purchase.id,
        },
        {
          entityKind: "purchase",
          survivorId: purchaseA.purchase.id,
          donorId: purchaseC.purchase.id,
        },
      ],
    });
    expect(diff.unexplained).toEqual([]);
  });

  it("7. automatic fold inside an import transaction uses a named section so undoing the fold leaves the rest of the import intact", async () => {
    const world = await seedWorld();
    const order = await seedOrder(world, {
      orderId: "SYN-SECTION-1",
      lines: [{ name: "Synthetic Lamp", costMinor: 4500n }],
    });
    const bankDonor = await seedBankDonor(world, {
      vendorId: world.orderStore.id,
      merchant: world.orderStore.name,
      amountMinor: 4500n,
    });
    // A second unrelated order created in the SAME enclosing import transaction.
    let importedSidePurchaseId = "";

    await withTransactionDatabase(ctx.db, async (txDb) => {
      const sideOrder = await insertWithShortcode(txDb, "purchase", {
        vendorId: world.orderStore.id,
        orderId: "SYN-IMPORT-OTHER-1",
        date: ORDER_DATE,
        statedTotal: 1999n,
        purchaserOverrideId: world.party.id,
      });
      importedSidePurchaseId = sideOrder.id;

      // Automatic fold runs inside the larger import transaction via foldPurchasePair.
      await foldPurchasePair(txDb, {
        primary: {
          id: order.purchase.id,
          shortcode: order.purchase.shortcode,
          orderId: order.purchase.orderId,
        },
        secondary: {
          id: bankDonor.purchase.id,
          shortcode: bankDonor.purchase.shortcode,
          orderId: bankDonor.purchase.orderId,
        },
        actor: ctx.actor,
      });
    });

    const receiptId = await getUndoableReceiptId(
      ctx.db,
      order.purchase.shortcode,
    );
    const undone = await runUndoMerge(
      ctx.db,
      { id: order.purchase.shortcode, receiptId },
      ctx.actor,
    );
    expect(undone).toMatchObject({ status: "undone" });

    // The folded bank donor and its lump Expense are restored.
    const [restoredDonor] = await getDb(ctx.db)
      .select({ deletedAt: purchase.deletedAt })
      .from(purchase)
      .where(eq(purchase.id, bankDonor.purchase.id));
    expect(restoredDonor?.deletedAt).toBeNull();

    const [restoredLump] = await getDb(ctx.db)
      .select({ deletedAt: expense.deletedAt })
      .from(expense)
      .where(eq(expense.id, bankDonor.lump.id));
    expect(restoredLump?.deletedAt).toBeNull();

    // The rest of the enclosing import transaction stayed intact!
    const [keptImport] = await getDb(ctx.db)
      .select({ id: purchase.id, deletedAt: purchase.deletedAt })
      .from(purchase)
      .where(
        eq(
          purchase.id,
          importedSidePurchaseId as typeof purchase.$inferSelect.id,
        ),
      );
    expect(keptImport).toEqual({
      id: importedSidePurchaseId,
      deletedAt: null,
    });
  });

  it("7b. automatic order import (reconcilePurchaseOrder -> foldBankOrder) inside an import transaction undoes the fold without losing the rest of the import", async () => {
    const world = await seedWorld();
    // Pre-existing itemized order Purchase AND a matching bank placeholder Purchase at the same store.
    const existingOrder = await seedOrder(world, {
      orderId: "SYN-AUTOFOLD-1",
      lines: [{ name: "Synthetic AutoFold Widget", costMinor: 4200n }],
    });
    const bankDonor = await seedBankDonor(world, {
      vendorId: world.orderStore.id,
      merchant: world.orderStore.name,
      amountMinor: 4200n,
    });
    const [obs] = await appendOrderEvidence(ctx.db, [
      {
        orderKey: sourceOrderKey({
          vendorId: world.orderStore.id,
          orderId: "SYN-AUTOFOLD-1",
        }),
        input: {
          vendorId: world.orderStore.id,
          vendorAccountId: null,
          ledgerPartyId: world.party.id,
          runId: null,
          source: {
            kind: "mail_message" as const,
            externalKey: "mail:syn-autofold-1",
            checksum: "e".repeat(64),
          },
          primaryDocumentImageId: null,
          screenshotImageId: null,
          extraction: {
            status: "ready" as const,
            candidate: {
              orderId: "SYN-AUTOFOLD-1",
              orderedAt: ORDER_DATE,
              merchant: world.orderStore.name,
              currency: "USD",
              printedGrandTotal: 42,
              sourceEvent: "confirmation" as const,
              lines: [
                {
                  title: "Synthetic AutoFold Widget",
                  amount: 42,
                  costType: "materials" as const,
                  lineKind: "principal" as const,
                },
              ],
              payments: [
                {
                  tender: "card" as const,
                  amount: 42,
                  cardLastFour: "4242",
                  chargedAt: `${ORDER_DATE}T12:00:00.000Z`,
                },
              ],
            },
          },
        },
      },
    ]);

    // Create an unrelated order inside the same import transaction to verify
    // undoing the automatic fold section preserves every other import write.
    let sideOrderId = "";
    await withTransactionDatabase(ctx.db, async (txDb) => {
      const sideOrder = await insertWithShortcode(txDb, "purchase", {
        vendorId: world.orderStore.id,
        orderId: "SYN-AUTOFOLD-SIDE-1",
        date: ORDER_DATE,
        statedTotal: 1500n,
        purchaserOverrideId: world.party.id,
      });
      sideOrderId = sideOrder.id;

      const reconciled = await reconcilePurchaseOrder(
        txDb,
        { kind: "order", observationId: obs!.id },
        { actor: ctx.actor },
      );
      expect(reconciled).toMatchObject({
        kind: "merged_duplicate",
        purchaseId: existingOrder.purchase.id,
        mergedPurchaseId: bankDonor.purchase.id,
      });
    });

    // Bank placeholder was folded into the order Purchase.
    const [foldedBank] = await getDb(ctx.db)
      .select({ deletedAt: purchase.deletedAt })
      .from(purchase)
      .where(eq(purchase.id, bankDonor.purchase.id));
    expect(foldedBank?.deletedAt).not.toBeNull();

    // Undo the automatic fold section!
    const receiptId = await getUndoableReceiptId(
      ctx.db,
      existingOrder.purchase.shortcode,
    );
    const undone = await runUndoMerge(
      ctx.db,
      { id: existingOrder.purchase.shortcode, receiptId },
      ctx.actor,
    );
    expect(undone).toMatchObject({ status: "undone" });

    // Order Purchase, its itemized Expense, and the side order STAY IN PLACE;
    // the bank placeholder & lump Expense are restored!
    const [keptOrder] = await getDb(ctx.db)
      .select({ deletedAt: purchase.deletedAt, orderId: purchase.orderId })
      .from(purchase)
      .where(eq(purchase.id, existingOrder.purchase.id));
    expect(keptOrder).toEqual({ deletedAt: null, orderId: "SYN-AUTOFOLD-1" });

    const keptOrderLines = await getDb(ctx.db)
      .select({ lineBasis: expense.lineBasis })
      .from(expense)
      .where(
        and(
          eq(expense.purchaseId, existingOrder.purchase.id),
          notDeleted(expense),
        ),
      );
    expect(keptOrderLines).toEqual([{ lineBasis: "item_line" }]);

    const [keptSide] = await getDb(ctx.db)
      .select({ deletedAt: purchase.deletedAt })
      .from(purchase)
      .where(eq(purchase.id, sideOrderId as typeof purchase.$inferSelect.id));
    expect(keptSide?.deletedAt).toBeNull();

    const [restoredBank] = await getDb(ctx.db)
      .select({ deletedAt: purchase.deletedAt })
      .from(purchase)
      .where(eq(purchase.id, bankDonor.purchase.id));
    expect(restoredBank?.deletedAt).toBeNull();

    const [restoredLump] = await getDb(ctx.db)
      .select({ deletedAt: expense.deletedAt })
      .from(expense)
      .where(eq(expense.id, bankDonor.lump.id));
    expect(restoredLump?.deletedAt).toBeNull();
  });

  async function seedMultiChargeFold() {
    const world = await seedWorld();
    await getDb(ctx.db)
      .insert(externalSource)
      .values({ slug: "monarch", label: "Monarch" })
      .onConflictDoNothing();
    const importBatch = await insertWithShortcode(ctx.db, "transactionImport", {
      source: "monarch",
      label: "syn-setfold.csv",
      fingerprint: "syn-setfold-fp",
    });
    const lumpA = await seedBankDonor(world, {
      vendorId: world.orderStore.id,
      merchant: world.orderStore.name,
      amountMinor: 2500n,
    });
    const lumpB = await seedBankDonor(world, {
      vendorId: world.orderStore.id,
      merchant: world.orderStore.name,
      amountMinor: 1500n,
    });
    for (const [idx, donor] of [lumpA, lumpB].entries()) {
      const strId = parseEntityId("sourceTransactionRecord", randomUUID());
      await insertWithShortcode(ctx.db, "sourceTransactionRecord", {
        id: strId,
        eventId: strId,
        source: "monarch",
        batchId: importBatch.id,
        accountId: world.cardAccount.id,
        accountDescriptor: "Synthetic Visa Card",
        statementDate: ORDER_DATE,
        amount: donor.tx.amount,
        providerAmount: donor.tx.amount,
        rawDescription: world.orderStore.name,
        providerStatus: "posted",
        acceptedTransactionId: donor.tx.id,
        identityScope: `monarch:${world.cardAccount.id}`,
        identityKind: "provider",
        providerIdentity: `syn-prov-${idx}:${strId}`,
        providerTransactionId: `syn-prov-${idx}`,
        factFingerprint: `syn-prov-${idx}:${strId}`,
      });
    }
    const [obs] = await appendOrderEvidence(ctx.db, [
      {
        orderKey: sourceOrderKey({
          vendorId: world.orderStore.id,
          orderId: "SYN-SETFOLD-NEW-1",
        }),
        input: {
          vendorId: world.orderStore.id,
          vendorAccountId: null,
          ledgerPartyId: world.party.id,
          runId: null,
          source: {
            kind: "mail_message" as const,
            externalKey: "mail:syn-setfold-new-1",
            checksum: "d".repeat(64),
          },
          primaryDocumentImageId: null,
          screenshotImageId: null,
          extraction: {
            status: "ready" as const,
            candidate: {
              orderId: "SYN-SETFOLD-NEW-1",
              orderedAt: ORDER_DATE,
              merchant: world.orderStore.name,
              currency: "USD",
              printedGrandTotal: 40,
              sourceEvent: "confirmation" as const,
              lines: [
                {
                  title: "Synthetic Set Item 1",
                  amount: 25,
                  costType: "materials" as const,
                  lineKind: "principal" as const,
                },
                {
                  title: "Synthetic Set Item 2",
                  amount: 15,
                  costType: "materials" as const,
                  lineKind: "principal" as const,
                },
              ],
              payments: [
                {
                  tender: "card" as const,
                  amount: 25,
                  cardLastFour: "4242",
                  chargedAt: `${ORDER_DATE}T10:00:00.000Z`,
                },
                {
                  tender: "card" as const,
                  amount: 15,
                  cardLastFour: "4242",
                  chargedAt: `${ORDER_DATE}T14:00:00.000Z`,
                },
              ],
            },
          },
        },
      },
    ]);

    const reconciled = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: obs!.id },
      { actor: ctx.actor },
    );
    expect(reconciled).toMatchObject({
      kind: "merged_duplicate",
    });
    if (reconciled.kind !== "merged_duplicate") throw new Error("unreachable");

    const receiptId = await getUndoableReceiptId(
      ctx.db,
      reconciled.purchaseShortcode,
    );
    expect(reconciled.settlementFoldId).toBeTruthy();
    const foldInput = {
      purchaseId: reconciled.purchaseId,
      foldId: reconciled.settlementFoldId!,
    };
    return { reconciled, lumpA, lumpB, foldInput, receiptId };
  }

  async function multiChargeRecovery() {
    const { reconciled, lumpA, lumpB, foldInput, receiptId } =
      await seedMultiChargeFold();
    const separate = () =>
      runUndoMerge(
        ctx.db,
        { id: reconciled.purchaseShortcode, receiptId },
        ctx.actor,
      );
    const reverseImport = () =>
      undoOrderSettlementSetFold(ctx.db, foldInput, ctx.actor);
    const snapshot = () =>
      snapshotAllPublicTables(ctx.db, { includeReceipts: true });
    const checkBooks = async (stage: "folded" | "separated" | "reversed") => {
      const expenses = await getDb(ctx.db)
        .select({
          id: expense.id,
          purchaseId: expense.purchaseId,
          cost: expense.cost,
        })
        .from(expense)
        .where(notDeleted(expense));
      const allocations = await getDb(ctx.db)
        .select({
          transactionId: financialTransactionAllocation.transactionId,
          purchaseId: financialTransactionAllocation.purchaseId,
          amount: financialTransactionAllocation.amountMinor,
        })
        .from(financialTransactionAllocation)
        .where(notDeleted(financialTransactionAllocation));
      expect(expenses.reduce((sum, row) => sum + (row.cost ?? 0n), 0n)).toBe(
        stage === "separated" ? 8000n : 4000n,
      );
      expect(allocations).toHaveLength(2);
      for (const donor of [lumpA, lumpB]) {
        expect(allocations).toContainEqual({
          transactionId: donor.tx.id,
          purchaseId:
            stage === "folded" ? reconciled.purchaseId : donor.purchase.id,
          amount: donor.tx.amount,
        });
        if (stage === "folded") continue;
        expect(expenses).toContainEqual(
          expect.objectContaining({
            id: donor.lump.id,
            purchaseId: donor.purchase.id,
          }),
        );
        const [restored] = await getDb(ctx.db)
          .select({ deletedAt: purchase.deletedAt })
          .from(purchase)
          .where(eq(purchase.id, donor.purchase.id));
        expect(restored?.deletedAt).toBeNull();
      }
      expect(
        expenses.filter((row) => row.purchaseId === reconciled.purchaseId),
      ).toHaveLength(stage === "reversed" ? 0 : 2);
    };
    await checkBooks("folded");
    const verify = async (stage: "separated" | "reversed") => {
      await checkBooks(stage);
      expect(
        (await readWriteReceiptHeader(ctx.db, receiptId))?.undoneAt,
      ).toBeInstanceOf(Date);
    };
    return { reconciled, separate, reverseImport, snapshot, verify };
  }

  it("7c. separation restores both bank purchases and keeps the imported order", async () => {
    const { reconciled, separate, reverseImport, snapshot, verify } =
      await multiChargeRecovery();
    expect(await separate()).toMatchObject({
      status: "undone",
      alreadyUndone: false,
    });
    const [order] = await getDb(ctx.db)
      .select({ deletedAt: purchase.deletedAt, orderId: purchase.orderId })
      .from(purchase)
      .where(eq(purchase.id, parseEntityId("purchase", reconciled.purchaseId)));
    expect(order).toEqual({
      deletedAt: null,
      orderId: "SYN-SETFOLD-NEW-1",
    });

    await verify("separated");
    const before = await snapshot();
    await expect(reverseImport()).rejects.toThrow(
      /no live multi-charge settlement fold|changed after the fold/u,
    );
    expect(diffExactWholeDatabase(before, await snapshot())).toEqual([]);
  });

  it("7c. import reversal restores the bank purchases and removes the order", async () => {
    const { separate, reverseImport, snapshot, verify } =
      await multiChargeRecovery();
    expect(await reverseImport()).toMatchObject({ replayed: false });
    await verify("reversed");
    const before = await snapshot();
    await expect(separate()).rejects.toThrow(/Purchase not found.*deleted/u);
    expect(diffExactWholeDatabase(before, await snapshot())).toEqual([]);
  });

  const matrixModes = [
    "none",
    "later_edit",
    "unrelated_edit",
    "later_member_decision",
    "newly_attached_record",
    "freshness_update",
  ] as const;

  it.each(matrixModes)(
    "8. Purchase merge later-change matrix: %s",
    async (mode) => {
      const world = await seedWorld();
      const order = await seedOrder(world, {
        orderId: `SYN-MAT-${mode}`,
        lines: [{ name: "Synthetic Matrix Item", costMinor: 5000n }],
      });
      const donor = await seedBankDonor(world, {
        vendorId: world.bankStore.id,
        amountMinor: 5001n,
      });
      const locator = await getDb(ctx.db)
        .insert(browserOrderLocator)
        .values({
          ledgerPartyId: world.party.id,
          vendorId: world.orderStore.id,
          purchaseId: order.purchase.id,
          orderKey: `order:syn-mat-${mode}`,
          orderId: `SYN-MAT-${mode}`,
          detailUrl: `https://synthetic.example/orders/${mode}`,
          verifiedAt: new Date("2026-09-12T10:00:00Z"),
        })
        .returning({ id: browserOrderLocator.id });

      const exemptCols =
        mode === "freshness_update"
          ? new Map([["BrowserOrderLocator", ["verifiedAt", "updatedAt"]]])
          : undefined;
      await refreshOracleReadSnapshots(ctx.db);
      const beforeMerge = await snapshotAllPublicTables(ctx.db, {
        exemptColumnsByTable: exemptCols,
      });

      await mergePurchases(
        ctx.db,
        {
          keepId: codeOf(order.purchase),
          mergeIds: [codeOf(donor.purchase)],
        },
        ctx.actor,
      );
      const receiptId = await getUndoableReceiptId(
        ctx.db,
        order.purchase.shortcode,
      );

      if (mode === "later_edit") {
        const edited = await getDb(ctx.db)
          .update(expense)
          .set({ notes: "Member edited the merge's adjustment line" })
          .where(
            and(
              eq(expense.purchaseId, order.purchase.id),
              eq(expense.lineKind, "other_adjustment"),
            ),
          )
          .returning({ id: expense.id });
        if (edited.length !== 1)
          throw new Error("Expected one merge-created adjustment line");
      } else if (mode === "unrelated_edit") {
        await getDb(ctx.db)
          .update(purchase)
          .set({ notes: "Member edited notes after merge" })
          .where(eq(purchase.id, order.purchase.id));
      } else if (mode === "later_member_decision") {
        const [s, o] = [
          `purchase:${order.purchase.id}`,
          `purchase:${donor.purchase.id}`,
        ].sort();
        await getDb(ctx.db).insert(decision).values({
          channel: decisionChannel.enum.identity,
          subject: s!,
          slot: o!,
          field: null,
          kind: decisionKind.enum.same,
          value: null,
          other: o!,
          proposalHash: null,
          actorKind: decisionActorKind.enum.member,
          actorId: ctx.actor.userId,
        });
      } else if (mode === "newly_attached_record") {
        await insertWithShortcode(ctx.db, "expense", {
          purchaseId: order.purchase.id,
          name: "Synthetic Post-Merge Add-On",
          cost: 900n,
          date: ORDER_DATE,
          costType: "materials",
          trade: "other",
          lineKind: "principal",
          lineBasis: "item_line",
          economicRole: "vendor",
          future: false,
        });
      } else if (mode === "freshness_update") {
        await getDb(ctx.db)
          .update(browserOrderLocator)
          .set({ verifiedAt: new Date("2026-09-13T12:00:00Z") })
          .where(eq(browserOrderLocator.id, locator[0]!.id));
      }

      const beforeUndo = await snapshotAllPublicTables(ctx.db, {
        includeReceipts: true,
      });
      const out = await runUndoMerge(
        ctx.db,
        { id: order.purchase.shortcode, receiptId },
        ctx.actor,
      );

      const expectSuccess =
        mode === "none" ||
        mode === "freshness_update" ||
        mode === "unrelated_edit";
      const result = await (async () => {
        if (!expectSuccess) {
          if (out.status !== "refused") {
            return { ok: false, detail: `expected refused, got ${out.status}` };
          }
          const leak =
            UUID_REGEX.test(out.reason) ||
            RAW_SCOPE_REGEX.test(out.reason) ||
            out.changedRecords.some(
              (r) =>
                UUID_REGEX.test(r.record) ||
                RAW_SCOPE_REGEX.test(r.record) ||
                UUID_REGEX.test(r.reason) ||
                RAW_SCOPE_REGEX.test(r.reason),
            );
          if (leak) {
            return { ok: false, detail: `leaked identifier: ${out.reason}` };
          }
          const afterRefused = await snapshotAllPublicTables(ctx.db, {
            includeReceipts: true,
          });
          const exactDiffs = diffExactWholeDatabase(beforeUndo, afterRefused);
          if (exactDiffs.length > 0) {
            return {
              ok: false,
              detail: `refused undo modified DB: ${JSON.stringify(exactDiffs)}`,
            };
          }
          return { ok: true, detail: "refused_clean" };
        }
        if (out.status !== "undone") {
          return {
            ok: false,
            detail: `expected undone, got ${out.status}: ${out.reason}`,
          };
        }
        if (mode === "unrelated_edit") {
          // The merge never changed notes, so undo keeps the later edit.
          const [kept] = await getDb(ctx.db)
            .select({ notes: purchase.notes })
            .from(purchase)
            .where(eq(purchase.id, order.purchase.id));
          if (kept?.notes !== "Member edited notes after merge")
            return { ok: false, detail: `later notes lost: ${kept?.notes}` };
          await getDb(ctx.db)
            .update(purchase)
            .set({
              notes: order.purchase.notes,
              updatedAt: order.purchase.updatedAt,
            })
            .where(eq(purchase.id, order.purchase.id));
        }
        await refreshOracleReadSnapshots(ctx.db);
        const afterUndo = await snapshotAllPublicTables(ctx.db, {
          exemptColumnsByTable: exemptCols,
        });
        const diff = diffDatabaseSnapshots(beforeMerge, afterUndo, {
          expectedUndonePairs: [
            {
              entityKind: "purchase",
              survivorId: order.purchase.id,
              donorId: donor.purchase.id,
            },
          ],
        });
        if (diff.unexplained.length > 0) {
          return {
            ok: false,
            detail: `unexplained oracle diff: ${JSON.stringify(diff.unexplained)}`,
          };
        }
        return { ok: true, detail: "undone_clean" };
      })();
      expect(result).toEqual({
        ok: true,
        detail: expectSuccess ? "undone_clean" : "refused_clean",
      });
    },
  );

  it("9. after undo, the two Purchases are recorded as distinct, and neither the catch-up sweep nor re-importing the same order email merges them again", async () => {
    const world = await seedWorld();
    const order = await seedOrder(world, {
      orderId: "SYN-NOREMERGE-1",
      lines: [{ name: "Synthetic Grinder", costMinor: 6400n }],
    });
    const bankDonor = await seedBankDonor(world, {
      vendorId: world.orderStore.id,
      merchant: world.orderStore.name,
      amountMinor: 6400n,
    });

    // Automatic fold (systemActor, like catch-up sweep / auto-import) -> undo by member.
    await foldPurchasePair(ctx.db, {
      primary: {
        id: order.purchase.id,
        shortcode: order.purchase.shortcode,
        orderId: order.purchase.orderId,
      },
      secondary: {
        id: bankDonor.purchase.id,
        shortcode: bankDonor.purchase.shortcode,
        orderId: bankDonor.purchase.orderId,
      },
      actor: systemActor(),
    });
    const receiptId = await getUndoableReceiptId(
      ctx.db,
      order.purchase.shortcode,
    );
    const undone = await runUndoMerge(
      ctx.db,
      { id: order.purchase.shortcode, receiptId },
      ctx.actor,
    );
    expect(undone).toMatchObject({ status: "undone" });

    // Verify canonical distinct identity decision was written.
    const [subj, other] = [
      `purchase:${order.purchase.id}`,
      `purchase:${bankDonor.purchase.id}`,
    ].sort();
    const [distinctRow] = await getDb(ctx.db)
      .select({ kind: decisionCurrentState.kind })
      .from(decisionCurrentState)
      .where(
        and(
          eq(decisionCurrentState.channel, "identity"),
          eq(decisionCurrentState.subject, subj!),
          eq(decisionCurrentState.slot, other!),
        ),
      );
    expect(distinctRow?.kind).toBe("distinct");

    // 9a. Catch-up duplicate sweep must NOT re-merge them!
    const sweep = await convergeFinanceDuplicatesPage(ctx.db, {
      maxMerges: 10,
    });
    expect(sweep.merged).toBe(0);

    const bothLiveAfterSweep = await getDb(ctx.db)
      .select({ id: purchase.id, deletedAt: purchase.deletedAt })
      .from(purchase)
      .where(
        sql`${purchase.id} IN (${order.purchase.id}::uuid, ${bankDonor.purchase.id}::uuid)`,
      );
    expect(bothLiveAfterSweep.every((r) => r.deletedAt === null)).toBe(true);

    // 9b. Re-importing the same order email — FIRST without card payments (merge_bank_into_itemized
    // path with no prior linked observation) AND THEN with card payments (settlement-set path) —
    // must NOT re-merge them!
    for (const [label, payments] of [
      ["without-payments", []],
      [
        "with-payments",
        [
          {
            tender: "card" as const,
            amount: 64,
            cardLastFour: "4242",
            chargedAt: `${ORDER_DATE}T12:00:00.000Z`,
          },
        ],
      ],
    ] as const) {
      const [reimportedObs] = await appendOrderEvidence(ctx.db, [
        {
          orderKey: sourceOrderKey({
            vendorId: world.orderStore.id,
            orderId: "SYN-NOREMERGE-1",
          }),
          input: {
            vendorId: world.orderStore.id,
            vendorAccountId: null,
            ledgerPartyId: world.party.id,
            runId: null,
            source: {
              kind: "mail_message" as const,
              externalKey: `mail:syn-noremerge-reimport-${label}`,
              checksum:
                label === "with-payments" ? "f".repeat(64) : "9".repeat(64),
            },
            primaryDocumentImageId: null,
            screenshotImageId: null,
            extraction: {
              status: "ready" as const,
              candidate: {
                orderId: "SYN-NOREMERGE-1",
                orderedAt: ORDER_DATE,
                merchant: world.orderStore.name,
                currency: "USD",
                printedGrandTotal: 64,
                sourceEvent: "confirmation" as const,
                lines: [
                  {
                    title: "Synthetic Grinder",
                    amount: 64,
                    costType: "materials" as const,
                    lineKind: "principal" as const,
                  },
                ],
                payments: [...payments],
              },
            },
          },
        },
      ]);

      const reconciled = await reconcilePurchaseOrder(
        ctx.db,
        { kind: "order", observationId: reimportedObs!.id },
        { actor: ctx.actor },
      );
      expect(reconciled.kind).not.toBe("merged_duplicate");
    }

    const bothLiveAfterReimport = await getDb(ctx.db)
      .select({ id: purchase.id, deletedAt: purchase.deletedAt })
      .from(purchase)
      .where(
        sql`${purchase.id} IN (${order.purchase.id}::uuid, ${bankDonor.purchase.id}::uuid)`,
      );
    expect(bothLiveAfterReimport).toHaveLength(2);
    expect(bothLiveAfterReimport.every((r) => r.deletedAt === null)).toBe(true);
  });

  it("10. legacy restoreFoldedPurchases remains operational for pre-existing folds", async () => {
    const world = await seedWorld();
    const order = await seedOrder(world, {
      orderId: "SYN-LEGACY-RESTORE-1",
      lines: [{ name: "Synthetic Legacy Item", costMinor: 3100n }],
    });
    const bankDonor = await seedBankDonor(world, {
      vendorId: world.orderStore.id,
      merchant: world.orderStore.name,
      amountMinor: 3100n,
    });
    await mergePurchases(
      ctx.db,
      {
        keepId: codeOf(order.purchase),
        mergeIds: [codeOf(bankDonor.purchase)],
      },
      ctx.actor,
    );

    await restoreFoldedPurchases(ctx.db, {
      purchaseIds: [bankDonor.purchase.id],
      expenseIds: [bankDonor.lump.id],
      redirects: [],
      now: new Date(),
    });

    const [restored] = await getDb(ctx.db)
      .select({ deletedAt: purchase.deletedAt })
      .from(purchase)
      .where(eq(purchase.id, bankDonor.purchase.id));
    expect(restored?.deletedAt).toBeNull();

    // Ensure open NeedsYou questions don't interfere when unrelated.
    const openNy = await getDb(ctx.db)
      .select({ id: needsYouQuestion.id })
      .from(needsYouQuestion)
      .where(eq(needsYouQuestion.primaryEntityId, bankDonor.purchase.id));
    expect(openNy).toEqual([]);
  });

  it.each(["updateFinancialTransactions", "updateBankTransactions"] as const)(
    "11. undo refuses when the charge behind a merged bank placeholder was voided via %s",
    async (voidPath) => {
      const world = await seedWorld();
      const order = await seedOrder(world, {
        orderId: `SYN-VOID-${voidPath}`,
        lines: [{ name: "Synthetic Voided Item", costMinor: 5000n }],
      });
      const bankDonor = await seedBankDonor(world, {
        vendorId: world.orderStore.id,
        merchant: world.orderStore.name,
        amountMinor: 5000n,
      });

      await mergePurchases(
        ctx.db,
        {
          keepId: codeOf(order.purchase),
          mergeIds: [codeOf(bankDonor.purchase)],
        },
        ctx.actor,
      );
      const receiptId = await getUndoableReceiptId(
        ctx.db,
        order.purchase.shortcode,
      );

      if (voidPath === "updateFinancialTransactions") {
        await updateFinancialTransactions(
          ctx.db,
          [
            {
              shortcode: parseShortcodeFor(
                "financialTransaction",
                bankDonor.tx.shortcode,
              ),
              data: { status: "void" },
            },
          ],
          ctx.actor,
        );
      } else {
        await updateBankTransactions(
          ctx.db,
          [{ id: bankDonor.tx.id, values: { status: "void" } }],
          ctx.actor,
        );
      }

      const beforeUndo = await snapshotAllPublicTables(ctx.db, {
        includeReceipts: true,
      });
      const out = await runUndoMerge(
        ctx.db,
        { id: order.purchase.shortcode, receiptId },
        ctx.actor,
      );

      expect(out.status).toBe("refused");
      if (out.status === "refused") {
        assertPublicConflictOutput(out);
      }

      const afterUndo = await snapshotAllPublicTables(ctx.db, {
        includeReceipts: true,
      });
      expect(diffExactWholeDatabase(beforeUndo, afterUndo)).toEqual([]);

      const liveExpenses = await getDb(ctx.db)
        .select({ id: expense.id, cost: expense.cost })
        .from(expense)
        .where(
          and(
            notDeleted(expense),
            sql`${expense.purchaseId} IN (${order.purchase.id}::uuid, ${bankDonor.purchase.id}::uuid)`,
          ),
        );
      expect(liveExpenses).toHaveLength(1);
    },
  );

  it("12. after undo, replaying a null-orderId observation (system actor) does not re-fold the distinct pair", async () => {
    const world = await seedWorld();
    const order = await seedOrder(world, {
      orderId: null,
      lines: [{ name: "Synthetic Orderless Item", costMinor: 5800n }],
    });
    const bankDonor = await seedBankDonor(world, {
      vendorId: world.orderStore.id,
      merchant: world.orderStore.name,
      amountMinor: 5800n,
    });

    await foldPurchasePair(ctx.db, {
      primary: {
        id: order.purchase.id,
        shortcode: order.purchase.shortcode,
        orderId: null,
      },
      secondary: {
        id: bankDonor.purchase.id,
        shortcode: bankDonor.purchase.shortcode,
        orderId: null,
      },
      actor: systemActor(),
    });
    const receiptId = await getUndoableReceiptId(
      ctx.db,
      order.purchase.shortcode,
    );
    const undone = await runUndoMerge(
      ctx.db,
      { id: order.purchase.shortcode, receiptId },
      ctx.actor,
    );
    expect(undone).toMatchObject({ status: "undone" });

    const [replayedObs] = await appendOrderEvidence(ctx.db, [
      {
        orderKey: sourceOrderKey({
          vendorId: world.orderStore.id,
          orderId: null,
          orderLocator: "syn-null-order-replay",
        }),
        input: {
          vendorId: world.orderStore.id,
          vendorAccountId: null,
          ledgerPartyId: world.party.id,
          runId: null,
          source: {
            kind: "mail_message",
            externalKey: "mail:syn-null-order-replay",
            checksum: "a".repeat(64),
          },
          primaryDocumentImageId: null,
          screenshotImageId: null,
          extraction: {
            status: "ready",
            candidate: {
              orderId: null,
              orderedAt: ORDER_DATE,
              merchant: world.orderStore.name,
              currency: "USD",
              printedGrandTotal: 58,
              sourceEvent: "confirmation",
              lines: [
                {
                  title: "Synthetic Orderless Item",
                  amount: 58,
                  costType: "materials",
                  lineKind: "principal",
                },
              ],
              payments: [],
            },
          },
        },
      },
    ]);

    const reconciled = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: replayedObs!.id },
      { actor: systemActor() },
    );
    expect(reconciled.kind).not.toBe("merged_duplicate");

    const bothLive = await getDb(ctx.db)
      .select({ id: purchase.id, deletedAt: purchase.deletedAt })
      .from(purchase)
      .where(
        sql`${purchase.id} IN (${order.purchase.id}::uuid, ${bankDonor.purchase.id}::uuid)`,
      );
    expect(bothLive).toHaveLength(2);
    expect(bothLive.every((r) => r.deletedAt === null)).toBe(true);
  });

  it("13. a distinct ruling on an older sibling-store purchase outside the reuse window does not block the current $42 order", async () => {
    const world = await seedWorld();
    const primaryStore = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Sibling Primary",
      website: "https://www.amazon.com",
    });
    const siblingStore = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Sibling Grocery",
      website: "https://www.wholefoodsmarket.com",
    });

    const olderSibling = await seedOrder(world, {
      vendorId: siblingStore.id,
      orderId: "SYN-REUSE-42",
      date: "2024-01-10",
      lines: [{ name: "Synthetic Old Sibling Item", costMinor: 4200n }],
    });
    const currentOrder = await seedOrder(world, {
      vendorId: primaryStore.id,
      orderId: "SYN-REUSE-42",
      date: ORDER_DATE,
      lines: [{ name: "Synthetic Current Item", costMinor: 4200n }],
    });
    const bankDonor = await seedBankDonor(world, {
      vendorId: primaryStore.id,
      merchant: primaryStore.name,
      date: ORDER_DATE,
      amountMinor: 4200n,
    });

    const [subj, other] = [
      `purchase:${olderSibling.purchase.id}`,
      `purchase:${bankDonor.purchase.id}`,
    ].sort();
    await getDb(ctx.db).insert(decision).values({
      channel: decisionChannel.enum.identity,
      subject: subj!,
      slot: other!,
      field: null,
      kind: decisionKind.enum.distinct,
      value: null,
      other: other!,
      proposalHash: null,
      actorKind: decisionActorKind.enum.member,
      actorId: ctx.actor.userId,
    });

    const [obs] = await appendOrderEvidence(ctx.db, [
      {
        orderKey: sourceOrderKey({
          vendorId: primaryStore.id,
          orderId: "SYN-REUSE-42",
        }),
        input: {
          vendorId: primaryStore.id,
          vendorAccountId: null,
          ledgerPartyId: world.party.id,
          runId: null,
          source: {
            kind: "mail_message",
            externalKey: "mail:syn-reuse-42",
            checksum: "b".repeat(64),
          },
          primaryDocumentImageId: null,
          screenshotImageId: null,
          extraction: {
            status: "ready",
            candidate: {
              orderId: "SYN-REUSE-42",
              orderedAt: ORDER_DATE,
              merchant: primaryStore.name,
              currency: "USD",
              printedGrandTotal: 42,
              sourceEvent: "confirmation",
              lines: [
                {
                  title: "Synthetic Current Item",
                  amount: 42,
                  costType: "materials",
                  lineKind: "principal",
                },
              ],
              payments: [],
            },
          },
        },
      },
    ]);

    const reconciled = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: obs!.id },
      { actor: systemActor() },
    );
    expect(reconciled).toMatchObject({
      kind: "merged_duplicate",
      purchaseId: currentOrder.purchase.id,
    });

    const [foldedBank] = await getDb(ctx.db)
      .select({ deletedAt: purchase.deletedAt })
      .from(purchase)
      .where(eq(purchase.id, bankDonor.purchase.id));
    expect(foldedBank?.deletedAt).not.toBeNull();
  });

  it("14. cross-store merge refuses when two credit lines share one refund allocation and exceed its amount", async () => {
    const world = await seedWorld();
    const order = await seedOrder(world, {
      orderId: "SYN-REFUND-EXCESS-1",
      lines: [{ name: "Synthetic Refunded Item", costMinor: 10_000n }],
    });
    const refundTx = await seedBankTransaction(ctx.db, {
      accountId: world.cardAccount.id,
      amount: -2000n,
      kind: "refund",
      status: "posted",
      merchant: world.orderStore.name,
      rawDescription: world.orderStore.name,
      transactionDate: ORDER_DATE,
      postedDate: ORDER_DATE,
    });
    await createPurchaseEventRecords(
      ctx.db,
      "FinancialTransactionAllocation",
      [
        {
          transactionId: refundTx.id,
          purchaseId: order.purchase.id,
          amountMinor: -2000n,
          confirmsMerchant: true,
        },
      ],
      ctx.actor,
    );
    for (const label of ["Synthetic Credit A", "Synthetic Credit B"]) {
      await insertWithShortcode(ctx.db, "expense", {
        purchaseId: order.purchase.id,
        name: label,
        cost: -2000n,
        date: ORDER_DATE,
        costType: "materials",
        trade: "other",
        lineKind: "other_adjustment",
        lineBasis: "item_line",
        economicRole: "vendor",
        future: false,
        bookingTransactionCode: refundTx.shortcode,
      });
    }
    const crossDonor = await seedBankDonor(world, {
      vendorId: world.bankStore.id,
      amountMinor: 10_000n,
    });

    await expect(
      mergePurchases(
        ctx.db,
        {
          keepId: codeOf(order.purchase),
          mergeIds: [codeOf(crossDonor.purchase)],
        },
        ctx.actor,
      ),
    ).rejects.toThrow(/does not match the linked refund allocation/u);

    const [donorRow] = await getDb(ctx.db)
      .select({ deletedAt: purchase.deletedAt })
      .from(purchase)
      .where(eq(purchase.id, crossDonor.purchase.id));
    expect(donorRow?.deletedAt).toBeNull();
  });

  it("15. payment-only bank donors never fill an order's null statedTotal", async () => {
    const world = await seedWorld();
    const order = await seedOrder(world, {
      orderId: "SYN-NULL-STATED-1",
      statedTotalMinor: null,
      lines: [{ name: "Synthetic Null-Total Item", costMinor: 5000n }],
    });
    const donorA = await seedBankDonor(world, {
      vendorId: world.bankStore.id,
      amountMinor: 3000n,
    });
    const donorB = await seedBankDonor(world, {
      vendorId: world.bankStore.id,
      amountMinor: 2000n,
    });

    await mergePurchases(
      ctx.db,
      {
        keepId: codeOf(order.purchase),
        mergeIds: [codeOf(donorA.purchase), codeOf(donorB.purchase)],
      },
      ctx.actor,
    );

    const [survivor] = await getDb(ctx.db)
      .select({ statedTotal: purchase.statedTotal })
      .from(purchase)
      .where(eq(purchase.id, order.purchase.id));
    expect(survivor?.statedTotal).toBeNull();
  });

  it.each(["misbound audit", "later live receipt"] as const)(
    "settlement import reversal refuses a %s atomically",
    async (mode) => {
      const { reconciled, foldInput, receiptId } = await seedMultiChargeFold();
      const { receiptId: otherReceiptId } = await withTransactionDatabase(
        ctx.db,
        (tx) =>
          withWriteReceipt(
            tx,
            {
              section: "bank-order-set-fold",
              entityKind: "purchase",
              survivorId: reconciled.purchaseId,
            },
            async () => undefined,
          ),
      );
      if (mode === "misbound audit") {
        const db = getDb(ctx.db);
        await db.execute(sql`
          UPDATE "WriteReceipt" AS other SET "donorIds" = original."donorIds"
          FROM "WriteReceipt" AS original
          WHERE original.id = ${receiptId}::uuid AND other.id = ${otherReceiptId}::uuid
        `);
        await db
          .update(auditLog)
          .set({
            changes: sql`jsonb_set(${auditLog.changes}, '{mergeReceiptId,to}', to_jsonb(${otherReceiptId}::text))`,
          })
          .where(
            and(
              eq(auditLog.entityId, reconciled.purchaseId),
              sql`${auditLog.changes} #>> '{settlementSetConverged,to,foldId}' = ${foldInput.foldId}`,
            ),
          );
      }

      const before = await snapshotAllPublicTables(ctx.db, {
        includeReceipts: true,
      });
      await expect(
        undoOrderSettlementSetFold(ctx.db, foldInput, ctx.actor),
      ).rejects.toMatchObject({
        conflicts: expect.arrayContaining([
          expect.objectContaining({
            reason:
              mode === "misbound audit"
                ? "receipt_tampered"
                : "later_live_receipt",
          }),
        ]),
      });
      const after = await snapshotAllPublicTables(ctx.db, {
        includeReceipts: true,
      });
      expect(diffExactWholeDatabase(before, after)).toEqual([]);
    },
  );

  it("does not close a recorded fold after its decision is superseded", async () => {
    const { foldInput, receiptId } = await seedMultiChargeFold();
    const db = getDb(ctx.db);
    const [original] = await db
      .select()
      .from(decision)
      .where(
        and(
          eq(decision.subject, `settlementSetFold:${foldInput.purchaseId}`),
          sql`${decision.value} ->> 'foldId' = ${foldInput.foldId}`,
        ),
      );
    if (!original) throw new Error("Expected the original fold decision");
    const { id: _id, ...replacement } = original;
    await db.insert(decision).values({
      ...replacement,
      at: new Date(original.at.getTime() + 1000),
    });

    await expect(
      undoOrderSettlementSetFold(ctx.db, foldInput, ctx.actor),
    ).rejects.toMatchObject({
      receiptId,
      conflicts: expect.arrayContaining([
        expect.objectContaining({ reason: "receipt_tampered" }),
      ]),
    });
    expect(
      (await readWriteReceiptHeader(ctx.db, receiptId))?.undoneAt,
    ).toBeNull();
  });
});
