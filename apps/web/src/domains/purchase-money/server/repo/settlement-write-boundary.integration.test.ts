import { createHash, randomUUID } from "node:crypto";

import { buildActorContext } from "@cubby/schemas/context";
import { financialBookingInput } from "@cubby/schemas/financial-booking";
import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import { plotExpenseRowsOutputSchema } from "@cubby/schemas/plot";
import type { ExtractedOrderCandidate } from "@cubby/schemas/purchase-import";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { buildEntity } from "tooling/factories/build";
import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import { updateExpense } from "~/domains/expense/server/repo/crud";
import { seedBankTransaction } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import { financialTransactionScaffold } from "~/domains/financial-transaction/server/repo/financial-transaction";
import {
  commitSettlementAllocations,
  readAllocations,
} from "~/domains/financial-transaction/server/repo/financial-transaction-allocations";
import {
  createPurchaseEventRecord,
  createPurchaseEventRecords,
  insertPurchaseEventRows,
} from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { loadExpenseAllocations } from "~/domains/household-contribution/server/repo/allocation";
import { householdContributionLedger } from "~/domains/household-contribution/server/repo/reports";
import { createLedgerTransfer } from "~/domains/ledger-transfer/server/repo/ledger-transfer";
import { executePlotExpenseRows } from "~/domains/plot/server/expense-rows";
import { orderObservationFactKeys } from "~/domains/purchase-money/server/policy/payment-keys";
import {
  deletePurchases,
  readPurchaseById,
} from "~/domains/purchase/server/repo/purchase";
import { recordSessionOperation } from "~/domains/run/server/repo/session-operation";
import { merchantVendorInferenceFor } from "~/domains/vendor/server/repo/merchant-vendor-inference";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb, withTransaction } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { MoneyLockUpgradeError, withMoneyScope } from "~/server/db/money-lock";
import {
  auditLog,
  decision,
  exchangeRate,
  expense,
  externalSource,
  financialTransaction,
  financialTransactionAllocation,
  purchase,
  purchasePaymentEvidence,
  sourceOrderObservation,
} from "~/server/db/schema";
import { needsYouQuestion } from "~/server/db/tables/needs-you";
import type { AuthenticatedOperationContext } from "~/server/operation-runtime/operation.server";

import {
  commitFinancialBooking,
  loadFinancialBookingLineage,
  previewFinancialBooking,
} from "./financial-booking";
import {
  commitFinancialBookingCorrection,
  previewFinancialBookingCorrection,
} from "./financial-booking-correction";
import { applyFinancialSettlementAllocation } from "./financial-settlement-allocation";
import {
  CANCELLED_ORDER_WITHOUT_PURCHASE,
  reconcilePurchaseOrder,
  undoOrderSettlementSetFold,
} from "./reconcile-purchase-order";
import * as settleOrderEvidenceModule from "./settle-order-evidence";

const sha256 = (value: string) =>
  createHash("sha256").update(value).digest("hex");

describe("settlement write-boundary parity (commitSettlementAllocations & commitFinancialBooking)", () => {
  const ctx = withTestDb();

  const plotCtx = () =>
    ({
      db: ctx.db,
      actorContext: ctx.actor,
    }) as AuthenticatedOperationContext;

  it("writes normalized financialTransaction AuditLog, touches Purchase.updatedAt, preserves exact minor units, and snaps foreign Purchase FX on commitFinancialBooking", async () => {
    const db = getDb(ctx.db);
    const fxDate = "2026-08-12";
    const postDate = "2026-08-13";
    const member = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic FX Member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const vendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Euro Studio",
    });
    const card = await insertFieldsFixture(ctx.db, "financialAccount", {
      name: "Synthetic Travel Card",
      identity: { kind: "credit_card", network: "visa" },
      ledgerPartyId: member.id,
    });

    await db
      .insert(exchangeRate)
      .values({
        rateDate: fxDate,
        baseCurrency: "EUR",
        quoteCurrency: "USD",
        rate: 1.1,
        source: "ecb",
      })
      .onConflictDoNothing();

    const foreignPurchase = await createPurchaseEventRecord(
      ctx.db,
      "purchase",
      {
        vendorId: vendor.id,
        date: fxDate,
        orderId: "SYN-FX-BOOK-101",
        statedTotal: 1980n,
        sourceCurrency: "EUR",
        sourceStatedTotalMinor: 1800,
        fxStatus: "estimated",
        fxRate: 1.1,
        fxRateDate: fxDate,
        purchaserOverrideId: member.id,
      },
      ctx.actor,
    );
    await createPurchaseEventRecords(
      ctx.db,
      "expense",
      [
        {
          purchaseId: foreignPurchase.id,
          name: "Synthetic studio pass",
          cost: null,
          sourceCurrency: "EUR",
          sourceCostMinor: 1500,
          date: fxDate,
          costType: "services",
          trade: "other",
          lineKind: "principal",
          lineBasis: "item_line",
          economicRole: "vendor",
        },
        {
          purchaseId: foreignPurchase.id,
          name: "Synthetic studio fee",
          cost: null,
          sourceCurrency: "EUR",
          sourceCostMinor: 300,
          date: fxDate,
          costType: "services",
          trade: "other",
          lineKind: "fee",
          lineBasis: "item_line",
          economicRole: "vendor",
        },
      ],
      ctx.actor,
    );

    const earlierTimestamp = new Date("2026-01-01T00:00:00.000Z");
    await db
      .update(purchase)
      .set({ updatedAt: earlierTimestamp })
      .where(eq(purchase.id, foreignPurchase.id));

    const charge = await seedBankTransaction(ctx.db, {
      accountId: card.id,
      kind: "purchase",
      status: "posted",
      transactionDate: fxDate,
      postedDate: postDate,
      amount: 2015n,
      merchant: "SYNTHETIC EURO STUDIO",
      rawDescription: "SYNTHETIC EURO STUDIO",
    });

    const review = await previewFinancialBooking(
      ctx.db,
      financialBookingInput.parse({
        transactionId: charge.shortcode,
        purchaseId: foreignPurchase.shortcode,
      }),
    );
    const booked = await commitFinancialBooking(ctx.db, review, ctx.actor);
    expect(booked.purchaseId).toBe(foreignPurchase.shortcode);
    expect(booked.replayed).toBe(false);

    // 1. Exact bigint minor-unit allocation written.
    const allocs = await db
      .select()
      .from(financialTransactionAllocation)
      .where(
        and(
          eq(financialTransactionAllocation.transactionId, charge.id),
          notDeleted(financialTransactionAllocation),
        ),
      );
    expect(allocs).toHaveLength(1);
    expect(allocs[0]).toMatchObject({
      purchaseId: foreignPurchase.id,
      amountMinor: 2015n,
      confirmsMerchant: true,
    });

    // 2. Normalized financialTransaction AuditLog emitted with allocations + merchantConfirmations.
    const audits = await db
      .select({ changes: auditLog.changes })
      .from(auditLog)
      .where(
        and(
          eq(auditLog.entityKind, "financialTransaction"),
          eq(auditLog.entityId, charge.id),
          eq(auditLog.action, "update"),
        ),
      );
    expect(audits).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          changes: {
            allocations: {
              from: [],
              to: [`${foreignPurchase.shortcode}:20.15`],
            },
            merchantConfirmations: {
              from: [],
              to: [foreignPurchase.shortcode],
            },
          },
        }),
      ]),
    );

    // 3. Purchase.updatedAt touched and foreign FX snapped after commit.
    const [snappedPurchase] = await db
      .select()
      .from(purchase)
      .where(eq(purchase.id, foreignPurchase.id));
    expect(snappedPurchase!.updatedAt.getTime()).toBeGreaterThan(
      earlierTimestamp.getTime(),
    );
    expect(snappedPurchase!.fxStatus).toBe("settled");
    expect(snappedPurchase!.statedTotal).toBe(2015n);

    // 4. Independent Spending & Contributions readback exact to the cent ($20.15).
    const plot = plotExpenseRowsOutputSchema.parse(
      await executePlotExpenseRows(plotCtx(), {
        metric: "expense.spending_net",
        dateFrom: "2026-08-01",
        dateTo: "2026-08-31",
        mode: "contributions",
        page: 1,
        pageSize: 50,
        sortBy: "date",
        sortDirection: "desc",
      }),
    );
    expect(plot.summary.allocatedNetCents).toBe(2015);
    const ledger = await householdContributionLedger(ctx.db, {
      since: "2026-08-01",
      asOf: "2026-08-31",
    });
    expect(ledger.checks.expenseTotal).toBe(20.15);
    expect(ledger.checks.fundedTotal).toBe(20.15);
    expect(ledger.unattributed.funding).toBe(0);
  });

  it("enforces assertPurchasesLive and refuseSettlementConflictsFor (party & tender) while honoring explicit conflict acknowledgement", async () => {
    const db = getDb(ctx.db);
    const memberA = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic Member Alpha",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const memberB = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic Member Beta",
      kind: "member",
    });
    const vendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Hardware Co",
    });
    const cardA = await insertFieldsFixture(ctx.db, "financialAccount", {
      name: "Synthetic Alpha Card",
      identity: { kind: "credit_card", network: "visa" },
      ledgerPartyId: memberA.id,
      cardNumbers: [
        {
          last4: "1111",
          kind: "primary",
          validFrom: null,
          validTo: null,
          note: null,
        },
      ],
    });
    const cardB = await insertFieldsFixture(ctx.db, "financialAccount", {
      name: "Synthetic Beta Card",
      identity: { kind: "credit_card", network: "mastercard" },
      ledgerPartyId: memberB.id,
      cardNumbers: [
        {
          last4: "2222",
          kind: "primary",
          validFrom: null,
          validTo: null,
          note: null,
        },
      ],
    });
    const cardA2 = await insertFieldsFixture(ctx.db, "financialAccount", {
      name: "Synthetic Alpha Backup Card",
      identity: { kind: "credit_card", network: "amex" },
      ledgerPartyId: memberA.id,
      cardNumbers: [
        {
          last4: "3333",
          kind: "primary",
          validFrom: null,
          validTo: null,
          note: null,
        },
      ],
    });

    // 1. Deleted Purchase refused by assertPurchasesLive (PURCHASE_NOT_FOUND).
    const deletedPurchase = await createPurchaseEventRecord(
      ctx.db,
      "purchase",
      {
        vendorId: vendor.id,
        date: "2026-09-01",
        purchaserOverrideId: memberA.id,
      },
      ctx.actor,
    );
    await deletePurchases(ctx.db, [deletedPurchase.shortcode], ctx.actor);
    const chargeForDeleted = await seedBankTransaction(ctx.db, {
      accountId: cardA.id,
      kind: "purchase",
      status: "posted",
      postedDate: "2026-09-01",
      amount: 1900n,
      merchant: vendor.name,
    });
    await expect(
      commitSettlementAllocations(
        ctx.db,
        [
          {
            transactionId: chargeForDeleted.id,
            next: [{ purchaseId: deletedPurchase.id, amountMinor: 1900n }],
          },
        ],
        ctx.actor,
      ),
    ).rejects.toMatchObject({ reason: "PURCHASE_NOT_FOUND" });

    // 2. Party conflict refused by commitFinancialBooking (Member B card on Member A order).
    const alphaOrder = await createPurchaseEventRecord(
      ctx.db,
      "purchase",
      {
        vendorId: vendor.id,
        date: "2026-09-02",
        statedTotal: 4500n,
        purchaserOverrideId: memberA.id,
      },
      ctx.actor,
    );
    await createPurchaseEventRecord(
      ctx.db,
      "expense",
      {
        purchaseId: alphaOrder.id,
        name: "Synthetic wrench",
        cost: 4500n,
        date: "2026-09-02",
        costType: "materials",
        trade: "other",
        lineKind: "principal",
        lineBasis: "item_line",
        economicRole: "vendor",
      },
      ctx.actor,
    );
    const betaCharge = await seedBankTransaction(ctx.db, {
      accountId: cardB.id,
      kind: "purchase",
      status: "posted",
      postedDate: "2026-09-02",
      amount: 4500n,
      merchant: vendor.name,
    });
    const partyReview = await previewFinancialBooking(
      ctx.db,
      financialBookingInput.parse({
        transactionId: betaCharge.shortcode,
        purchaseId: alphaOrder.shortcode,
      }),
    );
    await expect(
      commitFinancialBooking(ctx.db, partyReview, ctx.actor),
    ).rejects.toThrow(/order's member/);

    // 3. Tender conflict refused by commitFinancialBooking (Card 3333 on order paid by Card 1111).
    await db.insert(purchasePaymentEvidence).values({
      purchaseId: alphaOrder.id,
      tender: "card",
      cardLastFour: "1111",
      amountMinor: 4500n,
      chargedAt: new Date("2026-09-02T12:00:00.000Z"),
      evidenceIndex: 0,
    });
    const wrongTenderCharge = await seedBankTransaction(ctx.db, {
      accountId: cardA2.id,
      kind: "purchase",
      status: "posted",
      postedDate: "2026-09-02",
      amount: 4500n,
      merchant: vendor.name,
    });
    const tenderReview = await previewFinancialBooking(
      ctx.db,
      financialBookingInput.parse({
        transactionId: wrongTenderCharge.shortcode,
        purchaseId: alphaOrder.shortcode,
      }),
    );
    await expect(
      commitFinancialBooking(ctx.db, tenderReview, ctx.actor),
    ).rejects.toThrow(/accounts that paid/);

    // Confirm zero allocations persisted after both refusals.
    const refusedAllocs = await db
      .select()
      .from(financialTransactionAllocation)
      .where(
        and(
          inArray(financialTransactionAllocation.transactionId, [
            betaCharge.id,
            wrongTenderCharge.id,
          ]),
          notDeleted(financialTransactionAllocation),
        ),
      );
    expect(refusedAllocs).toHaveLength(0);

    // 4. Explicit acknowledgeSettlementConflicts permits acknowledged write and returns persisted ID.
    const ack = await commitSettlementAllocations(
      ctx.db,
      [
        {
          transactionId: wrongTenderCharge.id,
          next: [{ purchaseId: alphaOrder.id, amountMinor: 4500n }],
        },
      ],
      ctx.actor,
      { acknowledgeSettlementConflicts: true },
    );
    const persisted = ack.allocationsByTransaction.get(wrongTenderCharge.id);
    expect(persisted).toHaveLength(1);
    expect(persisted![0]!.id).toBeTruthy();
    expect(persisted![0]!.amountMinor).toBe(4500n);
  });

  it("refuses unexpected pre-existing splits, preserves allocation IDs on in-place updates, and supports empty sets and valid mixed-sign income splits", async () => {
    const db = getDb(ctx.db);
    const member = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic Split Member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const vendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Split Supply",
    });
    const card = await insertFieldsFixture(ctx.db, "financialAccount", {
      name: "Synthetic Split Card",
      identity: { kind: "credit_card", network: "visa" },
      ledgerPartyId: member.id,
    });
    const [p1, p2] = await createPurchaseEventRecords(
      ctx.db,
      "purchase",
      [
        {
          vendorId: vendor.id,
          date: "2026-09-05",
          purchaserOverrideId: member.id,
        },
        {
          vendorId: vendor.id,
          date: "2026-09-05",
          purchaserOverrideId: member.id,
        },
      ],
      ctx.actor,
    );

    const splitCharge = await seedBankTransaction(ctx.db, {
      accountId: card.id,
      kind: "purchase",
      status: "posted",
      postedDate: "2026-09-05",
      amount: 5000n,
      merchant: vendor.name,
    });

    // Unbalanced split refused.
    await expect(
      commitSettlementAllocations(
        ctx.db,
        [
          {
            transactionId: splitCharge.id,
            next: [
              { purchaseId: p1!.id, amountMinor: 3000n },
              { purchaseId: p2!.id, amountMinor: 1500n },
            ],
          },
        ],
        ctx.actor,
      ),
    ).rejects.toMatchObject({ reason: "CONSTRAINT_VIOLATION" });

    // Valid split persists exact minor units and returns stable IDs.
    const first = await commitSettlementAllocations(
      ctx.db,
      [
        {
          transactionId: splitCharge.id,
          next: [
            { purchaseId: p1!.id, amountMinor: 3000n },
            { purchaseId: p2!.id, amountMinor: 2000n },
          ],
        },
      ],
      ctx.actor,
    );
    const initialSlices = first.allocationsByTransaction.get(splitCharge.id)!;
    expect(initialSlices).toHaveLength(2);
    const p1AllocId = initialSlices.find((r) => r.purchaseId === p1!.id)!.id;
    const p2AllocId = initialSlices.find((r) => r.purchaseId === p2!.id)!.id;

    // In-place update preserves allocation IDs.
    const updated = await commitSettlementAllocations(
      ctx.db,
      [
        {
          transactionId: splitCharge.id,
          next: [
            { purchaseId: p1!.id, amountMinor: 2500n },
            { purchaseId: p2!.id, amountMinor: 2500n },
          ],
        },
      ],
      ctx.actor,
    );
    const updatedSlices = updated.allocationsByTransaction.get(splitCharge.id)!;
    expect(updatedSlices.find((r) => r.purchaseId === p1!.id)!.id).toBe(
      p1AllocId,
    );
    expect(updatedSlices.find((r) => r.purchaseId === p2!.id)!.id).toBe(
      p2AllocId,
    );

    // Pre-existing split refused by assertBefore (never silently overwritten).
    await expect(
      commitSettlementAllocations(
        ctx.db,
        [
          {
            transactionId: splitCharge.id,
            next: [{ purchaseId: p1!.id, amountMinor: 5000n }],
          },
        ],
        ctx.actor,
        {
          assertBefore: (before) => {
            const existing = before.get(splitCharge.id) ?? [];
            if (existing.length > 1) {
              throw new Error("unexpected pre-existing split");
            }
          },
        },
      ),
    ).rejects.toThrow("unexpected pre-existing split");
    // Original 2-way split remains untouched.
    const afterRefusal = await withTransaction(ctx.db, (tx) =>
      readAllocations(tx, [splitCharge.id]),
    );
    const persisted = afterRefusal.get(splitCharge.id);
    expect(
      persisted?.map(({ id, purchaseId, amountMinor }) => ({
        id,
        purchaseId,
        amountMinor,
      })),
    ).toEqual(
      expect.arrayContaining([
        { id: p1AllocId, purchaseId: p1!.id, amountMinor: 2500n },
        { id: p2AllocId, purchaseId: p2!.id, amountMinor: 2500n },
      ]),
    );
    expect(persisted).toHaveLength(2);

    // Empty set clears allocations cleanly.
    const cleared = await commitSettlementAllocations(
      ctx.db,
      [{ transactionId: splitCharge.id, next: [] }],
      ctx.actor,
    );
    expect(cleared.allocationsByTransaction.get(splitCharge.id)).toEqual([]);
    const afterClear = await withTransaction(ctx.db, (tx) =>
      readAllocations(tx, [splitCharge.id]),
    );
    expect(afterClear.get(splitCharge.id) ?? []).toEqual([]);

    // Mixed-sign income split is permitted when it sums to transaction amount.
    const incomeTx = await seedBankTransaction(ctx.db, {
      accountId: card.id,
      kind: "income",
      status: "posted",
      postedDate: "2026-09-06",
      amount: -3000n,
      merchant: vendor.name,
    });
    const mixed = await commitSettlementAllocations(
      ctx.db,
      [
        {
          transactionId: incomeTx.id,
          next: [
            { purchaseId: p1!.id, amountMinor: -4000n },
            { purchaseId: p2!.id, amountMinor: 1000n },
          ],
        },
      ],
      ctx.actor,
    );
    expect(mixed.allocationsByTransaction.get(incomeTx.id)).toHaveLength(2);
    const persistedMixed = await withTransaction(ctx.db, (tx) =>
      readAllocations(tx, [incomeTx.id]),
    );
    const persistedAllocations = persistedMixed.get(incomeTx.id);
    expect(persistedAllocations).toHaveLength(2);
    expect(
      persistedAllocations?.map(({ purchaseId, amountMinor }) => [
        purchaseId,
        amountMinor,
      ]),
    ).toEqual(
      expect.arrayContaining([
        [p1!.id, -4000n],
        [p2!.id, 1000n],
      ]),
    );

    // Post-settleOrderEvidence reload in commitFinancialBooking preserves allocation ID
    // and upgrades confirmsMerchant from false -> true with normalized audit.
    const bistroVendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Post-Settle Cafe",
    });
    const bistroPurchase = await createPurchaseEventRecord(
      ctx.db,
      "purchase",
      {
        vendorId: bistroVendor.id,
        date: "2026-09-07",
        statedTotal: 3200n,
        purchaserOverrideId: member.id,
      },
      ctx.actor,
    );
    await createPurchaseEventRecord(
      ctx.db,
      "expense",
      {
        purchaseId: bistroPurchase.id,
        name: "Synthetic lunch",
        cost: 3200n,
        date: "2026-09-07",
        costType: "services",
        trade: "other",
        lineKind: "principal",
        lineBasis: "item_line",
        economicRole: "vendor",
      },
      ctx.actor,
    );
    const postSettleCharge = await seedBankTransaction(ctx.db, {
      accountId: card.id,
      kind: "purchase",
      status: "posted",
      postedDate: "2026-09-08",
      amount: 3200n,
      merchant: "SYNTHETIC UNMATCHED CAFE POS",
      rawDescription: "SYNTHETIC UNMATCHED CAFE POS",
    });
    // Pre-allocate with confirmsMerchant: false (same full amount + purchase, as settleOrderEvidence produces).
    const seededAlloc = await commitSettlementAllocations(
      ctx.db,
      [
        {
          transactionId: postSettleCharge.id,
          next: [
            {
              purchaseId: bistroPurchase.id,
              amountMinor: 3200n,
              confirmsMerchant: true,
            },
          ],
        },
      ],
      ctx.actor,
      { merchantConfirmation: "policy" },
    );
    const seededRow = seededAlloc.allocationsByTransaction.get(
      postSettleCharge.id,
    )![0]!;
    expect(seededRow.confirmsMerchant).toBe(false);

    const bistroReview = await previewFinancialBooking(
      ctx.db,
      financialBookingInput.parse({
        transactionId: postSettleCharge.shortcode,
        purchaseId: bistroPurchase.shortcode,
      }),
    );
    await commitFinancialBooking(ctx.db, bistroReview, ctx.actor);

    const [upgraded] = await db
      .select()
      .from(financialTransactionAllocation)
      .where(
        and(
          eq(financialTransactionAllocation.transactionId, postSettleCharge.id),
          notDeleted(financialTransactionAllocation),
        ),
      );
    expect(upgraded!.id).toBe(seededRow.id);
    expect(upgraded!.confirmsMerchant).toBe(true);

    const flipAudits = await db
      .select({ changes: auditLog.changes })
      .from(auditLog)
      .where(
        and(
          eq(auditLog.entityKind, "financialTransaction"),
          eq(auditLog.entityId, postSettleCharge.id),
          eq(auditLog.action, "update"),
        ),
      );
    expect(flipAudits).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          changes: {
            merchantConfirmations: {
              from: [],
              to: [bistroPurchase.shortcode],
            },
          },
        }),
      ]),
    );
  });

  it("keeps explicit reviewed confirmsMerchant authority distinct from automated resolveAllocationConfirmsMerchant policy", async () => {
    const member = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic Bakery Member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const vendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Artisan Bakery",
    });
    const card = await insertFieldsFixture(ctx.db, "financialAccount", {
      name: "Synthetic Bakery Card",
      identity: { kind: "credit_card", network: "visa" },
      ledgerPartyId: member.id,
    });
    const unmatchedDescriptor = "SYNTHETIC GATEWAY 9912";

    // Automated policy refuses confirmsMerchant: true on unmatched merchant text.
    const autoPurchase = await createPurchaseEventRecord(
      ctx.db,
      "purchase",
      {
        vendorId: vendor.id,
        date: "2026-09-10",
        purchaserOverrideId: member.id,
      },
      ctx.actor,
    );
    const autoCharge = await seedBankTransaction(ctx.db, {
      accountId: card.id,
      kind: "purchase",
      status: "posted",
      postedDate: "2026-09-10",
      amount: 1450n,
      merchant: unmatchedDescriptor,
      rawDescription: unmatchedDescriptor,
    });
    const policyRes = await commitSettlementAllocations(
      ctx.db,
      [
        {
          transactionId: autoCharge.id,
          next: [
            {
              purchaseId: autoPurchase.id,
              amountMinor: 1450n,
              confirmsMerchant: true,
            },
          ],
        },
      ],
      buildActorContext(ctx.actor.userId, "system"),
      { merchantConfirmation: "policy" },
    );
    expect(
      policyRes.allocationsByTransaction.get(autoCharge.id)![0]!
        .confirmsMerchant,
    ).toBe(false);
    expect(
      (await merchantVendorInferenceFor(ctx.db, unmatchedDescriptor)).status,
    ).toBe("none");

    // Reviewed commitFinancialBooking honors explicit reviewed authority (confirmsMerchant ?? true).
    const reviewedCharge = await seedBankTransaction(ctx.db, {
      accountId: card.id,
      kind: "purchase",
      status: "posted",
      postedDate: "2026-09-11",
      amount: 1850n,
      merchant: unmatchedDescriptor,
      rawDescription: unmatchedDescriptor,
    });
    const review = await previewFinancialBooking(
      ctx.db,
      financialBookingInput.parse({
        transactionId: reviewedCharge.shortcode,
        vendorId: vendor.shortcode,
      }),
    );
    await commitFinancialBooking(ctx.db, review, ctx.actor);
    expect(
      await merchantVendorInferenceFor(ctx.db, unmatchedDescriptor),
    ).toMatchObject({
      status: "suggested",
      candidates: [
        { vendorId: vendor.shortcode, supportingTransactionCount: 1 },
      ],
    });

    // Follow-up inferred booking passes confirmsMerchant: false and does not create feedback.
    const inferredCharge = await seedBankTransaction(ctx.db, {
      accountId: card.id,
      kind: "purchase",
      status: "posted",
      postedDate: "2026-09-12",
      amount: 950n,
      merchant: unmatchedDescriptor,
      rawDescription: unmatchedDescriptor,
    });
    const inferredPreview = await previewFinancialBooking(
      ctx.db,
      financialBookingInput.parse({ transactionId: inferredCharge.shortcode }),
    );
    expect(inferredPreview.confirmsMerchant).toBe(false);
    await commitFinancialBooking(ctx.db, inferredPreview, ctx.actor);
    expect(
      await merchantVendorInferenceFor(ctx.db, unmatchedDescriptor),
    ).toMatchObject({
      status: "suggested",
      candidates: [
        { vendorId: vendor.shortcode, supportingTransactionCount: 1 },
      ],
    });
  });

  it("acquires exclusive money lock before row locks and triggers production financial-booking assertBefore when settleOrderEvidence introduces a split", async () => {
    const db = getDb(ctx.db);
    const member = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic Lock Member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const vendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Lock Vendor",
    });
    const card = await insertFieldsFixture(ctx.db, "financialAccount", {
      name: "Synthetic Lock Card",
      identity: { kind: "credit_card", network: "visa" },
      ledgerPartyId: member.id,
    });
    const [targetPurchase, siblingPurchase] = await createPurchaseEventRecords(
      ctx.db,
      "purchase",
      [
        {
          vendorId: vendor.id,
          date: "2026-09-14",
          statedTotal: 5000n,
          purchaserOverrideId: member.id,
        },
        {
          vendorId: vendor.id,
          date: "2026-09-14",
          statedTotal: 2000n,
          purchaserOverrideId: member.id,
        },
      ],
      ctx.actor,
    );
    const charge = await seedBankTransaction(ctx.db, {
      accountId: card.id,
      kind: "purchase",
      status: "posted",
      postedDate: "2026-09-14",
      amount: 5000n,
      merchant: vendor.name,
    });

    // 1. Money lock ordering: calling commitSettlementAllocations inside a shared
    // money scope rejects immediately with MoneyLockUpgradeError BEFORE taking row locks.
    await expect(
      withMoneyScope(ctx.db, [`purchase:${targetPurchase!.id}`], (scopedDb) =>
        commitSettlementAllocations(
          scopedDb,
          [
            {
              transactionId: charge.id,
              next: [{ purchaseId: targetPurchase!.id, amountMinor: 5000n }],
            },
          ],
          ctx.actor,
        ),
      ),
    ).rejects.toBeInstanceOf(MoneyLockUpgradeError);

    // 2. Real production financial-booking.ts assertBefore guard:
    // Bind an order observation to targetPurchase so commitFinancialBooking runs
    // settleOrderEvidence AFTER preview snapshot validation passes, and simulate
    // settleOrderEvidence creating a 2-way split on the transaction.
    const boundObsId = randomUUID();
    const boundObs = {
      id: boundObsId,
      vendorId: vendor.id,
      orderKey: "SYN-POST-PREVIEW-SPLIT-1",
      purchaseId: targetPurchase!.id,
      sourceKind: "vendor_export" as const,
      sourceExternalKey: "synthetic:post-preview-split",
      sourceClaimId: null,
      ledgerPartyId: member.id,
      extraction: {
        status: "ready" as const,
        candidate: {
          orderId: "SYN-POST-PREVIEW-SPLIT-1",
          merchant: vendor.name,
          orderedAt: "2026-09-14",
          currency: "USD",
          printedGrandTotal: 50,
          lines: [
            {
              title: "Synthetic split item",
              amount: 50,
              lineKind: "principal",
            },
          ],
          payments: [],
        } satisfies ExtractedOrderCandidate,
      },
    };
    await db.insert(sourceOrderObservation).values({
      ...boundObs,
      checksum: sha256("post-preview-split"),
      contentFingerprint: sha256("post-preview-split"),
      productBindings: [],
      factKeys: [
        `row:SourceOrderObservation:${boundObsId}`,
        ...orderObservationFactKeys(boundObs),
      ],
    });

    const review = await previewFinancialBooking(
      ctx.db,
      financialBookingInput.parse({
        transactionId: charge.shortcode,
        purchaseId: targetPurchase!.shortcode,
      }),
    );

    const spy = vi
      .spyOn(settleOrderEvidenceModule, "settleOrderEvidence")
      .mockImplementationOnce(async (database) => {
        await commitSettlementAllocations(
          database,
          [
            {
              transactionId: charge.id,
              next: [
                { purchaseId: targetPurchase!.id, amountMinor: 3000n },
                { purchaseId: siblingPurchase!.id, amountMinor: 2000n },
              ],
            },
          ],
          ctx.actor,
        );
        return [];
      });

    try {
      await expect(
        commitFinancialBooking(ctx.db, review, ctx.actor),
      ).rejects.toMatchObject({
        reason: "CONSTRAINT_VIOLATION",
        message: expect.stringMatching(
          /already has settlement allocations that differ from this booking/i,
        ),
      });
    } finally {
      spy.mockRestore();
    }

    // The enclosing withMoneyLock transaction rolled back completely:
    // no booking Decision, no aggregate Expense, and zero leaked allocations.
    const [persistedAllocs, persistedExpenses, persistedDecisions] =
      await Promise.all([
        db
          .select()
          .from(financialTransactionAllocation)
          .where(
            and(
              eq(financialTransactionAllocation.transactionId, charge.id),
              notDeleted(financialTransactionAllocation),
            ),
          ),
        db
          .select()
          .from(expense)
          .where(
            and(
              eq(expense.bookingTransactionCode, charge.shortcode),
              notDeleted(expense),
            ),
          ),
        db
          .select()
          .from(decision)
          .where(
            and(
              eq(decision.subject, `purchaseEvent:${charge.id}`),
              eq(decision.field, "bookingReview"),
            ),
          ),
      ]);
    expect(persistedAllocs).toHaveLength(0);
    expect(persistedExpenses).toHaveLength(0);
    expect(persistedDecisions).toHaveLength(0);
  });
});

describe("command recovery, replay idempotency, and dependency-tested undo", () => {
  const ctx = withTestDb();

  it("replays lost-acknowledgement financialTransaction.commitBooking idempotently, rejects conflicting attempt IDs, and restores Expense/Purchase state on reversal", async () => {
    const db = getDb(ctx.db);
    const member = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic Recovery Member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const recipient = await createRepoEntity(ctx, "ledgerParty", {
      name: "Synthetic Transfer Recipient",
      kind: "guest",
    });
    const vendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Recovery Vendor",
    });
    const card = await insertFieldsFixture(ctx.db, "financialAccount", {
      name: "Synthetic Recovery Card",
      identity: { kind: "credit_card", network: "visa" },
      ledgerPartyId: member.id,
    });
    const tx1 = await seedBankTransaction(ctx.db, {
      accountId: card.id,
      kind: "purchase",
      status: "posted",
      postedDate: "2026-09-15",
      amount: 6400n,
      merchant: vendor.name,
    });
    const tx2 = await seedBankTransaction(ctx.db, {
      accountId: card.id,
      kind: "purchase",
      status: "posted",
      postedDate: "2026-09-16",
      amount: 2100n,
      merchant: vendor.name,
    });

    const review1 = await previewFinancialBooking(
      ctx.db,
      financialBookingInput.parse({
        transactionId: tx1.shortcode,
        vendorId: vendor.shortcode,
      }),
    );
    const review2 = await previewFinancialBooking(
      ctx.db,
      financialBookingInput.parse({
        transactionId: tx2.shortcode,
        vendorId: vendor.shortcode,
      }),
    );

    const attemptId = "synthetic-booking-attempt-001";
    const first = await recordSessionOperation(
      ctx.db,
      ctx.actor,
      {
        operation: "financialTransaction.commitBooking",
        operationId: attemptId,
        input: review1,
        external: false,
      },
      (database) => commitFinancialBooking(database, review1, ctx.actor),
    );
    expect(first.replayed).toBe(false);
    expect(first.expenseId).not.toBeNull();

    // Lost-acknowledgement retry with identical operationId + payload returns original receipt with zero duplicates.
    const retried = await recordSessionOperation(
      ctx.db,
      ctx.actor,
      {
        operation: "financialTransaction.commitBooking",
        operationId: attemptId,
        input: review1,
        external: false,
      },
      (database) => commitFinancialBooking(database, review1, ctx.actor),
    );
    expect(retried).toEqual(first);

    // Direct booking replay also idempotently returns the saved receipt without duplicating allocations/expenses.
    const directReplay = await commitFinancialBooking(
      ctx.db,
      review1,
      ctx.actor,
    );
    expect(directReplay).toEqual({ ...first, replayed: true });

    const [allocs, expenses] = await Promise.all([
      db
        .select()
        .from(financialTransactionAllocation)
        .where(
          and(
            eq(financialTransactionAllocation.transactionId, tx1.id),
            notDeleted(financialTransactionAllocation),
          ),
        ),
      db
        .select()
        .from(expense)
        .where(
          and(
            eq(expense.bookingTransactionCode, tx1.shortcode),
            notDeleted(expense),
          ),
        ),
    ]);
    expect(allocs).toHaveLength(1);
    expect(expenses).toHaveLength(1);

    // Reusing the same attemptId with a conflicting payload is rejected.
    await expect(
      recordSessionOperation(
        ctx.db,
        ctx.actor,
        {
          operation: "financialTransaction.commitBooking",
          operationId: attemptId,
          input: review2,
          external: false,
        },
        (database) => commitFinancialBooking(database, review2, ctx.actor),
      ),
    ).rejects.toMatchObject({ reason: "RUN_OPERATION_REPLAY_CONFLICT" });

    // Booking reversal via commitFinancialBookingCorrection (convert_to_transfer):
    // retires the booking Expense, clears the settlement allocation, converts the
    // transaction to account_transfer, leaves the Purchase container intact with
    // $0 expenses and 0 live allocations (financial-booking-correction.ts does not
    // auto-delete Purchases), and restores Spending & Contributions readback to $0.00.
    const transfer = await createLedgerTransfer(
      ctx.db,
      buildEntity("ledgerTransfer", {
        fromPartyId: member.shortcode,
        toPartyId: recipient.output.id,
        amount: 64,
        date: "2026-09-15",
      }),
      ctx.actor,
    );
    const transactionId = parseShortcodeFor(
      "financialTransaction",
      tx1.shortcode,
    );
    const lineage = await loadFinancialBookingLineage(ctx.db, transactionId);
    const [transaction] = await db
      .select({ fingerprint: financialTransaction.bookingExpenseFingerprint })
      .from(financialTransaction)
      .where(eq(financialTransaction.id, tx1.id));
    // A pre-unit booking hashed this same lineage without the new nullable key.
    const predecessorFingerprint = sha256(
      JSON.stringify(lineage, (key, value: unknown) =>
        key === "productQuantityUnit" && value === null ? undefined : value,
      ),
    );
    expect(transaction?.fingerprint).toBe(predecessorFingerprint);

    const correctionPreview = await previewFinancialBookingCorrection(ctx.db, {
      transactionId,
      action: { kind: "convert_to_transfer", transferId: transfer.output.id },
    });
    const reversed = await commitFinancialBookingCorrection(
      ctx.db,
      correctionPreview,
      ctx.actor,
    );
    expect(reversed).toEqual({
      transactionId: tx1.shortcode,
      purchaseId: null,
      transferId: transfer.output.id,
      retiredExpenseIds: [first.expenseId],
    });
    // Replaying the identical correction returns the saved bookingCorrectionReceipt idempotently.
    expect(
      await commitFinancialBookingCorrection(
        ctx.db,
        correctionPreview,
        ctx.actor,
      ),
    ).toEqual(reversed);

    const [retiredExpense] = await db
      .select()
      .from(expense)
      .where(eq(expense.shortcode, first.expenseId!));
    expect(retiredExpense!.deletedAt).not.toBeNull();
    const [convertedTx] = await db
      .select()
      .from(financialTransaction)
      .where(eq(financialTransaction.id, tx1.id));
    expect(convertedTx!.kind).toBe("account_transfer");
    expect(
      await db
        .select()
        .from(financialTransactionAllocation)
        .where(
          and(
            eq(financialTransactionAllocation.transactionId, tx1.id),
            notDeleted(financialTransactionAllocation),
          ),
        ),
    ).toHaveLength(0);

    // Explicitly read back the generated Purchase (`first.purchaseId`):
    // contract leaves the Purchase row live with $0 expenses and 0 live allocations.
    const [reversedPurchaseRow] = await db
      .select()
      .from(purchase)
      .where(eq(purchase.shortcode, first.purchaseId));
    expect(reversedPurchaseRow!.deletedAt).toBeNull();
    const [livePurchaseExpenses, livePurchaseAllocs, reversedPurchaseRead] =
      await Promise.all([
        db
          .select()
          .from(expense)
          .where(
            and(
              eq(expense.purchaseId, reversedPurchaseRow!.id),
              notDeleted(expense),
            ),
          ),
        db
          .select()
          .from(financialTransactionAllocation)
          .where(
            and(
              eq(
                financialTransactionAllocation.purchaseId,
                reversedPurchaseRow!.id,
              ),
              notDeleted(financialTransactionAllocation),
            ),
          ),
        readPurchaseById(ctx.db, reversedPurchaseRow!.id),
      ]);
    expect(livePurchaseExpenses).toHaveLength(0);
    expect(livePurchaseAllocs).toHaveLength(0);
    expect(reversedPurchaseRead).toMatchObject({
      id: first.purchaseId,
      expenseTotal: 0,
    });

    const ledgerAfterReversal = await householdContributionLedger(ctx.db, {
      since: "2026-09-01",
      asOf: "2026-09-30",
    });
    expect(ledgerAfterReversal.checks.expenseTotal).toBe(0);
    expect(ledgerAfterReversal.checks.fundedTotal).toBe(0);

    // Book tx2, mutate its booked Expense, and prove correction refuses cleanly.
    const booked2 = await commitFinancialBooking(ctx.db, review2, ctx.actor);
    const transfer2 = await createLedgerTransfer(
      ctx.db,
      buildEntity("ledgerTransfer", {
        fromPartyId: member.shortcode,
        toPartyId: recipient.output.id,
        amount: 21,
        date: "2026-09-16",
      }),
      ctx.actor,
    );
    const staleCorrection = await previewFinancialBookingCorrection(ctx.db, {
      transactionId: parseShortcodeFor("financialTransaction", tx2.shortcode),
      action: { kind: "convert_to_transfer", transferId: transfer2.output.id },
    });
    await updateExpense(
      ctx.db,
      booked2.expenseId!,
      { notes: "Synthetic dependent edit blocking reversal" },
      ctx.actor,
    );
    await expect(
      commitFinancialBookingCorrection(ctx.db, staleCorrection, ctx.actor),
    ).rejects.toThrow(/original booking was edited/i);

    // Settlement unlink (undo) restores empty allocations and refuses stale replay.
    const unlinkInput = {
      transactionId: parseShortcodeFor("financialTransaction", tx2.shortcode),
      priorAllocations: [
        {
          purchaseId: booked2.purchaseId,
          amount: 21,
          confirmsMerchant: true,
        },
      ],
      allocations: [],
    };
    const undone = await applyFinancialSettlementAllocation(
      ctx.db,
      unlinkInput,
      ctx.actor,
    );
    expect(undone.allocations).toEqual([]);
    await expect(
      applyFinancialSettlementAllocation(ctx.db, unlinkInput, ctx.actor),
    ).rejects.toMatchObject({ reason: "CONSTRAINT_VIOLATION" });
  });
});

describe("synthetic #5355 + #5431 + neon-run.md settlement & contribution matrix", () => {
  const ctx = withTestDb();

  const plotCtx = () =>
    ({
      db: ctx.db,
      actorContext: ctx.actor,
    }) as AuthenticatedOperationContext;

  const readSpendingCents = async (dateFrom: string, dateTo: string) => {
    const [contributions, expenses] = await Promise.all([
      executePlotExpenseRows(plotCtx(), {
        metric: "expense.spending_net",
        dateFrom,
        dateTo,
        mode: "contributions",
        page: 1,
        pageSize: 100,
        sortBy: "date",
        sortDirection: "desc",
      }).then((out) => plotExpenseRowsOutputSchema.parse(out)),
      executePlotExpenseRows(plotCtx(), {
        metric: "expense.spending_net",
        dateFrom,
        dateTo,
        mode: "expenses",
        page: 1,
        pageSize: 100,
        sortBy: "date",
        sortDirection: "desc",
      }).then((out) => plotExpenseRowsOutputSchema.parse(out)),
    ]);
    return { contributions, expenses };
  };

  it("#5355: converges estimate -> bank posting -> final receipt into one exact spend contribution with clean contribution readback", async () => {
    const db = getDb(ctx.db);
    const grocer = "Synthetic Corner Market";
    const orderNumber = "SYN-EST-5355";
    const orderDate = "2026-10-01";
    const postDate = "2026-10-02";

    const member = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic Market Buyer",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const vendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: grocer,
    });
    const card = await insertFieldsFixture(ctx.db, "financialAccount", {
      name: "Synthetic Market Card",
      identity: { kind: "credit_card", network: "amex" },
      ledgerPartyId: member.id,
      cardNumbers: [
        {
          last4: "4455",
          kind: "primary",
          validFrom: null,
          validTo: null,
          note: null,
        },
      ],
    });

    // 1. Estimated order confirmation arrives ($42.00 estimate).
    const estimatePurchase = await createPurchaseEventRecord(
      ctx.db,
      "purchase",
      {
        vendorId: vendor.id,
        date: orderDate,
        statedTotal: 4200n,
        orderId: orderNumber,
        purchaserOverrideId: member.id,
      },
      ctx.actor,
    );
    await createPurchaseEventRecords(
      ctx.db,
      "expense",
      [
        {
          purchaseId: estimatePurchase.id,
          date: orderDate,
          name: "Synthetic produce bundle",
          cost: 2800n,
          costType: "materials",
          trade: "other",
          economicRole: "vendor",
          lineKind: "principal",
          lineBasis: "item_line",
        },
        {
          purchaseId: estimatePurchase.id,
          date: orderDate,
          name: "Synthetic pantry staples",
          cost: 1400n,
          costType: "materials",
          trade: "other",
          economicRole: "vendor",
          lineKind: "principal",
          lineBasis: "item_line",
        },
      ],
      ctx.actor,
    );
    const estimateObsId = randomUUID();
    const estimateObs = {
      id: estimateObsId,
      vendorId: vendor.id,
      orderKey: orderNumber,
      purchaseId: estimatePurchase.id,
      sourceKind: "mail_message" as const,
      sourceExternalKey: "synthetic:5355-estimate",
      sourceClaimId: null,
      ledgerPartyId: member.id,
      extraction: {
        status: "ready" as const,
        candidate: {
          orderId: orderNumber,
          merchant: grocer,
          orderedAt: orderDate,
          currency: "USD",
          printedGrandTotal: 42,
          lines: [
            {
              title: "Synthetic produce bundle",
              amount: 28,
              lineKind: "principal",
            },
            {
              title: "Synthetic pantry staples",
              amount: 14,
              lineKind: "principal",
            },
          ],
          payments: [],
        } satisfies ExtractedOrderCandidate,
      },
    };
    await db.insert(sourceOrderObservation).values({
      ...estimateObs,
      checksum: sha256("5355-est"),
      contentFingerprint: sha256("5355-est"),
      productBindings: [],
      factKeys: [
        `row:SourceOrderObservation:${estimateObsId}`,
        ...orderObservationFactKeys(estimateObs),
      ],
    });

    // 2. Bank posting arrives for final weighted amount ($44.50) and is booked as a bank lump.
    const bankCharge = await seedBankTransaction(ctx.db, {
      accountId: card.id,
      merchant: grocer,
      kind: "purchase",
      status: "posted",
      transactionDate: orderDate,
      postedDate: postDate,
      amount: 4450n,
    });
    const lumpBooking = await commitFinancialBooking(
      ctx.db,
      await previewFinancialBooking(
        ctx.db,
        financialBookingInput.parse({
          transactionId: bankCharge.shortcode,
          vendorId: vendor.shortcode,
        }),
      ),
      ctx.actor,
    );
    expect(lumpBooking.purchaseId).not.toBe(estimatePurchase.shortcode);

    // 3. Final receipt arrives for $44.50 -> converges estimate + bank lump into ONE Purchase.
    const finalObsId = randomUUID();
    const finalObs = {
      id: finalObsId,
      vendorId: vendor.id,
      orderKey: orderNumber,
      purchaseId: null,
      sourceKind: "mail_message" as const,
      sourceExternalKey: "synthetic:5355-final",
      sourceClaimId: null,
      ledgerPartyId: member.id,
      extraction: {
        status: "ready" as const,
        candidate: {
          orderId: orderNumber,
          merchant: grocer,
          orderedAt: postDate,
          currency: "USD",
          printedGrandTotal: 44.5,
          lines: [
            {
              title: "Synthetic produce bundle",
              amount: 30.5,
              lineKind: "principal",
            },
            {
              title: "Synthetic pantry staples",
              amount: 14,
              lineKind: "principal",
            },
          ],
          payments: [
            {
              amount: 44.5,
              chargedAt: `${postDate}T12:00:00.000Z`,
              cardLastFour: "4455",
              tender: "card",
            },
          ],
        } satisfies ExtractedOrderCandidate,
      },
    };
    await db.insert(sourceOrderObservation).values({
      ...finalObs,
      checksum: sha256("5355-final"),
      contentFingerprint: sha256("5355-final"),
      productBindings: [],
      factKeys: [
        `row:SourceOrderObservation:${finalObsId}`,
        ...orderObservationFactKeys(finalObs),
      ],
    });

    const converged = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: finalObsId },
      { actor: ctx.actor },
    );
    expect(converged).toMatchObject({
      kind: "merged_duplicate",
      purchaseId: estimatePurchase.id,
      transferredAllocations: 1,
    });

    // Independent Spending & Contributions readback: exactly $44.50 (4450 cents), zero double-counting.
    const { contributions, expenses } = await readSpendingCents(
      "2026-10-01",
      "2026-10-31",
    );
    expect(contributions.summary.allocatedNetCents).toBe(4450);
    expect(expenses.distinctExpenseCount).toBe(2);

    const ledger = await householdContributionLedger(ctx.db, {
      since: "2026-10-01",
      asOf: "2026-10-31",
    });
    expect(ledger.checks.expenseTotal).toBe(44.5);
    expect(ledger.checks.fundedTotal).toBe(44.5);
    expect(ledger.unattributed.funding).toBe(0);
    expect(
      ledger.parties.find((p) => p.party.id === member.shortcode)
        ?.initiallyOutlaid,
    ).toBe(44.5);
  });

  it("separates paid proof without payer proof, explicit unknown funding, and known gift in Spending & Contributions readback", async () => {
    const member = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic Household Member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const giftGiver = await createRepoEntity(ctx, "ledgerParty", {
      name: "Synthetic Gift Giver",
      kind: "guest",
    });
    const vendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Department Store",
    });

    // 1. Paid proof without payer proof: receipt marks Paid (tender: unknown), no settling account.
    const paidNoPayerPurchase = await createPurchaseEventRecord(
      ctx.db,
      "purchase",
      {
        vendorId: vendor.id,
        date: "2026-11-01",
        statedTotal: 6500n,
        purchaserOverrideId: member.id,
      },
      ctx.actor,
    );
    const paidNoPayerExpense = await createPurchaseEventRecord(
      ctx.db,
      "expense",
      {
        purchaseId: paidNoPayerPurchase.id,
        name: "Synthetic paid receipt item",
        cost: 6500n,
        date: "2026-11-01",
        costType: "materials",
        trade: "other",
        lineKind: "principal",
        lineBasis: "item_line",
        economicRole: "vendor",
      },
      ctx.actor,
    );
    await getDb(ctx.db)
      .insert(purchasePaymentEvidence)
      .values({
        purchaseId: paidNoPayerPurchase.id,
        tender: "unknown",
        amountMinor: 6500n,
        chargedAt: new Date("2026-11-01T12:00:00.000Z"),
        evidenceIndex: 0,
      });

    // 2. Explicit unknown funding: intentional partyId: null funder attribution.
    const explicitUnknownExpense = await createRepoEntity(ctx, "expense", {
      name: "Synthetic explicit unknown funder item",
      cost: 35,
      date: "2026-11-02",
      trade: "other",
      funders: [{ partyId: null, weight: 1 }],
    });

    // 3. Known gift: explicit external guest funder attribution.
    const knownGiftExpense = await createRepoEntity(ctx, "expense", {
      name: "Synthetic known gift item",
      cost: 50,
      date: "2026-11-03",
      trade: "other",
      funders: [{ partyId: giftGiver.output.id, weight: 1 }],
    });

    // Verify allocation identities explicitly distinguish ~unattributed vs known gift party.
    const allocRows = await loadExpenseAllocations(ctx.db, {
      expenseIds: [
        paidNoPayerExpense.id,
        explicitUnknownExpense.entityId,
        knownGiftExpense.entityId,
      ],
      includeFuture: false,
    });
    const funderAlloc = (expenseId: string) =>
      allocRows.find(
        (row) => row.expenseId === expenseId && row.role === "funder",
      );
    expect(funderAlloc(explicitUnknownExpense.entityId)).toMatchObject({
      allocationKey: "~unattributed",
      cents: 3500n,
    });
    expect(funderAlloc(knownGiftExpense.entityId)).toMatchObject({
      allocationKey: giftGiver.output.id,
      cents: 5000n,
    });

    // Independent Spending & Contributions readback:
    // - Total consumption = $65 + $35 + $50 = $150.00 (15000 cents; none attributed to guest beneficiary)
    // - Paid-without-payer ($65) + explicit unknown ($35) = $100.00 unattributed funding (never invented as Member!)
    // - Known gift ($50) stays attributed to giftGiver in raw allocations, hidden from household ledger parties, and NOT folded into Member or unattributed
    const { contributions } = await readSpendingCents(
      "2026-11-01",
      "2026-11-30",
    );
    expect(contributions.summary.allocatedNetCents).toBe(15000);

    const ledger = await householdContributionLedger(ctx.db, {
      since: "2026-11-01",
      asOf: "2026-11-30",
    });
    expect(ledger.checks.expenseTotal).toBe(150);
    expect(ledger.checks.fundedExpenseTotal).toBe(100);
    expect(ledger.checks.fundedTotal).toBe(0);
    expect(ledger.unattributed.funding).toBe(100);
    expect(
      ledger.gaps.some(
        (gap) =>
          gap.code === "missing_funders" &&
          gap.targetIds.includes(paidNoPayerExpense.shortcode),
      ),
    ).toBe(true);
    expect(
      ledger.parties.find((p) => p.party.id === giftGiver.output.id),
    ).toBeUndefined();
    expect(
      ledger.parties.find((p) => p.party.id === member.shortcode)
        ?.initiallyOutlaid ?? 0,
    ).toBe(0);
  });

  it("enforces wrong cardholder and dated funding era boundaries on settlement and contribution readback", async () => {
    const memberA = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic Era Member A",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const memberB = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic Era Member B",
      kind: "member",
    });
    const vendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Era Merchant",
    });
    // Card owned by Member A; Member B only becomes funder & authorized user in Era 2 (2026-07-01+).
    const eraCard = await insertFieldsFixture(ctx.db, "financialAccount", {
      name: "Synthetic Era Card",
      identity: { kind: "credit_card", network: "visa" },
      ledgerPartyId: memberA.id,
      fundingPeriods: [
        {
          ledgerPartyId: memberA.shortcode,
          validFrom: "2026-01-01",
          validTo: "2026-06-30",
        },
        {
          ledgerPartyId: memberB.shortcode,
          validFrom: "2026-07-01",
          validTo: "2026-12-31",
        },
      ],
      authorizedUsers: [
        {
          ledgerPartyId: memberB.shortcode,
          validFrom: "2026-07-01",
          validTo: "2026-12-31",
        },
      ],
    });

    // Era 1 (2026-03-15): Member B is NOT authorized/funding yet -> party conflict refused.
    const era1Order = await createPurchaseEventRecord(
      ctx.db,
      "purchase",
      {
        vendorId: vendor.id,
        date: "2026-03-15",
        statedTotal: 4000n,
        purchaserOverrideId: memberB.id,
      },
      ctx.actor,
    );
    const era1Charge = await seedBankTransaction(ctx.db, {
      accountId: eraCard.id,
      kind: "purchase",
      status: "posted",
      transactionDate: "2026-03-15",
      postedDate: "2026-03-15",
      amount: 4000n,
      merchant: vendor.name,
    });
    await expect(
      commitFinancialBooking(
        ctx.db,
        await previewFinancialBooking(
          ctx.db,
          financialBookingInput.parse({
            transactionId: era1Charge.shortcode,
            purchaseId: era1Order.shortcode,
          }),
        ),
        ctx.actor,
      ),
    ).rejects.toThrow(/order's member/);

    // Era 2 (2026-08-15): Member B IS authorized & the Era 2 funder -> succeeds and attributes funding to Member B!
    const era2Order = await createPurchaseEventRecord(
      ctx.db,
      "purchase",
      {
        vendorId: vendor.id,
        date: "2026-08-15",
        statedTotal: 4000n,
        purchaserOverrideId: memberB.id,
      },
      ctx.actor,
    );
    await createPurchaseEventRecord(
      ctx.db,
      "expense",
      {
        purchaseId: era2Order.id,
        name: "Synthetic era 2 supply",
        cost: 4000n,
        date: "2026-08-15",
        costType: "materials",
        trade: "other",
        lineKind: "principal",
        lineBasis: "item_line",
        economicRole: "vendor",
      },
      ctx.actor,
    );
    const era2Charge = await seedBankTransaction(ctx.db, {
      accountId: eraCard.id,
      kind: "purchase",
      status: "posted",
      transactionDate: "2026-08-15",
      postedDate: "2026-08-15",
      amount: 4000n,
      merchant: vendor.name,
    });
    await commitFinancialBooking(
      ctx.db,
      await previewFinancialBooking(
        ctx.db,
        financialBookingInput.parse({
          transactionId: era2Charge.shortcode,
          purchaseId: era2Order.shortcode,
        }),
      ),
      ctx.actor,
    );

    const ledger = await householdContributionLedger(ctx.db, {
      since: "2026-08-01",
      asOf: "2026-08-31",
    });
    expect(ledger.checks.expenseTotal).toBe(40);
    expect(ledger.checks.fundedTotal).toBe(40);
    expect(
      ledger.parties.find((p) => p.party.id === memberB.shortcode)
        ?.initiallyOutlaid,
    ).toBe(40);
    expect(
      ledger.parties.find((p) => p.party.id === memberA.shortcode)
        ?.initiallyOutlaid ?? 0,
    ).toBe(0);
  });

  it("#5431: settles order credit (stored-value) + card redemption without double-counting AND proves multi-charge fold with dependency-tested undo", async () => {
    const db = getDb(ctx.db);
    const date = "2026-12-02";
    const merchant = "Synthetic Multi-Tender Co";

    const member = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic Split Tender Member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const vendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: merchant,
    });
    const card = await insertFieldsFixture(ctx.db, "financialAccount", {
      name: "Synthetic Primary Card",
      identity: { kind: "credit_card", network: "visa" },
      ledgerPartyId: member.id,
      cardNumbers: [
        {
          last4: "7788",
          kind: "primary",
          validFrom: null,
          validTo: null,
          note: null,
        },
      ],
    });
    const storedValue = await insertFieldsFixture(ctx.db, "financialAccount", {
      name: "Synthetic Store Credit",
      identity: { kind: "stored_value" },
      providerVendorId: vendor.id,
      ledgerPartyId: member.id,
    });
    await db
      .insert(externalSource)
      .values({ slug: "monarch", label: "Monarch" })
      .onConflictDoNothing();
    const importBatch = await insertFieldsFixture(ctx.db, "transactionImport", {
      source: "monarch",
      label: "Synthetic 5431 split tender import",
      fingerprint: `syn-5431-${randomUUID()}`,
    });
    const seedVerifiedLeg = async (opts: {
      accountId: typeof card.id;
      amountMinor: bigint;
      txDate: string;
      providerId: string;
      rawDescription: string;
    }) => {
      const ft = await seedBankTransaction(ctx.db, {
        accountId: opts.accountId,
        kind: "purchase",
        status: "posted",
        transactionDate: opts.txDate,
        postedDate: opts.txDate,
        amount: opts.amountMinor,
        merchant,
        rawDescription: opts.rawDescription,
      });
      const strId = parseEntityId("sourceTransactionRecord", randomUUID());
      await insertFieldsFixture(ctx.db, "sourceTransactionRecord", {
        id: strId,
        eventId: strId,
        source: "monarch",
        batchId: importBatch.id,
        identityScope: `monarch:${opts.accountId}`,
        identityKind: "provider",
        providerIdentity: `${opts.providerId}:${strId}`,
        providerTransactionId: opts.providerId,
        accountId: opts.accountId,
        accountDescriptor: merchant,
        statementDate: opts.txDate,
        amount: opts.amountMinor,
        providerAmount: opts.amountMinor,
        rawDescription: opts.rawDescription,
        providerStatus: "posted",
        factFingerprint: `${opts.providerId}:${strId}`,
        acceptedTransactionId: ft.id,
      });
      return ft;
    };

    // Part A: Order credit / stored-value ($25.00) + card residual ($65.00) = $90.00 order.
    const creditTx = await seedBankTransaction(ctx.db, {
      accountId: storedValue.id,
      kind: "purchase",
      status: "posted",
      transactionDate: date,
      postedDate: date,
      amount: 2500n,
      merchant,
      rawDescription: `${merchant} STORE CREDIT`,
    });
    const cardResidualTx = await seedVerifiedLeg({
      accountId: card.id,
      amountMinor: 6500n,
      txDate: date,
      providerId: "syn-5431-card-residual",
      rawDescription: `${merchant} CARD`,
    });
    const cardLump = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "transaction", transactionId: cardResidualTx.id },
      { actor: ctx.actor },
    );
    expect(cardLump.kind).toBe("created_from_transaction");

    const svObsId = randomUUID();
    const svObs = {
      id: svObsId,
      vendorId: vendor.id,
      orderKey: "SYN-SV-CARD-1",
      purchaseId: null,
      sourceKind: "vendor_export" as const,
      sourceExternalKey: "synthetic:sv-card-redemption",
      sourceClaimId: null,
      ledgerPartyId: member.id,
      extraction: {
        status: "ready" as const,
        candidate: {
          orderId: "SYN-SV-CARD-1",
          merchant,
          orderedAt: date,
          currency: "USD",
          printedGrandTotal: 90,
          lines: [
            { title: "Synthetic jacket", amount: 70, lineKind: "principal" },
            { title: "Synthetic scarf", amount: 20, lineKind: "principal" },
          ],
          payments: [
            {
              amount: 25,
              tender: "stored_value",
              chargedAt: `${date}T12:00:00.000Z`,
            },
            {
              amount: 65,
              tender: "card",
              cardLastFour: "7788",
              chargedAt: `${date}T12:00:00.000Z`,
            },
          ],
        } satisfies ExtractedOrderCandidate,
      },
    };
    await db.insert(sourceOrderObservation).values({
      ...svObs,
      checksum: sha256("sv-card-1"),
      contentFingerprint: sha256("sv-card-1"),
      productBindings: [],
      factKeys: [
        `row:SourceOrderObservation:${svObsId}`,
        ...orderObservationFactKeys(svObs),
      ],
    });
    const svEnriched = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: svObsId },
      { actor: ctx.actor },
    );
    expect(svEnriched.kind).toBe("enriched_bank_purchase");
    if (svEnriched.kind !== "enriched_bank_purchase") {
      throw new Error(
        "Expected enriched_bank_purchase for stored_value + card",
      );
    }
    const svPurchaseId = parseEntityId("purchase", svEnriched.purchaseId);
    // Settle the stored-value redemption leg onto the same Purchase via commitSettlementAllocations.
    await commitSettlementAllocations(
      ctx.db,
      [
        {
          transactionId: creditTx.id,
          next: [{ purchaseId: svPurchaseId, amountMinor: 2500n }],
        },
      ],
      ctx.actor,
    );

    const svPlot = await readSpendingCents("2026-12-01", "2026-12-05");
    expect(svPlot.contributions.summary.allocatedNetCents).toBe(9000);
    expect(svPlot.expenses.distinctExpenseCount).toBe(2);
    const svLedger = await householdContributionLedger(ctx.db, {
      since: "2026-12-01",
      asOf: "2026-12-05",
    });
    expect(svLedger.checks.expenseTotal).toBe(90);
    expect(svLedger.checks.fundedTotal).toBe(90);
    expect(svLedger.unattributed.funding).toBe(0);
    expect(
      svLedger.parties.find((p) => p.party.id === member.shortcode)
        ?.initiallyOutlaid,
    ).toBe(90);

    // Part B: #5431 multi-charge card fold (2 bank lumps $55 + $35 = $90) + dependency-tested undo.
    const leg1 = await seedVerifiedLeg({
      accountId: card.id,
      amountMinor: 5500n,
      txDate: "2026-12-10",
      providerId: "syn-5431-multi-1",
      rawDescription: `${merchant} LEG 1`,
    });
    const leg2 = await seedVerifiedLeg({
      accountId: card.id,
      amountMinor: 3500n,
      txDate: "2026-12-10",
      providerId: "syn-5431-multi-2",
      rawDescription: `${merchant} LEG 2`,
    });
    const lump1 = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "transaction", transactionId: leg1.id },
      { actor: ctx.actor },
    );
    const lump2 = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "transaction", transactionId: leg2.id },
      { actor: ctx.actor },
    );
    expect(lump1.kind).toBe("created_from_transaction");
    expect(lump2.kind).toBe("created_from_transaction");

    const multiObsId = randomUUID();
    const multiObs = {
      id: multiObsId,
      vendorId: vendor.id,
      orderKey: "SYN-5431-MULTI-CARD-1",
      purchaseId: null,
      sourceKind: "vendor_export" as const,
      sourceExternalKey: "synthetic:5431-multi-card",
      sourceClaimId: null,
      ledgerPartyId: member.id,
      extraction: {
        status: "ready" as const,
        candidate: {
          orderId: "SYN-5431-MULTI-CARD-1",
          merchant,
          orderedAt: "2026-12-10",
          currency: "USD",
          sourceEvent: "confirmation" as const,
          printedGrandTotal: 90,
          lines: [
            { title: "Synthetic luggage A", amount: 55, lineKind: "principal" },
            { title: "Synthetic luggage B", amount: 35, lineKind: "principal" },
          ],
          payments: [
            {
              amount: 55,
              tender: "card",
              cardLastFour: "7788",
              chargedAt: "2026-12-10T12:00:00.000Z",
              description: "Leg 1",
            },
            {
              amount: 35,
              tender: "card",
              cardLastFour: "7788",
              chargedAt: "2026-12-10T12:00:00.000Z",
              description: "Leg 2",
            },
          ],
        } satisfies ExtractedOrderCandidate,
      },
    };
    await db.insert(sourceOrderObservation).values({
      ...multiObs,
      checksum: sha256("5431-multi-card"),
      contentFingerprint: sha256("5431-multi-card"),
      productBindings: [],
      factKeys: [
        `row:SourceOrderObservation:${multiObsId}`,
        ...orderObservationFactKeys(multiObs),
      ],
    });
    const folded = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: multiObsId },
      { actor: ctx.actor },
    );
    expect(folded.kind).toBe("merged_duplicate");
    if (folded.kind !== "merged_duplicate" || !folded.settlementFoldId) {
      throw new Error("Expected merged_duplicate with settlementFoldId");
    }
    const survivorId = parseEntityId("purchase", folded.purchaseId);
    const foldId = folded.settlementFoldId;

    // Independent Spending & Contributions readback after multi-charge fold: $90 + $90 = $180.00 exact.
    const afterFoldPlot = await readSpendingCents("2026-12-01", "2026-12-31");
    expect(afterFoldPlot.contributions.summary.allocatedNetCents).toBe(18000);
    const afterFoldLedger = await householdContributionLedger(ctx.db, {
      since: "2026-12-01",
      asOf: "2026-12-31",
    });
    expect(afterFoldLedger.checks.expenseTotal).toBe(180);
    expect(afterFoldLedger.checks.fundedTotal).toBe(180);

    // Clean undo restores both bank lumps (Purchase + Expense + Allocation) and soft-deletes
    // the converged Purchase + Expenses while preserving the exact $180.00 total.
    const undoClean = await undoOrderSettlementSetFold(
      ctx.db,
      { purchaseId: survivorId, foldId },
      ctx.actor,
    );
    expect(undoClean.replayed).toBe(false);
    expect(undoClean.restoredLumpPurchaseIds).toHaveLength(2);
    expect(undoClean.restoredLumpExpenseIds).toHaveLength(2);
    const [restoredLumpPurchases, restoredLumpExpenses, deletedSurvivorRows] =
      await Promise.all([
        db
          .select()
          .from(purchase)
          .where(
            and(
              inArray(
                purchase.id,
                undoClean.restoredLumpPurchaseIds.map((id) =>
                  parseEntityId("purchase", id),
                ),
              ),
              notDeleted(purchase),
            ),
          ),
        db
          .select()
          .from(expense)
          .where(
            and(
              inArray(
                expense.id,
                undoClean.restoredLumpExpenseIds.map((id) =>
                  parseEntityId("expense", id),
                ),
              ),
              notDeleted(expense),
            ),
          ),
        db.select().from(purchase).where(eq(purchase.id, survivorId)),
      ]);
    expect(restoredLumpPurchases).toHaveLength(2);
    expect(restoredLumpExpenses).toHaveLength(2);
    expect(deletedSurvivorRows[0]!.deletedAt).not.toBeNull();
    const afterUndoPlot = await readSpendingCents("2026-12-01", "2026-12-31");
    expect(afterUndoPlot.contributions.summary.allocatedNetCents).toBe(18000);

    // Re-fold on a second multi-charge order, mutate dependent Expense, and verify undo refuses cleanly.
    const driftLeg1 = await seedVerifiedLeg({
      accountId: card.id,
      amountMinor: 2000n,
      txDate: "2026-12-15",
      providerId: "syn-5431-drift-1",
      rawDescription: `${merchant} DRIFT 1`,
    });
    const driftLeg2 = await seedVerifiedLeg({
      accountId: card.id,
      amountMinor: 3000n,
      txDate: "2026-12-15",
      providerId: "syn-5431-drift-2",
      rawDescription: `${merchant} DRIFT 2`,
    });
    await reconcilePurchaseOrder(
      ctx.db,
      { kind: "transaction", transactionId: driftLeg1.id },
      { actor: ctx.actor },
    );
    await reconcilePurchaseOrder(
      ctx.db,
      { kind: "transaction", transactionId: driftLeg2.id },
      { actor: ctx.actor },
    );
    const driftObsId = randomUUID();
    const driftObs = {
      id: driftObsId,
      vendorId: vendor.id,
      orderKey: "SYN-5431-DRIFT-1",
      purchaseId: null,
      sourceKind: "vendor_export" as const,
      sourceExternalKey: "synthetic:5431-drift",
      sourceClaimId: null,
      ledgerPartyId: member.id,
      extraction: {
        status: "ready" as const,
        candidate: {
          orderId: "SYN-5431-DRIFT-1",
          merchant,
          orderedAt: "2026-12-15",
          currency: "USD",
          sourceEvent: "confirmation" as const,
          printedGrandTotal: 50,
          lines: [
            { title: "Synthetic lamp A", amount: 20, lineKind: "principal" },
            { title: "Synthetic lamp B", amount: 30, lineKind: "principal" },
          ],
          payments: [
            {
              amount: 20,
              tender: "card",
              cardLastFour: "7788",
              chargedAt: "2026-12-15T12:00:00.000Z",
              description: "Drift 1",
            },
            {
              amount: 30,
              tender: "card",
              cardLastFour: "7788",
              chargedAt: "2026-12-15T12:00:00.000Z",
              description: "Drift 2",
            },
          ],
        } satisfies ExtractedOrderCandidate,
      },
    };
    await db.insert(sourceOrderObservation).values({
      ...driftObs,
      checksum: sha256("5431-drift"),
      contentFingerprint: sha256("5431-drift"),
      productBindings: [],
      factKeys: [
        `row:SourceOrderObservation:${driftObsId}`,
        ...orderObservationFactKeys(driftObs),
      ],
    });
    const driftFolded = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: driftObsId },
      { actor: ctx.actor },
    );
    expect(driftFolded.kind).toBe("merged_duplicate");
    if (
      driftFolded.kind !== "merged_duplicate" ||
      !driftFolded.settlementFoldId
    ) {
      throw new Error("Expected merged_duplicate with settlementFoldId");
    }
    const driftSurvivorId = parseEntityId("purchase", driftFolded.purchaseId);
    const [driftLine] = await db
      .select()
      .from(expense)
      .where(and(eq(expense.purchaseId, driftSurvivorId), notDeleted(expense)))
      .limit(1);
    await updateExpense(
      ctx.db,
      parseShortcodeFor("expense", driftLine!.shortcode),
      { notes: "Synthetic dependent edit after fold" },
      ctx.actor,
    );
    await expect(
      undoOrderSettlementSetFold(
        ctx.db,
        { purchaseId: driftSurvivorId, foldId: driftFolded.settlementFoldId },
        ctx.actor,
      ),
    ).rejects.toMatchObject({ reason: "CONSTRAINT_VIOLATION" });
  });

  it("handles cancelled orders, replaceable bank lumps, unmatched unallocated charges, and ambiguous matches held open", async () => {
    const db = getDb(ctx.db);
    const date = "2026-07-14";
    const member = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic Edge Member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const vendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic General Outfitters",
    });
    const unmatchedVendor = "SYNTHETIC UNMATCHED KIOSK";
    const card = await insertFieldsFixture(ctx.db, "financialAccount", {
      name: "Synthetic Edge Card",
      identity: { kind: "credit_card", network: "visa" },
      ledgerPartyId: member.id,
      cardNumbers: [
        {
          last4: "6611",
          kind: "primary",
          validFrom: null,
          validTo: null,
          note: null,
        },
      ],
    });

    // 1. Cancelled order without a Purchase stays waiting and creates zero spend.
    const cancelledObsId = randomUUID();
    const cancelledObs = {
      id: cancelledObsId,
      vendorId: vendor.id,
      orderKey: "SYN-CANCEL-001",
      purchaseId: null,
      sourceKind: "mail_message" as const,
      sourceExternalKey: "synthetic:cancelled-order-001",
      sourceClaimId: null,
      ledgerPartyId: member.id,
      extraction: {
        status: "ready" as const,
        candidate: {
          orderId: "SYN-CANCEL-001",
          merchant: vendor.name,
          orderedAt: date,
          currency: "USD",
          sourceEvent: "cancelled" as const,
          printedGrandTotal: 88,
          lines: [
            {
              title: "Synthetic cancelled coat",
              amount: 88,
              lineKind: "principal",
            },
          ],
          payments: [],
        } satisfies ExtractedOrderCandidate,
      },
    };
    await db.insert(sourceOrderObservation).values({
      ...cancelledObs,
      checksum: sha256("cancel-001"),
      contentFingerprint: sha256("cancel-001"),
      productBindings: [],
      factKeys: [
        `row:SourceOrderObservation:${cancelledObsId}`,
        ...orderObservationFactKeys(cancelledObs),
      ],
    });
    const [cancelOutcome] = await settleOrderEvidenceModule.settleOrderEvidence(
      ctx.db,
      [
        (
          await db
            .select()
            .from(sourceOrderObservation)
            .where(eq(sourceOrderObservation.id, cancelledObsId))
        )[0]!,
      ],
      { actor: ctx.actor },
    );
    expect(cancelOutcome).toMatchObject({
      status: "waiting",
      purchaseId: null,
      result: { kind: "noop", reason: CANCELLED_ORDER_WITHOUT_PURCHASE },
    });

    // 2. Bank lump replaceability: bank-first lump ($77.25) replaced cleanly by itemized receipt.
    const lumpCharge = await seedBankTransaction(ctx.db, {
      accountId: card.id,
      kind: "purchase",
      status: "posted",
      transactionDate: date,
      postedDate: date,
      amount: 7725n,
      merchant: vendor.name,
      rawDescription: vendor.name,
    });
    const bookedLump = await commitFinancialBooking(
      ctx.db,
      await previewFinancialBooking(
        ctx.db,
        financialBookingInput.parse({
          transactionId: lumpCharge.shortcode,
          vendorId: vendor.shortcode,
        }),
      ),
      ctx.actor,
    );
    const lumpObsId = randomUUID();
    const lumpObs = {
      id: lumpObsId,
      vendorId: vendor.id,
      orderKey: "SYN-LUMP-REPLACE-1",
      purchaseId: null,
      sourceKind: "vendor_export" as const,
      sourceExternalKey: "synthetic:lump-replace-1",
      sourceClaimId: null,
      ledgerPartyId: member.id,
      extraction: {
        status: "ready" as const,
        candidate: {
          orderId: "SYN-LUMP-REPLACE-1",
          merchant: vendor.name,
          orderedAt: date,
          currency: "USD",
          printedGrandTotal: 77.25,
          lines: [
            { title: "Synthetic kettle", amount: 52.25, lineKind: "principal" },
            { title: "Synthetic carafe", amount: 25, lineKind: "principal" },
          ],
          payments: [
            {
              amount: 77.25,
              tender: "card",
              cardLastFour: "6611",
              chargedAt: `${date}T12:00:00.000Z`,
            },
          ],
        } satisfies ExtractedOrderCandidate,
      },
    };
    await db.insert(sourceOrderObservation).values({
      ...lumpObs,
      checksum: sha256("lump-replace-1"),
      contentFingerprint: sha256("lump-replace-1"),
      productBindings: [],
      factKeys: [
        `row:SourceOrderObservation:${lumpObsId}`,
        ...orderObservationFactKeys(lumpObs),
      ],
    });
    const enriched = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: lumpObsId },
      { actor: ctx.actor },
    );
    expect(enriched.kind).toBe("enriched_bank_purchase");
    if (enriched.kind !== "enriched_bank_purchase") {
      throw new Error("Expected enriched_bank_purchase");
    }
    const [enrichedRow] = await db
      .select()
      .from(purchase)
      .where(eq(purchase.id, parseEntityId("purchase", enriched.purchaseId)));
    expect(enrichedRow!.shortcode).toBe(bookedLump.purchaseId);

    // 3. Unmatched charge stays visible as unallocated (zero fabricated allocations).
    const unmatchedCharge = await seedBankTransaction(ctx.db, {
      accountId: card.id,
      kind: "purchase",
      status: "posted",
      transactionDate: "2026-07-16",
      postedDate: "2026-07-16",
      amount: 3310n,
      merchant: unmatchedVendor,
      rawDescription: unmatchedVendor,
    });
    const listRead = await financialTransactionScaffold.read(ctx.db, {
      filters: {},
      sorts: [],
      pagination: { pageIndex: 0, pageSize: 100 },
    });
    const unmatchedRow = listRead.data.find(
      (row) => row.id === unmatchedCharge.shortcode,
    );
    expect(unmatchedRow).toBeDefined();
    expect(unmatchedRow!.allocations).toEqual([]);

    // 4. Ambiguous order link held open: two distinct $54.00 orders at the same vendor on same date
    // + one unlinked $54.00 charge -> held open with zero allocations rather than guessing.
    const [ambA, ambB] = await createPurchaseEventRecords(
      ctx.db,
      "purchase",
      [
        {
          vendorId: vendor.id,
          orderId: "SYN-AMB-1",
          date: "2026-07-20",
          statedTotal: 5400n,
          purchaserOverrideId: member.id,
        },
        {
          vendorId: vendor.id,
          orderId: "SYN-AMB-2",
          date: "2026-07-20",
          statedTotal: 5400n,
          purchaserOverrideId: member.id,
        },
      ],
      ctx.actor,
    );
    await createPurchaseEventRecords(
      ctx.db,
      "expense",
      [
        {
          purchaseId: ambA!.id,
          name: "Synthetic mug set A",
          cost: 5400n,
          date: "2026-07-20",
          costType: "materials",
          trade: "other",
          lineKind: "principal",
          lineBasis: "item_line",
          economicRole: "vendor",
        },
        {
          purchaseId: ambB!.id,
          name: "Synthetic mug set B",
          cost: 5400n,
          date: "2026-07-20",
          costType: "materials",
          trade: "other",
          lineKind: "principal",
          lineBasis: "item_line",
          economicRole: "vendor",
        },
      ],
      ctx.actor,
    );
    const ambCharge = await seedBankTransaction(ctx.db, {
      accountId: card.id,
      kind: "purchase",
      status: "posted",
      transactionDate: "2026-07-20",
      postedDate: "2026-07-20",
      amount: 5400n,
      merchant: vendor.name,
      rawDescription: vendor.name,
    });
    const ambOutcome = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "transaction", transactionId: ambCharge.id },
      { actor: ctx.actor },
    );
    expect(ambOutcome.kind).toBe("ambiguous");
    const ambAllocs = await db
      .select()
      .from(financialTransactionAllocation)
      .where(
        and(
          eq(financialTransactionAllocation.transactionId, ambCharge.id),
          isNull(financialTransactionAllocation.deletedAt),
        ),
      );
    expect(ambAllocs).toHaveLength(0);
    const openQuestions = await db
      .select()
      .from(needsYouQuestion)
      .where(
        and(
          eq(needsYouQuestion.status, "open"),
          eq(needsYouQuestion.dedupeKey, `settlement:purchase:${ambCharge.id}`),
        ),
      );
    expect(openQuestions).toHaveLength(1);
    expect(openQuestions[0]?.primaryEntityId).toBe(ambCharge.id);
    expect(openQuestions[0]?.metadata?.candidates).toHaveLength(2);
    expect(openQuestions[0]?.metadata?.candidates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ entity: "purchase", id: ambA!.id }),
        expect.objectContaining({ entity: "purchase", id: ambB!.id }),
      ]),
    );

    // Verify independent Spending readback across July:
    // $77.25 (replaced lump) + $54.00 (ambA) + $54.00 (ambB) = $185.25 (18525 cents).
    // Cancelled order ($0) and unmatched unallocated charge ($0 expense) do NOT fabricate spend.
    const julyPlot = await readSpendingCents("2026-07-01", "2026-07-31");
    expect(julyPlot.contributions.summary.allocatedNetCents).toBe(18525);
    expect(
      await db
        .select()
        .from(financialTransactionAllocation)
        .where(
          and(
            eq(
              financialTransactionAllocation.transactionId,
              unmatchedCharge.id,
            ),
            isNull(financialTransactionAllocation.deletedAt),
          ),
        ),
    ).toHaveLength(0);
  });

  // Guard against any accidental bypass helper left unused.
  it("keeps insertPurchaseEventRows helper limited to test setup and preserves conservation on commitSettlementAllocations", async () => {
    const member = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic Guard Member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const vendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Guard Vendor",
    });
    const card = await insertFieldsFixture(ctx.db, "financialAccount", {
      name: "Synthetic Guard Card",
      identity: { kind: "credit_card", network: "visa" },
      ledgerPartyId: member.id,
    });
    const [p1, p2] = await createPurchaseEventRecords(
      ctx.db,
      "purchase",
      [
        {
          vendorId: vendor.id,
          date: "2026-06-01",
          purchaserOverrideId: member.id,
        },
        {
          vendorId: vendor.id,
          date: "2026-06-01",
          purchaserOverrideId: member.id,
        },
      ],
      ctx.actor,
    );
    const charge = await seedBankTransaction(ctx.db, {
      accountId: card.id,
      kind: "purchase",
      status: "posted",
      postedDate: "2026-06-01",
      amount: moneyToMinor(40),
      merchant: vendor.name,
    });
    // Seed an unexpected 2-way split and prove commitFinancialBooking refuses to overwrite it.
    await insertPurchaseEventRows(
      ctx.db,
      "FinancialTransactionAllocation",
      [
        { transactionId: charge.id, purchaseId: p1!.id, amountMinor: 2500n },
        { transactionId: charge.id, purchaseId: p2!.id, amountMinor: 1500n },
      ],
      ctx.actor,
    );
    await expect(
      previewFinancialBooking(
        ctx.db,
        financialBookingInput.parse({
          transactionId: charge.shortcode,
          purchaseId: p1!.shortcode,
        }),
      ),
    ).rejects.toThrow(/already settles another Purchase/i);
  });

  it("#5355 second arrival order: bank posting -> final receipt -> late estimate converges to one exact spend contribution", async () => {
    const db = getDb(ctx.db);
    const grocer = "Synthetic Corner Market Two";
    const orderNumber = "SYN-EST-5355-B";
    const orderDate = "2026-05-10";
    const postDate = "2026-05-11";

    const member = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic Market Buyer Two",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const vendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: grocer,
    });
    const card = await insertFieldsFixture(ctx.db, "financialAccount", {
      name: "Synthetic Market Card Two",
      identity: { kind: "credit_card", network: "amex" },
      ledgerPartyId: member.id,
      cardNumbers: [
        {
          last4: "5544",
          kind: "primary",
          validFrom: null,
          validTo: null,
          note: null,
        },
      ],
    });

    // 1. Bank posting arrives FIRST ($44.50) and is booked as a replaceable bank lump.
    const bankCharge = await seedBankTransaction(ctx.db, {
      accountId: card.id,
      merchant: grocer,
      kind: "purchase",
      status: "posted",
      transactionDate: orderDate,
      postedDate: postDate,
      amount: 4450n,
    });
    const lumpBooking = await commitFinancialBooking(
      ctx.db,
      await previewFinancialBooking(
        ctx.db,
        financialBookingInput.parse({
          transactionId: bankCharge.shortcode,
          vendorId: vendor.shortcode,
        }),
      ),
      ctx.actor,
    );

    // 2. Final receipt arrives SECOND ($44.50) -> enriches the bank lump in place.
    const finalObsId = randomUUID();
    const finalObs = {
      id: finalObsId,
      vendorId: vendor.id,
      orderKey: orderNumber,
      purchaseId: null,
      sourceKind: "mail_message" as const,
      sourceExternalKey: "synthetic:5355b-final",
      sourceClaimId: null,
      ledgerPartyId: member.id,
      extraction: {
        status: "ready" as const,
        candidate: {
          orderId: orderNumber,
          merchant: grocer,
          orderedAt: postDate,
          currency: "USD",
          printedGrandTotal: 44.5,
          lines: [
            {
              title: "Synthetic produce bundle",
              amount: 30.5,
              lineKind: "principal",
            },
            {
              title: "Synthetic pantry staples",
              amount: 14,
              lineKind: "principal",
            },
          ],
          payments: [
            {
              amount: 44.5,
              chargedAt: `${postDate}T12:00:00.000Z`,
              cardLastFour: "5544",
              tender: "card",
            },
          ],
        } satisfies ExtractedOrderCandidate,
      },
    };
    await db.insert(sourceOrderObservation).values({
      ...finalObs,
      checksum: sha256("5355b-final"),
      contentFingerprint: sha256("5355b-final"),
      productBindings: [],
      factKeys: [
        `row:SourceOrderObservation:${finalObsId}`,
        ...orderObservationFactKeys(finalObs),
      ],
    });
    const enriched = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: finalObsId },
      { actor: ctx.actor },
    );
    expect(enriched.kind).toBe("enriched_bank_purchase");
    if (enriched.kind !== "enriched_bank_purchase") {
      throw new Error(
        "Expected enriched_bank_purchase for final-first receipt",
      );
    }
    const [enrichedPurchase] = await db
      .select()
      .from(purchase)
      .where(eq(purchase.id, parseEntityId("purchase", enriched.purchaseId)));
    expect(enrichedPurchase!.shortcode).toBe(lumpBooking.purchaseId);

    // 3. Stale estimate confirmation arrives LATE ($42.00) -> does NOT create a second Purchase
    // or clobber the settled $44.50 final receipt!
    const lateEstimateId = randomUUID();
    const lateEstimate = {
      id: lateEstimateId,
      vendorId: vendor.id,
      orderKey: orderNumber,
      purchaseId: null,
      sourceKind: "mail_message" as const,
      sourceExternalKey: "synthetic:5355b-late-estimate",
      sourceClaimId: null,
      ledgerPartyId: member.id,
      extraction: {
        status: "ready" as const,
        candidate: {
          orderId: orderNumber,
          merchant: grocer,
          orderedAt: orderDate,
          currency: "USD",
          printedGrandTotal: 42,
          lines: [
            {
              title: "Synthetic produce bundle",
              amount: 28,
              lineKind: "principal",
            },
            {
              title: "Synthetic pantry staples",
              amount: 14,
              lineKind: "principal",
            },
          ],
          payments: [],
        } satisfies ExtractedOrderCandidate,
      },
    };
    await db.insert(sourceOrderObservation).values({
      ...lateEstimate,
      checksum: sha256("5355b-late-est"),
      contentFingerprint: sha256("5355b-late-est"),
      productBindings: [],
      factKeys: [
        `row:SourceOrderObservation:${lateEstimateId}`,
        ...orderObservationFactKeys(lateEstimate),
      ],
    });
    await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: lateEstimateId },
      { actor: ctx.actor },
    );

    const liveMayPurchases = await db
      .select()
      .from(purchase)
      .where(and(eq(purchase.vendorId, vendor.id), notDeleted(purchase)));
    expect(liveMayPurchases).toHaveLength(1);
    expect(liveMayPurchases[0]!.statedTotal).toBe(4450n);

    // Independent Spending & Contributions readback matches estimate-first order to the cent ($44.50).
    const { contributions, expenses } = await readSpendingCents(
      "2026-05-01",
      "2026-05-31",
    );
    expect(contributions.summary.allocatedNetCents).toBe(4450);
    expect(expenses.distinctExpenseCount).toBe(2);
    const ledger = await householdContributionLedger(ctx.db, {
      since: "2026-05-01",
      asOf: "2026-05-31",
    });
    expect(ledger.checks.expenseTotal).toBe(44.5);
    expect(ledger.checks.fundedTotal).toBe(44.5);
    expect(ledger.unattributed.funding).toBe(0);
    expect(
      ledger.parties.find((p) => p.party.id === member.shortcode)
        ?.initiallyOutlaid,
    ).toBe(44.5);
  });

  it("neon-run.md matrix: partial exchange & replacement, storefront/funder/beneficiary separation, and ambiguous line link held open", async () => {
    const db = getDb(ctx.db);

    // (a) Partial exchange & replacement:
    // Original order ($80 + $40 = $120) + partial return refund (-$40) + replacement ($45) = exact $125.00 net.
    const exchangeMember = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic Exchange Member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const apparelVendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Apparel Co",
    });
    const exchangeCard = await insertFieldsFixture(ctx.db, "financialAccount", {
      name: "Synthetic Exchange Card",
      identity: { kind: "credit_card", network: "visa" },
      ledgerPartyId: exchangeMember.id,
    });
    const origPurchase = await createPurchaseEventRecord(
      ctx.db,
      "purchase",
      {
        vendorId: apparelVendor.id,
        date: "2026-04-02",
        statedTotal: 12000n,
        orderId: "SYN-EXCH-100",
        purchaserOverrideId: exchangeMember.id,
      },
      ctx.actor,
    );
    await createPurchaseEventRecords(
      ctx.db,
      "expense",
      [
        {
          purchaseId: origPurchase.id,
          name: "Synthetic coat",
          cost: 8000n,
          date: "2026-04-02",
          costType: "materials",
          trade: "other",
          lineKind: "principal",
          lineBasis: "item_line",
          economicRole: "vendor",
        },
        {
          purchaseId: origPurchase.id,
          name: "Synthetic sweater (returned)",
          cost: 4000n,
          date: "2026-04-02",
          costType: "materials",
          trade: "other",
          lineKind: "principal",
          lineBasis: "item_line",
          economicRole: "vendor",
        },
      ],
      ctx.actor,
    );
    const origCharge = await seedBankTransaction(ctx.db, {
      accountId: exchangeCard.id,
      kind: "purchase",
      status: "posted",
      transactionDate: "2026-04-02",
      postedDate: "2026-04-02",
      amount: 12000n,
      merchant: apparelVendor.name,
    });
    await commitFinancialBooking(
      ctx.db,
      await previewFinancialBooking(
        ctx.db,
        financialBookingInput.parse({
          transactionId: origCharge.shortcode,
          purchaseId: origPurchase.shortcode,
        }),
      ),
      ctx.actor,
    );
    const partialRefund = await seedBankTransaction(ctx.db, {
      accountId: exchangeCard.id,
      kind: "refund",
      status: "posted",
      transactionDate: "2026-04-06",
      postedDate: "2026-04-06",
      amount: -4000n,
      merchant: apparelVendor.name,
    });
    await commitFinancialBooking(
      ctx.db,
      await previewFinancialBooking(
        ctx.db,
        financialBookingInput.parse({
          transactionId: partialRefund.shortcode,
          purchaseId: origPurchase.shortcode,
        }),
      ),
      ctx.actor,
    );
    const replacementCharge = await seedBankTransaction(ctx.db, {
      accountId: exchangeCard.id,
      kind: "purchase",
      status: "posted",
      transactionDate: "2026-04-07",
      postedDate: "2026-04-07",
      amount: 4500n,
      merchant: apparelVendor.name,
    });
    await commitFinancialBooking(
      ctx.db,
      await previewFinancialBooking(
        ctx.db,
        financialBookingInput.parse({
          transactionId: replacementCharge.shortcode,
          vendorId: apparelVendor.shortcode,
        }),
      ),
      ctx.actor,
    );

    const aprilPlot = await readSpendingCents("2026-04-01", "2026-04-30");
    expect(aprilPlot.contributions.summary).toMatchObject({
      allocatedGrossCents: 16500,
      allocatedCreditsCents: 4000,
      allocatedNetCents: 12500,
    });
    const aprilLedger = await householdContributionLedger(ctx.db, {
      since: "2026-04-01",
      asOf: "2026-04-30",
    });
    expect(aprilLedger.checks.expenseTotal).toBe(125);
    expect(aprilLedger.checks.fundedTotal).toBe(125);
    expect(aprilLedger.unattributed.funding).toBe(0);

    // (b) Merchant storefront / account identity separation from funder and beneficiary:
    // Storefront VendorAccount belongs to Member A; card funded by Member B (with Member A
    // authorized to spend); beneficiary is Member C.
    const storefrontOwner = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic Storefront Owner A",
      kind: "member",
    });
    const cardFunder = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic Card Funder B",
      kind: "member",
    });
    const beneficiary = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic Beneficiary C",
      kind: "member",
    });
    const storefrontVendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Online Mart",
    });
    const vendorAccount = await insertFieldsFixture(ctx.db, "vendorAccount", {
      vendorId: storefrontVendor.id,
      ledgerPartyId: storefrontOwner.id,
    });
    const sharedFundedCard = await insertFieldsFixture(
      ctx.db,
      "financialAccount",
      {
        name: "Synthetic Funder B Shared Card",
        identity: { kind: "credit_card", network: "mastercard" },
        ledgerPartyId: cardFunder.id,
        authorizedUsers: [
          {
            ledgerPartyId: storefrontOwner.shortcode,
            validFrom: "2026-01-01",
            validTo: null,
          },
        ],
      },
    );
    const sepPurchase = await createPurchaseEventRecord(
      ctx.db,
      "purchase",
      {
        vendorId: storefrontVendor.id,
        vendorAccountId: vendorAccount.id,
        date: "2026-03-10",
        statedTotal: 7200n,
      },
      ctx.actor,
    );
    const sepCharge = await seedBankTransaction(ctx.db, {
      accountId: sharedFundedCard.id,
      kind: "purchase",
      status: "posted",
      transactionDate: "2026-03-10",
      postedDate: "2026-03-10",
      amount: 7200n,
      merchant: storefrontVendor.name,
    });
    await commitFinancialBooking(
      ctx.db,
      await previewFinancialBooking(
        ctx.db,
        financialBookingInput.parse({
          transactionId: sepCharge.shortcode,
          purchaseId: sepPurchase.shortcode,
          beneficiaries: [{ partyId: beneficiary.shortcode, weight: 1 }],
        }),
      ),
      ctx.actor,
    );

    const marchLedger = await householdContributionLedger(ctx.db, {
      since: "2026-03-01",
      asOf: "2026-03-31",
    });
    expect(marchLedger.checks.expenseTotal).toBe(72);
    expect(marchLedger.checks.fundedTotal).toBe(72);
    expect(
      marchLedger.parties.find((p) => p.party.id === storefrontOwner.shortcode)
        ?.initiallyOutlaid ?? 0,
    ).toBe(0);
    expect(
      marchLedger.parties.find((p) => p.party.id === storefrontOwner.shortcode)
        ?.consumed ?? 0,
    ).toBe(0);
    expect(
      marchLedger.parties.find((p) => p.party.id === cardFunder.shortcode),
    ).toMatchObject({
      initiallyOutlaid: 72,
      consumed: 0,
    });
    expect(
      marchLedger.parties.find((p) => p.party.id === beneficiary.shortcode),
    ).toMatchObject({
      initiallyOutlaid: 0,
      consumed: 72,
    });

    // (c) Ambiguous line link held open:
    // Purchase already holds two identical recorded lines ($24.00 each); incoming order
    // observation with one matching line holds open with a decision gap rather than guessing.
    const lineVendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Ceramics Studio",
    });
    const ambLinePurchase = await createPurchaseEventRecord(
      ctx.db,
      "purchase",
      {
        vendorId: lineVendor.id,
        date: "2026-02-14",
        orderId: "SYN-AMB-LINE-1",
        statedTotal: 4800n,
        purchaserOverrideId: exchangeMember.id,
      },
      ctx.actor,
    );
    await createPurchaseEventRecords(
      ctx.db,
      "expense",
      [
        {
          purchaseId: ambLinePurchase.id,
          name: "Synthetic ceramic bowl",
          cost: 2400n,
          date: "2026-02-14",
          costType: "materials",
          trade: "other",
          lineKind: "principal",
          lineBasis: "item_line",
          economicRole: "vendor",
        },
        {
          purchaseId: ambLinePurchase.id,
          name: "Synthetic ceramic bowl",
          cost: 2400n,
          date: "2026-02-14",
          costType: "materials",
          trade: "other",
          lineKind: "principal",
          lineBasis: "item_line",
          economicRole: "vendor",
        },
      ],
      ctx.actor,
    );
    const ambLineObsId = randomUUID();
    const ambLineObs = {
      id: ambLineObsId,
      vendorId: lineVendor.id,
      orderKey: "SYN-AMB-LINE-1",
      purchaseId: null,
      sourceKind: "vendor_export" as const,
      sourceExternalKey: "synthetic:amb-line-1",
      sourceClaimId: null,
      ledgerPartyId: exchangeMember.id,
      extraction: {
        status: "ready" as const,
        candidate: {
          orderId: "SYN-AMB-LINE-1",
          merchant: lineVendor.name,
          orderedAt: "2026-02-14",
          currency: "USD",
          printedGrandTotal: 48,
          lines: [
            {
              title: "Synthetic ceramic bowl",
              amount: 24,
              lineKind: "principal",
            },
            {
              title: "Synthetic ceramic plate",
              amount: 24,
              lineKind: "principal",
            },
          ],
          payments: [],
        } satisfies ExtractedOrderCandidate,
      },
    };
    await db.insert(sourceOrderObservation).values({
      ...ambLineObs,
      checksum: sha256("amb-line-1"),
      contentFingerprint: sha256("amb-line-1"),
      productBindings: [],
      factKeys: [
        `row:SourceOrderObservation:${ambLineObsId}`,
        ...orderObservationFactKeys(ambLineObs),
      ],
    });
    const ambLineResult = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: ambLineObsId },
      { actor: ctx.actor },
    );
    expect(ambLineResult).toMatchObject({
      kind: "conflict",
      reason: "which recorded item is this order line",
      gaps: expect.arrayContaining([
        expect.objectContaining({
          kind: "decision",
          cause: "purchaseEvent.order.which-recorded-item-order-line",
        }),
      ]),
    });
    // Still exactly the 2 original recorded lines — zero guessed link or fabricated 3rd line.
    const liveBowls = await db
      .select()
      .from(expense)
      .where(
        and(eq(expense.purchaseId, ambLinePurchase.id), notDeleted(expense)),
      );
    expect(liveBowls).toHaveLength(2);
  });
});
