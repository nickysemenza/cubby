import { createHash, randomUUID } from "node:crypto";

import { financialBookingInput } from "@cubby/schemas/financial-booking";
import {
  parseEntityId,
  parseShortcodeFor,
  type PurchaseId,
  type VendorId,
} from "@cubby/schemas/identifiers";
import type { ExtractedOrderCandidate } from "@cubby/schemas/purchase-import";
import { ingestRetailerCaptureInput } from "@cubby/schemas/retailer-capture";
import { and, eq, inArray } from "drizzle-orm";
import { buildEntity } from "tooling/factories/build";
import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import {
  expenseMonthlySummary,
  expenseSpendSummary,
} from "~/domains/expense/server/repo/analytics";
import { updateExpense } from "~/domains/expense/server/repo/crud";
import { seedBankTransaction } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import { createPurchaseEventRecord } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { householdContributionLedger } from "~/domains/household-contribution/server/repo/reports";
import { createLedgerTransfer } from "~/domains/ledger-transfer/server/repo/ledger-transfer";
import { ingestRetailerCapture } from "~/domains/purchase-import/server/operations/ingest-retailer-capture";
import { orderObservationFactKeys } from "~/domains/purchase-money/server/policy/payment-keys";
import { readPurchaseById } from "~/domains/purchase/server/repo/purchase";
import { loadPurchaseSpending } from "~/domains/purchase/server/repo/purchase-spending";
import { settleCapturedReceipt } from "~/domains/retailer-capture/server/repo/settle-receipt";
import { readMemberRecordChecks } from "~/domains/work/server/service/work-queue-read";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { withMoneyLock } from "~/server/db/money-lock";
import {
  auditLog,
  decision,
  expense,
  expenseAttribution,
  financialAccount,
  financialTransaction,
  financialTransactionAllocation,
  purchase,
  sourceOrderObservation,
} from "~/server/db/schema";
import { needsYouQuestion } from "~/server/db/tables/needs-you";
import { publishQualityFixtures } from "~/server/testing/quality.fixtures";

import {
  commitFinancialBooking,
  previewFinancialBooking,
} from "./financial-booking";
import {
  commitFinancialBookingCorrection,
  previewFinancialBookingCorrection,
} from "./financial-booking-correction";
import { convergeFinancialEvidence } from "./financial-convergence";
import { applyFinancialSettlementAllocation } from "./financial-settlement-allocation";
import { reconcilePurchaseOrder } from "./reconcile-purchase-order";
import { settleOrderEvidence } from "./settle-order-evidence";

const sha256 = (value: string) =>
  createHash("sha256").update(value).digest("hex");

// All parties, vendors, accounts, orders, dates, and amounts are 100% synthetic.
describe("Money proof matrix — M3, M6, M7, M8 (PostgreSQL integration)", () => {
  const ctx = withTestDb();

  async function saveOrderObservation(input: {
    vendorId: VendorId;
    ledgerPartyId: ReturnType<typeof parseEntityId<"ledgerParty">>;
    orderKey: string;
    purchaseId: PurchaseId | null;
    sourceKind: "mail_message" | "vendor_export";
    sourceExternalKey: string;
    checksumSeed: string;
    candidate: ExtractedOrderCandidate;
  }) {
    const id = randomUUID();
    const rowBase = {
      id,
      vendorId: input.vendorId,
      orderKey: input.orderKey,
      purchaseId: input.purchaseId,
      sourceKind: input.sourceKind,
      sourceExternalKey: input.sourceExternalKey,
      sourceClaimId: null,
      ledgerPartyId: input.ledgerPartyId,
      extraction: {
        status: "ready" as const,
        candidate: input.candidate,
      },
    };
    const [inserted] = await getDb(ctx.db)
      .insert(sourceOrderObservation)
      .values({
        ...rowBase,
        checksum: sha256(input.checksumSeed),
        contentFingerprint: sha256(input.checksumSeed),
        productBindings: [],
        factKeys: [
          `row:SourceOrderObservation:${id}`,
          ...orderObservationFactKeys(rowBase),
        ],
      })
      .returning();
    return inserted!;
  }

  describe("M3 — Effective-date period invariance (receipt-first vs statement-first)", () => {
    it("receipt-first keeps Jan $100 gross, Feb 28 -$20 credit in Monthly/Calendar/Purchase, and Mar 2 on Account activity", async () => {
      const db = getDb(ctx.db);
      const merchant = "Synthetic M3 Meridian Co";
      const orderDate = "2026-01-15";
      const refundIssuedDate = "2026-02-28";
      const bankPostDate = "2026-03-02";

      const member = await insertFieldsFixture(ctx.db, "ledgerParty", {
        name: "Synthetic M3 Member",
        kind: "member",
        userId: ctx.actor.userId,
      });
      const vendor = await insertFieldsFixture(ctx.db, "vendor", {
        name: merchant,
      });
      const card = await insertFieldsFixture(ctx.db, "financialAccount", {
        name: "Synthetic M3 Card",
        identity: { kind: "credit_card", network: "visa" },
        ledgerPartyId: member.id,
        primaryCardholderId: member.id,
        cardNumbers: [
          {
            last4: "3101",
            kind: "primary",
            note: null,
            validFrom: null,
            validTo: null,
          },
        ],
      });

      // 1. Original Jan 15 $100.00 order settled by Jan 15 $100.00 card charge.
      const orderPurchase = await createPurchaseEventRecord(
        ctx.db,
        "purchase",
        {
          vendorId: vendor.id,
          purchaserOverrideId: member.id,
          orderId: "SYN-M3-RF-01",
          date: orderDate,
          statedTotal: 10_000n,
        },
        ctx.actor,
      );
      await createPurchaseEventRecord(
        ctx.db,
        "expense",
        {
          purchaseId: orderPurchase.id,
          name: "Synthetic winter jacket",
          cost: 10_000n,
          date: orderDate,
          costType: "materials",
          trade: "other",
          lineBasis: "item_line",
          lineKind: "principal",
          economicRole: "vendor",
        },
        ctx.actor,
      );
      const origCharge = await seedBankTransaction(ctx.db, {
        accountId: card.id,
        kind: "purchase",
        status: "posted",
        amount: 10_000n,
        transactionDate: orderDate,
        postedDate: orderDate,
        merchant,
        rawDescription: `${merchant} ORDER SYN-M3-RF-01`,
      });
      const origReconciled = await reconcilePurchaseOrder(
        ctx.db,
        { kind: "transaction", transactionId: origCharge.id },
        { actor: ctx.actor },
      );
      expect(origReconciled).toMatchObject({
        kind: "allocated_existing",
        purchaseId: orderPurchase.id,
      });

      // 2. Receipt-first: merchant issues $20.00 partial refund on Feb 28 (before Mar 2 bank posting).
      const refundExpense = await createPurchaseEventRecord(
        ctx.db,
        "expense",
        {
          purchaseId: orderPurchase.id,
          name: "Synthetic partial refund (issued Feb 28)",
          cost: -2000n,
          date: refundIssuedDate,
          costType: "materials",
          trade: "other",
          lineBasis: "item_line",
          lineKind: "principal",
          economicRole: "vendor",
        },
        ctx.actor,
      );

      // 3. Mar 2 bank posting arrives for -$20.00.
      const refundTx = await seedBankTransaction(ctx.db, {
        accountId: card.id,
        kind: "refund",
        status: "posted",
        amount: -2000n,
        transactionDate: bankPostDate,
        postedDate: bankPostDate,
        merchant,
        rawDescription: `${merchant} REFUND`,
      });

      // Settle via reconcilePurchaseOrder({ kind: "transaction" }): even 46 days
      // after the Jan 15 order, the Mar 2 refund cleanly matches the Jan Purchase
      // via its Feb 28 refund line (withinNegativeExpenseWindow) with zero duplicate lines.
      const refundReconciled = await reconcilePurchaseOrder(
        ctx.db,
        { kind: "transaction", transactionId: refundTx.id },
        { actor: ctx.actor },
      );
      expect(refundReconciled).toMatchObject({
        kind: "allocated_existing",
        purchaseId: orderPurchase.id,
      });

      // Verify Monthly readback: Jan $100, Feb -$20, NO March bucket.
      const monthly = await expenseMonthlySummary(ctx.db, {
        dateFrom: "2026-01-01",
        dateTo: "2026-03-31",
      });
      expect(monthly).toEqual([
        expect.objectContaining({
          month: "2026-01",
          actual: 100,
          committed: 0,
          credits: 0,
          net: 100,
          count: 1,
        }),
        expect.objectContaining({
          month: "2026-02",
          actual: 0,
          committed: 0,
          credits: 20,
          net: -20,
          count: 1,
        }),
      ]);

      // Verify Calendar readback (loadPurchaseSpending): Jan 15 original + Feb 28 refund (no March event).
      const calendarEvents = await loadPurchaseSpending(ctx.db, {
        startDate: "2026-01-01",
        endDateExclusive: "2026-04-01",
      });
      expect(calendarEvents).toHaveLength(2);
      expect(calendarEvents[0]).toMatchObject({
        occurrence: "original",
        date: orderDate,
        amount: 100,
        ledgerAmount: 100,
      });
      expect(calendarEvents[1]).toMatchObject({
        occurrence: "refund",
        date: refundIssuedDate,
        dateBasis: "expense_line",
        amount: -20,
        ledgerAmount: -20,
      });

      // Verify Purchase summary readback: gross stated $100, net $80, refund_adjusted.
      await publishQualityFixtures(ctx.db, "purchase");
      const purchaseReadback = await readPurchaseById(ctx.db, orderPurchase.id);
      expect(purchaseReadback).toMatchObject({
        statedTotal: 100,
        expenseTotal: 80,
        reconciliation: "refund_adjusted",
        financialReconciliation: {
          status: "match",
          delta: 0,
          postedRefundTotal: -20,
          postedTotal: 80,
        },
      });

      // Verify Account activity retains bank posting date Mar 2 and refund Expense keeps Feb 28.
      const [ftRow] = await db
        .select()
        .from(financialTransaction)
        .where(eq(financialTransaction.id, refundTx.id));
      const [expRow] = await db
        .select()
        .from(expense)
        .where(eq(expense.id, refundExpense.id));
      const allocRows = await db
        .select()
        .from(financialTransactionAllocation)
        .where(
          and(
            eq(financialTransactionAllocation.transactionId, refundTx.id),
            notDeleted(financialTransactionAllocation),
          ),
        );
      expect(ftRow?.postedDate).toBe(bankPostDate);
      expect(expRow?.date).toBe(refundIssuedDate);
      expect(allocRows).toHaveLength(1);
      expect(allocRows[0]?.amountMinor).toBe(-2000n);
    });

    it("statement-first converges late-receipt effective date to Feb 28 (both order observation & stored-value adoption) while keeping Mar 2 on Account activity and protecting member date overrides", async () => {
      const db = getDb(ctx.db);
      const merchant = "Synthetic M3 StatementFirst Co";
      const orderDate = "2026-01-15";
      const refundIssuedDate = "2026-02-28";
      const bankPostDate = "2026-03-02";

      const { output: member, entityId: memberId } = await createRepoEntity(
        ctx,
        "ledgerParty",
        { name: "Synthetic M3 SF Member", kind: "member" },
      );
      const { output: vendor, entityId: vendorId } = await createRepoEntity(
        ctx,
        "vendor",
        { name: merchant },
      );
      const { output: vendorAccount, entityId: vendorAccountId } =
        await createRepoEntity(ctx, "vendorAccount", {
          vendorId: vendor.id,
          ledgerPartyId: member.id,
        });
      const { entityId: cardId } = await createRepoEntity(
        ctx,
        "financialAccount",
        {
          name: "Synthetic M3 SF Card",
          identity: { kind: "credit_card", network: "visa" },
          ledgerPartyId: member.id,
          primaryCardholderId: member.id,
        },
      );
      const { entityId: storedValueId } = await createRepoEntity(
        ctx,
        "financialAccount",
        {
          name: "Synthetic M3 SF Store Credit",
          identity: { kind: "stored_value" },
          providerVendorId: vendor.id,
          ledgerPartyId: member.id,
        },
      );

      // Part A: Card refund statement-first (Mar 2) -> late refunded observation (Feb 28).
      const cardPurchase = await createPurchaseEventRecord(
        ctx.db,
        "purchase",
        {
          vendorId,
          vendorAccountId,
          purchaserOverrideId: memberId,
          orderId: "SYN-M3-SF-CARD",
          date: orderDate,
          statedTotal: 10_000n,
        },
        ctx.actor,
      );
      await createPurchaseEventRecord(
        ctx.db,
        "expense",
        {
          purchaseId: cardPurchase.id,
          name: "Synthetic coat",
          cost: 10_000n,
          date: orderDate,
          costType: "materials",
          trade: "other",
          lineBasis: "item_line",
          lineKind: "principal",
          economicRole: "vendor",
        },
        ctx.actor,
      );
      const origCardCharge = await seedBankTransaction(ctx.db, {
        accountId: cardId,
        kind: "purchase",
        status: "posted",
        amount: 10_000n,
        transactionDate: orderDate,
        postedDate: orderDate,
        merchant,
      });
      await reconcilePurchaseOrder(
        ctx.db,
        { kind: "transaction", transactionId: origCardCharge.id },
        { actor: ctx.actor },
      );

      // Mar 2 refund posts BEFORE any merchant refund email/receipt arrives.
      const cardRefundTx = await seedBankTransaction(ctx.db, {
        accountId: cardId,
        kind: "refund",
        status: "posted",
        amount: -2000n,
        transactionDate: bankPostDate,
        postedDate: bankPostDate,
        merchant,
        rawDescription: `${merchant} REFUND`,
      });
      const sfPreview = await previewFinancialBooking(
        ctx.db,
        financialBookingInput.parse({
          transactionId: cardRefundTx.shortcode,
          purchaseId: cardPurchase.shortcode,
        }),
      );
      expect(sfPreview.action).toBe("create_aggregate");
      expect(sfPreview.date).toBe(bankPostDate);
      const sfBooked = await commitFinancialBooking(
        ctx.db,
        sfPreview,
        ctx.actor,
      );
      expect(sfBooked.expenseId).not.toBeNull();

      const sfRefundLinesBefore = await db
        .select()
        .from(expense)
        .where(
          and(
            eq(expense.purchaseId, cardPurchase.id),
            eq(expense.bookingTransactionCode, cardRefundTx.shortcode),
            notDeleted(expense),
          ),
        );
      expect(sfRefundLinesBefore).toHaveLength(1);
      const originalSfRefundExpenseId = sfRefundLinesBefore[0]!.id;
      expect(sfRefundLinesBefore[0]?.date).toBe(bankPostDate);

      // Negative check (Blocker 1): a refunded observation with `orderedAt` = original
      // Jan 15 order date and NO refund payment `chargedAt` (`payments: []`) MUST NOT
      // misinterpret `orderedAt` as the refund date or pull a March refund back into Jan!
      const datelessRefundObs = await saveOrderObservation({
        vendorId,
        ledgerPartyId: memberId,
        orderKey: "SYN-M3-SF-CARD",
        purchaseId: null,
        sourceKind: "mail_message",
        sourceExternalKey: "synthetic:m3-sf-refund-no-payment-date",
        checksumSeed: "m3-sf-refund-no-payment-date",
        candidate: {
          orderId: "SYN-M3-SF-CARD",
          merchant,
          orderedAt: orderDate,
          sourceEvent: "refunded",
          currency: "USD",
          printedGrandTotal: -20,
          lines: [
            {
              title: "Synthetic coat refund",
              amount: -20,
              lineKind: "principal",
            },
          ],
          payments: [],
        },
      });
      await settleOrderEvidence(ctx.db, [datelessRefundObs], {
        actor: ctx.actor,
      });
      const [afterDatelessRefund] = await db
        .select()
        .from(expense)
        .where(eq(expense.id, originalSfRefundExpenseId));
      expect(afterDatelessRefund?.date).toBe(bankPostDate);

      // Late merchant refund email arrives with `orderedAt` = original Jan 15 order date
      // and Feb 28 refund issuance evidenced strictly via negative payment `chargedAt`.
      const refundObs = await saveOrderObservation({
        vendorId,
        ledgerPartyId: memberId,
        orderKey: "SYN-M3-SF-CARD",
        purchaseId: null,
        sourceKind: "mail_message",
        sourceExternalKey: "synthetic:m3-sf-refund-feb28",
        checksumSeed: "m3-sf-refund-feb28",
        candidate: {
          orderId: "SYN-M3-SF-CARD",
          merchant,
          orderedAt: orderDate,
          sourceEvent: "refunded",
          currency: "USD",
          printedGrandTotal: -20,
          lines: [
            {
              title: "Synthetic coat refund",
              amount: -20,
              lineKind: "principal",
            },
          ],
          payments: [
            {
              amount: -20,
              tender: "card",
              chargedAt: `${refundIssuedDate}T15:00:00.000Z`,
            },
          ],
        },
      });
      const [refundSettled] = await settleOrderEvidence(ctx.db, [refundObs], {
        actor: ctx.actor,
      });
      expect(refundSettled?.status).toBe("settled");
      expect(refundSettled?.result).toMatchObject({
        kind: "noop",
        reason: "refund_effective_date_converged",
        purchaseId: cardPurchase.id,
      });

      // Late refunded observation converges the statement-first refund Expense.date
      // IN PLACE from Mar 2 (bank posting date) back to Feb 28 (merchant issued date)
      // with zero duplicate Expense, preserving Expense ID, and logging an audit entry.
      const sfRefundLines = await db
        .select()
        .from(expense)
        .where(
          and(
            eq(expense.purchaseId, cardPurchase.id),
            eq(expense.bookingTransactionCode, cardRefundTx.shortcode),
            notDeleted(expense),
          ),
        );
      expect(sfRefundLines).toHaveLength(1);
      expect(sfRefundLines[0]?.id).toBe(originalSfRefundExpenseId);
      expect(sfRefundLines[0]?.date).toBe(refundIssuedDate);

      const readRefundDateAudits = () =>
        db
          .select()
          .from(auditLog)
          .where(
            and(
              eq(auditLog.entityKind, "expense"),
              eq(auditLog.entityId, originalSfRefundExpenseId),
              eq(auditLog.action, "update"),
            ),
          )
          .orderBy(auditLog.id);
      const sfRefundDateAudits = await readRefundDateAudits();
      expect(sfRefundDateAudits).toHaveLength(1);
      expect(sfRefundDateAudits[0]?.changes).toEqual({
        date: { from: bankPostDate, to: refundIssuedDate },
      });

      // Replay is idempotent with zero duplicate lines or extra audit writes.
      const [replayedRefund] = await settleOrderEvidence(ctx.db, [refundObs], {
        actor: ctx.actor,
      });
      expect(replayedRefund?.status).toBe("settled");
      const sfRefundLinesAfterReplay = await db
        .select()
        .from(expense)
        .where(
          and(
            eq(expense.purchaseId, cardPurchase.id),
            eq(expense.bookingTransactionCode, cardRefundTx.shortcode),
            notDeleted(expense),
          ),
        );
      expect(sfRefundLinesAfterReplay).toHaveLength(1);
      expect(sfRefundLinesAfterReplay[0]?.id).toBe(originalSfRefundExpenseId);
      expect(sfRefundLinesAfterReplay[0]?.date).toBe(refundIssuedDate);
      expect((await readRefundDateAudits()).map(({ id }) => id)).toEqual(
        sfRefundDateAudits.map(({ id }) => id),
      );

      // Account movement retains Mar 2 postedDate while Monthly, Calendar, and Purchase
      // all converge on Jan ($100) + Feb 28 (-$20) with NO March bucket.
      const [sfFtRow] = await db
        .select()
        .from(financialTransaction)
        .where(eq(financialTransaction.id, cardRefundTx.id));
      expect(sfFtRow?.postedDate).toBe(bankPostDate);
      const monthlyAfterConvergence = await expenseMonthlySummary(ctx.db, {
        dateFrom: "2026-01-01",
        dateTo: "2026-03-31",
      });
      expect(monthlyAfterConvergence).toEqual([
        expect.objectContaining({
          month: "2026-01",
          actual: 100,
          committed: 0,
          credits: 0,
          net: 100,
          count: 1,
        }),
        expect.objectContaining({
          month: "2026-02",
          actual: 0,
          committed: 0,
          credits: 20,
          net: -20,
          count: 1,
        }),
      ]);
      const sfCalendar = await loadPurchaseSpending(ctx.db, {
        startDate: "2026-01-01",
        endDateExclusive: "2026-04-01",
      });
      expect(sfCalendar).toHaveLength(2);
      expect(sfCalendar[0]).toMatchObject({
        occurrence: "original",
        date: orderDate,
        amount: 100,
        ledgerAmount: 100,
      });
      expect(sfCalendar[1]).toMatchObject({
        occurrence: "refund",
        date: refundIssuedDate,
        dateBasis: "expense_line",
        amount: -20,
        ledgerAmount: -20,
      });
      await publishQualityFixtures(ctx.db, "purchase");
      const sfPurchaseReadback = await readPurchaseById(
        ctx.db,
        cardPurchase.id,
      );
      expect(sfPurchaseReadback).toMatchObject({
        statedTotal: 100,
        expenseTotal: 80,
        reconciliation: "refund_adjusted",
        financialReconciliation: {
          status: "match",
          delta: 0,
          postedRefundTotal: -20,
          postedTotal: 80,
        },
      });

      // Part B: Stored-value statement-first adoption via settleCapturedReceipt
      // converges the booked Mar 2 Expense.date IN PLACE to creditedAt (Feb 28)
      // while preserving Mar 2 on the FinancialTransaction and never duplicating rows.
      const svOrderId = "SYN-M3-SF-SV";
      const ingested = await withMoneyLock(ctx.db, async (tx) => {
        const res = await ingestRetailerCapture(
          tx,
          ctx.actor,
          memberId,
          ingestRetailerCaptureInput.parse({
            orders: [
              {
                vendorId: vendor.id,
                vendorAccountId: vendorAccount.id,
                source: { externalKey: "synthetic:m3-sf-sv:v1" },
                orderId: svOrderId,
                orderedAt: orderDate,
                printedGrandTotal: 100,
                lines: [{ title: "Synthetic boots", quantity: 1, amount: 100 }],
                payments: [{ tender: "card", amount: 100 }],
              },
            ],
          }),
        );
        const item = res.items[0]!;
        const settled = await settleCapturedReceipt(tx, ctx.actor, {
          vendorId,
          vendorAccountId,
          ledgerPartyId: memberId,
          orderId: svOrderId,
          externalKey: item.externalKey,
          checksum: item.checksum,
        });
        return { item, settled };
      });
      const svPurchaseId = ingested.settled.purchaseId!;
      const svPurchase = await readPurchaseById(ctx.db, svPurchaseId);
      const svRefundTx = await seedBankTransaction(ctx.db, {
        accountId: storedValueId,
        kind: "refund",
        status: "posted",
        amount: -2000n,
        transactionDate: bankPostDate,
        postedDate: bankPostDate,
        merchant,
      });
      await commitFinancialBooking(
        ctx.db,
        await previewFinancialBooking(
          ctx.db,
          financialBookingInput.parse({
            transactionId: svRefundTx.shortcode,
            purchaseId: svPurchase.id,
          }),
        ),
        ctx.actor,
      );
      const svRefundBefore = await db
        .select()
        .from(expense)
        .where(
          and(
            eq(expense.purchaseId, svPurchaseId),
            eq(expense.bookingTransactionCode, svRefundTx.shortcode),
            notDeleted(expense),
          ),
        );
      expect(svRefundBefore).toHaveLength(1);
      const originalSvRefundExpenseId = svRefundBefore[0]!.id;

      const adopted = await settleCapturedReceipt(ctx.db, ctx.actor, {
        vendorId,
        vendorAccountId,
        ledgerPartyId: memberId,
        orderId: svOrderId,
        externalKey: ingested.item.externalKey,
        checksum: ingested.item.checksum,
        giftCardRefunds: [
          {
            reference: "SYN-M3-SV-REF-1",
            amount: 20,
            creditedAt: refundIssuedDate,
          },
        ],
      });
      expect(adopted.status).toBe("settled");
      expect(adopted.refunds[0]).toMatchObject({ status: "adopted" });
      const svRefundLines = await db
        .select()
        .from(expense)
        .where(
          and(
            eq(expense.purchaseId, svPurchaseId),
            eq(expense.bookingTransactionCode, svRefundTx.shortcode),
            notDeleted(expense),
          ),
        );
      // Zero duplicate expenses, same Expense ID, Expense.date converged to Feb 28,
      // while FinancialTransaction.postedDate remains Mar 2.
      expect(svRefundLines).toHaveLength(1);
      expect(svRefundLines[0]?.id).toBe(originalSvRefundExpenseId);
      expect(svRefundLines[0]?.date).toBe(refundIssuedDate);
      const [svFtAfter] = await db
        .select()
        .from(financialTransaction)
        .where(eq(financialTransaction.id, svRefundTx.id));
      expect(svFtAfter?.postedDate).toBe(bankPostDate);

      // Part C: Member-edited refund Expense.date is NEVER overwritten by late receipt arrival
      // (protected override on both late refunded observation and stored-value adoption).
      const protectedOrderId = "SYN-M3-SF-PROTECTED";
      const memberChosenDate = "2026-03-01";
      const protectedPurchase = await createPurchaseEventRecord(
        ctx.db,
        "purchase",
        {
          vendorId,
          vendorAccountId,
          purchaserOverrideId: memberId,
          orderId: protectedOrderId,
          date: orderDate,
          statedTotal: 10_000n,
        },
        ctx.actor,
      );
      await createPurchaseEventRecord(
        ctx.db,
        "expense",
        {
          purchaseId: protectedPurchase.id,
          name: "Synthetic jacket",
          cost: 10_000n,
          date: orderDate,
          costType: "materials",
          trade: "other",
          lineBasis: "item_line",
          lineKind: "principal",
          economicRole: "vendor",
        },
        ctx.actor,
      );
      const protectedRefundTx = await seedBankTransaction(ctx.db, {
        accountId: cardId,
        kind: "refund",
        status: "posted",
        amount: -2000n,
        transactionDate: bankPostDate,
        postedDate: bankPostDate,
        merchant,
      });
      await commitFinancialBooking(
        ctx.db,
        await previewFinancialBooking(
          ctx.db,
          financialBookingInput.parse({
            transactionId: protectedRefundTx.shortcode,
            purchaseId: protectedPurchase.shortcode,
          }),
        ),
        ctx.actor,
      );
      const [protectedRefundLine] = await db
        .select()
        .from(expense)
        .where(
          and(
            eq(expense.purchaseId, protectedPurchase.id),
            eq(expense.bookingTransactionCode, protectedRefundTx.shortcode),
            notDeleted(expense),
          ),
        );
      // Member explicitly edits the refund Expense.date to Mar 1.
      await updateExpense(
        ctx.db,
        parseShortcodeFor("expense", protectedRefundLine!.shortcode),
        { date: memberChosenDate },
        ctx.actor,
      );
      const lateProtectedObs = await saveOrderObservation({
        vendorId,
        ledgerPartyId: memberId,
        orderKey: protectedOrderId,
        purchaseId: null,
        sourceKind: "mail_message",
        sourceExternalKey: "synthetic:m3-sf-protected-feb28",
        checksumSeed: "m3-sf-protected-feb28",
        candidate: {
          orderId: protectedOrderId,
          merchant,
          orderedAt: orderDate,
          sourceEvent: "refunded",
          currency: "USD",
          printedGrandTotal: -20,
          lines: [
            {
              title: "Synthetic jacket refund",
              amount: -20,
              lineKind: "principal",
            },
          ],
          payments: [
            {
              amount: -20,
              tender: "card",
              chargedAt: `${refundIssuedDate}T15:00:00.000Z`,
            },
          ],
        },
      });
      const [protectedOutcome] = await settleOrderEvidence(
        ctx.db,
        [lateProtectedObs],
        { actor: ctx.actor },
      );
      expect(protectedOutcome?.result).toMatchObject({
        kind: "noop",
        reason: "refund_effective_date_preserved",
        purchaseId: protectedPurchase.id,
      });
      const [afterProtectedLine] = await db
        .select()
        .from(expense)
        .where(eq(expense.id, protectedRefundLine!.id));
      expect(afterProtectedLine?.date).toBe(memberChosenDate);

      // Same protection for stored-value statement-first adoption: member-edited
      // Expense.date is NEVER overwritten by settleCapturedReceipt.
      const protectedSvOrderId = "SYN-M3-SF-SV-PROTECTED";
      const protectedSvIngested = await withMoneyLock(ctx.db, async (tx) => {
        const res = await ingestRetailerCapture(
          tx,
          ctx.actor,
          memberId,
          ingestRetailerCaptureInput.parse({
            orders: [
              {
                vendorId: vendor.id,
                vendorAccountId: vendorAccount.id,
                source: { externalKey: "synthetic:m3-sf-sv-protected:v1" },
                orderId: protectedSvOrderId,
                orderedAt: orderDate,
                printedGrandTotal: 100,
                lines: [
                  { title: "Synthetic gloves", quantity: 1, amount: 100 },
                ],
                payments: [{ tender: "card", amount: 100 }],
              },
            ],
          }),
        );
        const item = res.items[0]!;
        const settled = await settleCapturedReceipt(tx, ctx.actor, {
          vendorId,
          vendorAccountId,
          ledgerPartyId: memberId,
          orderId: protectedSvOrderId,
          externalKey: item.externalKey,
          checksum: item.checksum,
        });
        return { item, settled };
      });
      const protectedSvPurchaseId = protectedSvIngested.settled.purchaseId!;
      const protectedSvPurchase = await readPurchaseById(
        ctx.db,
        protectedSvPurchaseId,
      );
      const protectedSvRefundTx = await seedBankTransaction(ctx.db, {
        accountId: storedValueId,
        kind: "refund",
        status: "posted",
        amount: -2000n,
        transactionDate: bankPostDate,
        postedDate: bankPostDate,
        merchant,
      });
      await commitFinancialBooking(
        ctx.db,
        await previewFinancialBooking(
          ctx.db,
          financialBookingInput.parse({
            transactionId: protectedSvRefundTx.shortcode,
            purchaseId: protectedSvPurchase.id,
          }),
        ),
        ctx.actor,
      );
      const [protectedSvLine] = await db
        .select()
        .from(expense)
        .where(
          and(
            eq(expense.purchaseId, protectedSvPurchaseId),
            eq(expense.bookingTransactionCode, protectedSvRefundTx.shortcode),
            notDeleted(expense),
          ),
        );
      await updateExpense(
        ctx.db,
        parseShortcodeFor("expense", protectedSvLine!.shortcode),
        { date: memberChosenDate },
        ctx.actor,
      );
      const protectedSvAdopted = await settleCapturedReceipt(
        ctx.db,
        ctx.actor,
        {
          vendorId,
          vendorAccountId,
          ledgerPartyId: memberId,
          orderId: protectedSvOrderId,
          externalKey: protectedSvIngested.item.externalKey,
          checksum: protectedSvIngested.item.checksum,
          giftCardRefunds: [
            {
              reference: "SYN-M3-SV-REF-PROTECTED",
              amount: 20,
              creditedAt: refundIssuedDate,
            },
          ],
        },
      );
      expect(protectedSvAdopted.status).toBe("settled");
      expect(protectedSvAdopted.refunds[0]).toMatchObject({
        status: "adopted",
      });
      const [afterProtectedSvLine] = await db
        .select()
        .from(expense)
        .where(eq(expense.id, protectedSvLine!.id));
      expect(afterProtectedSvLine?.date).toBe(memberChosenDate);

      // Part D (Blocker 2): A receipt-first `item_line` refund whose accepted
      // merchant date happens to equal `postedDate` (Mar 2) MUST NOT be
      // overwritten by a conflicting later observation or stored-value capture.
      const receiptFirstSameDayOrderId = "SYN-M3-RF-SAMEDAY";
      const receiptFirstSameDayPurchase = await createPurchaseEventRecord(
        ctx.db,
        "purchase",
        {
          vendorId,
          vendorAccountId,
          purchaserOverrideId: memberId,
          orderId: receiptFirstSameDayOrderId,
          date: orderDate,
          statedTotal: 10_000n,
        },
        ctx.actor,
      );
      await createPurchaseEventRecord(
        ctx.db,
        "expense",
        {
          purchaseId: receiptFirstSameDayPurchase.id,
          name: "Synthetic scarf",
          cost: 10_000n,
          date: orderDate,
          costType: "materials",
          trade: "other",
          lineBasis: "item_line",
          lineKind: "principal",
          economicRole: "vendor",
        },
        ctx.actor,
      );
      const rfSameDayTx = await seedBankTransaction(ctx.db, {
        accountId: cardId,
        kind: "refund",
        status: "posted",
        amount: -2000n,
        transactionDate: bankPostDate,
        postedDate: bankPostDate,
        merchant,
      });
      const rfSameDayLine = await createPurchaseEventRecord(
        ctx.db,
        "expense",
        {
          purchaseId: receiptFirstSameDayPurchase.id,
          name: "Synthetic receipt-first refund issued Mar 2",
          cost: -2000n,
          date: bankPostDate,
          costType: "materials",
          trade: "other",
          lineBasis: "item_line",
          lineKind: "principal",
          economicRole: "vendor",
          bookingTransactionCode: rfSameDayTx.shortcode,
        },
        ctx.actor,
      );
      await applyFinancialSettlementAllocation(
        ctx.db,
        {
          transactionId: parseShortcodeFor(
            "financialTransaction",
            rfSameDayTx.shortcode,
          ),
          priorAllocations: [],
          allocations: [
            {
              purchaseId: parseShortcodeFor(
                "purchase",
                receiptFirstSameDayPurchase.shortcode,
              ),
              amount: -20,
              confirmsMerchant: true,
            },
          ],
        },
        ctx.actor,
      );
      const conflictingLateObs = await saveOrderObservation({
        vendorId,
        ledgerPartyId: memberId,
        orderKey: receiptFirstSameDayOrderId,
        purchaseId: null,
        sourceKind: "mail_message",
        sourceExternalKey: "synthetic:m3-rf-sameday-conflict",
        checksumSeed: "m3-rf-sameday-conflict",
        candidate: {
          orderId: receiptFirstSameDayOrderId,
          merchant,
          orderedAt: orderDate,
          sourceEvent: "refunded",
          currency: "USD",
          printedGrandTotal: -20,
          lines: [
            {
              title: "Synthetic scarf refund",
              amount: -20,
              lineKind: "principal",
            },
          ],
          payments: [
            {
              amount: -20,
              tender: "card",
              chargedAt: `${refundIssuedDate}T15:00:00.000Z`,
            },
          ],
        },
      });
      const [rfSameDayOutcome] = await settleOrderEvidence(
        ctx.db,
        [conflictingLateObs],
        { actor: ctx.actor },
      );
      expect(rfSameDayOutcome?.result).toMatchObject({
        kind: "noop",
        reason: "refund_effective_date_preserved",
        purchaseId: receiptFirstSameDayPurchase.id,
      });
      const [afterRfSameDayLine] = await db
        .select()
        .from(expense)
        .where(eq(expense.id, rfSameDayLine.id));
      expect(afterRfSameDayLine?.date).toBe(bankPostDate);

      // Part E (Item 1): `orderedAt: null` on a refunded observation carrying
      // independent negative payment `chargedAt` converges cleanly; omitted
      // `tender` + `cardLastFour` refuses to match a `stored_value` refund.
      const nullOrderedOrderId = "SYN-M3-NULL-ORDEREDAT";
      const nullOrderedPurchase = await createPurchaseEventRecord(
        ctx.db,
        "purchase",
        {
          vendorId,
          vendorAccountId,
          purchaserOverrideId: memberId,
          orderId: nullOrderedOrderId,
          date: orderDate,
          statedTotal: 10_000n,
        },
        ctx.actor,
      );
      await createPurchaseEventRecord(
        ctx.db,
        "expense",
        {
          purchaseId: nullOrderedPurchase.id,
          name: "Synthetic parka",
          cost: 10_000n,
          date: orderDate,
          costType: "materials",
          trade: "other",
          lineBasis: "item_line",
          lineKind: "principal",
          economicRole: "vendor",
        },
        ctx.actor,
      );
      const nullOrderedRefundTx = await seedBankTransaction(ctx.db, {
        accountId: cardId,
        kind: "refund",
        status: "posted",
        amount: -2000n,
        transactionDate: bankPostDate,
        postedDate: bankPostDate,
        merchant,
      });
      await commitFinancialBooking(
        ctx.db,
        await previewFinancialBooking(
          ctx.db,
          financialBookingInput.parse({
            transactionId: nullOrderedRefundTx.shortcode,
            purchaseId: nullOrderedPurchase.shortcode,
          }),
        ),
        ctx.actor,
      );
      const nullOrderedObs = await saveOrderObservation({
        vendorId,
        ledgerPartyId: memberId,
        orderKey: nullOrderedOrderId,
        purchaseId: null,
        sourceKind: "mail_message",
        sourceExternalKey: "synthetic:m3-null-orderedat-feb28",
        checksumSeed: "m3-null-orderedat-feb28",
        candidate: {
          orderId: nullOrderedOrderId,
          merchant,
          orderedAt: null,
          sourceEvent: "refunded",
          currency: "USD",
          printedGrandTotal: -20,
          lines: [
            {
              title: "Synthetic parka refund",
              amount: -20,
              lineKind: "principal",
            },
          ],
          payments: [
            {
              amount: -20,
              tender: "card",
              chargedAt: `${refundIssuedDate}T15:00:00.000Z`,
            },
          ],
        },
      });
      const [nullOrderedOutcome] = await settleOrderEvidence(
        ctx.db,
        [nullOrderedObs],
        { actor: ctx.actor },
      );
      expect(nullOrderedOutcome?.result).toMatchObject({
        kind: "noop",
        reason: "refund_effective_date_converged",
        purchaseId: nullOrderedPurchase.id,
      });
      const [afterNullOrderedLine] = await db
        .select()
        .from(expense)
        .where(
          and(
            eq(expense.purchaseId, nullOrderedPurchase.id),
            eq(expense.bookingTransactionCode, nullOrderedRefundTx.shortcode),
            notDeleted(expense),
          ),
        );
      expect(afterNullOrderedLine?.date).toBe(refundIssuedDate);

      // Omitted `tender` + `cardLastFour` must NEVER match a `stored_value` refund.
      const svCardLast4OrderId = "SYN-M3-SV-LAST4-REJECT";
      const svCardLast4Purchase = await createPurchaseEventRecord(
        ctx.db,
        "purchase",
        {
          vendorId,
          vendorAccountId,
          purchaserOverrideId: memberId,
          orderId: svCardLast4OrderId,
          date: orderDate,
          statedTotal: 10_000n,
        },
        ctx.actor,
      );
      await createPurchaseEventRecord(
        ctx.db,
        "expense",
        {
          purchaseId: svCardLast4Purchase.id,
          name: "Synthetic sweater",
          cost: 10_000n,
          date: orderDate,
          costType: "materials",
          trade: "other",
          lineBasis: "item_line",
          lineKind: "principal",
          economicRole: "vendor",
        },
        ctx.actor,
      );
      const svOnlyRefundTx = await seedBankTransaction(ctx.db, {
        accountId: storedValueId,
        kind: "refund",
        status: "posted",
        amount: -2000n,
        transactionDate: bankPostDate,
        postedDate: bankPostDate,
        merchant,
      });
      await commitFinancialBooking(
        ctx.db,
        await previewFinancialBooking(
          ctx.db,
          financialBookingInput.parse({
            transactionId: svOnlyRefundTx.shortcode,
            purchaseId: svCardLast4Purchase.shortcode,
          }),
        ),
        ctx.actor,
      );
      const cardLast4OmittedTenderObs = await saveOrderObservation({
        vendorId,
        ledgerPartyId: memberId,
        orderKey: svCardLast4OrderId,
        purchaseId: null,
        sourceKind: "mail_message",
        sourceExternalKey: "synthetic:m3-sv-last4-reject",
        checksumSeed: "m3-sv-last4-reject",
        candidate: {
          orderId: svCardLast4OrderId,
          merchant,
          orderedAt: orderDate,
          sourceEvent: "refunded",
          currency: "USD",
          printedGrandTotal: -20,
          lines: [
            {
              title: "Synthetic sweater refund",
              amount: -20,
              lineKind: "principal",
            },
          ],
          payments: [
            {
              amount: -20,
              cardLastFour: "4242",
              chargedAt: `${refundIssuedDate}T15:00:00.000Z`,
            },
          ],
        },
      });
      await settleOrderEvidence(ctx.db, [cardLast4OmittedTenderObs], {
        actor: ctx.actor,
      });
      const [afterSvCardLast4Line] = await db
        .select()
        .from(expense)
        .where(
          and(
            eq(expense.purchaseId, svCardLast4Purchase.id),
            eq(expense.bookingTransactionCode, svOnlyRefundTx.shortcode),
            notDeleted(expense),
          ),
        );
      expect(afterSvCardLast4Line?.date).toBe(bankPostDate);

      // Part F (Item 2): Equal-date confirmation records accepted date provenance
      // so a subsequent conflicting observation cannot rewrite Mar 2 -> Feb 28.
      const eqDateOrderId = "SYN-M3-EQ-DATE-CONFIRM";
      const eqDatePurchase = await createPurchaseEventRecord(
        ctx.db,
        "purchase",
        {
          vendorId,
          vendorAccountId,
          purchaserOverrideId: memberId,
          orderId: eqDateOrderId,
          date: orderDate,
          statedTotal: 10_000n,
        },
        ctx.actor,
      );
      await createPurchaseEventRecord(
        ctx.db,
        "expense",
        {
          purchaseId: eqDatePurchase.id,
          name: "Synthetic hat",
          cost: 10_000n,
          date: orderDate,
          costType: "materials",
          trade: "other",
          lineBasis: "item_line",
          lineKind: "principal",
          economicRole: "vendor",
        },
        ctx.actor,
      );
      const eqDateRefundTx = await seedBankTransaction(ctx.db, {
        accountId: cardId,
        kind: "refund",
        status: "posted",
        amount: -2000n,
        transactionDate: bankPostDate,
        postedDate: bankPostDate,
        merchant,
      });
      await commitFinancialBooking(
        ctx.db,
        await previewFinancialBooking(
          ctx.db,
          financialBookingInput.parse({
            transactionId: eqDateRefundTx.shortcode,
            purchaseId: eqDatePurchase.shortcode,
          }),
        ),
        ctx.actor,
      );
      const confirmMar2Obs = await saveOrderObservation({
        vendorId,
        ledgerPartyId: memberId,
        orderKey: eqDateOrderId,
        purchaseId: null,
        sourceKind: "mail_message",
        sourceExternalKey: "synthetic:m3-eq-confirm-mar2",
        checksumSeed: "m3-eq-confirm-mar2",
        candidate: {
          orderId: eqDateOrderId,
          merchant,
          orderedAt: orderDate,
          sourceEvent: "refunded",
          currency: "USD",
          printedGrandTotal: -20,
          lines: [
            {
              title: "Synthetic hat refund",
              amount: -20,
              lineKind: "principal",
            },
          ],
          payments: [
            {
              amount: -20,
              tender: "card",
              chargedAt: `${bankPostDate}T15:00:00.000Z`,
            },
          ],
        },
      });
      const [confirmOutcome] = await settleOrderEvidence(
        ctx.db,
        [confirmMar2Obs],
        { actor: ctx.actor },
      );
      expect(confirmOutcome?.result).toMatchObject({
        kind: "noop",
        reason: "refund_effective_date_converged",
        purchaseId: eqDatePurchase.id,
      });
      const conflictingFeb28Obs = await saveOrderObservation({
        vendorId,
        ledgerPartyId: memberId,
        orderKey: eqDateOrderId,
        purchaseId: null,
        sourceKind: "mail_message",
        sourceExternalKey: "synthetic:m3-eq-conflict-feb28",
        checksumSeed: "m3-eq-conflict-feb28",
        candidate: {
          orderId: eqDateOrderId,
          merchant,
          orderedAt: orderDate,
          sourceEvent: "refunded",
          currency: "USD",
          printedGrandTotal: -20,
          lines: [
            {
              title: "Synthetic hat refund",
              amount: -20,
              lineKind: "principal",
            },
          ],
          payments: [
            {
              amount: -20,
              tender: "card",
              chargedAt: `${refundIssuedDate}T15:00:00.000Z`,
            },
          ],
        },
      });
      const [conflictAfterConfirm] = await settleOrderEvidence(
        ctx.db,
        [conflictingFeb28Obs],
        { actor: ctx.actor },
      );
      expect(conflictAfterConfirm?.result).toMatchObject({
        kind: "noop",
        reason: "refund_effective_date_preserved",
        purchaseId: eqDatePurchase.id,
      });
      const [afterEqDateLine] = await db
        .select()
        .from(expense)
        .where(
          and(
            eq(expense.purchaseId, eqDatePurchase.id),
            eq(expense.bookingTransactionCode, eqDateRefundTx.shortcode),
            notDeleted(expense),
          ),
        );
      expect(afterEqDateLine?.date).toBe(bankPostDate);
    });
  });

  describe("M6 — Pi bank-first refund resolution vs manual command parity + open hold", () => {
    it("resolves a bank-first refund via the Pi settlement path with exact parity to manual commitFinancialBooking", async () => {
      const db = getDb(ctx.db);
      const piActor = { ...ctx.actor, agentId: "pi:refund-settlement-proof" };
      const sharedMember = await insertFieldsFixture(ctx.db, "ledgerParty", {
        name: "Synthetic M6 Shared Member",
        kind: "member",
        userId: ctx.actor.userId,
      });

      async function buildRefundFixture(suffix: string) {
        const merchant = `Synthetic M6 Parity Shop ${suffix}`;
        const vendor = await insertFieldsFixture(ctx.db, "vendor", {
          name: merchant,
        });
        const card = await insertFieldsFixture(ctx.db, "financialAccount", {
          name: `Synthetic M6 Card ${suffix}`,
          identity: { kind: "credit_card", network: "visa" },
          ledgerPartyId: sharedMember.id,
          primaryCardholderId: sharedMember.id,
        });
        const orderPurchase = await createPurchaseEventRecord(
          ctx.db,
          "purchase",
          {
            vendorId: vendor.id,
            purchaserOverrideId: sharedMember.id,
            orderId: `SYN-M6-${suffix}`,
            date: "2026-05-01",
            statedTotal: 10_000n,
          },
          ctx.actor,
        );
        await createPurchaseEventRecord(
          ctx.db,
          "expense",
          {
            purchaseId: orderPurchase.id,
            name: "Synthetic ceramic set",
            cost: 10_000n,
            date: "2026-05-01",
            costType: "materials",
            trade: "other",
            lineBasis: "item_line",
            lineKind: "principal",
            economicRole: "vendor",
          },
          ctx.actor,
        );
        const origCharge = await seedBankTransaction(ctx.db, {
          accountId: card.id,
          kind: "purchase",
          status: "posted",
          amount: 10_000n,
          transactionDate: "2026-05-01",
          postedDate: "2026-05-01",
          merchant,
        });
        await reconcilePurchaseOrder(
          ctx.db,
          { kind: "transaction", transactionId: origCharge.id },
          { actor: ctx.actor },
        );

        // Refund confirmation line recorded for -$30.00 issued May 5.
        await createPurchaseEventRecord(
          ctx.db,
          "expense",
          {
            purchaseId: orderPurchase.id,
            name: "Synthetic partial refund",
            cost: -3000n,
            date: "2026-05-05",
            costType: "materials",
            trade: "other",
            lineBasis: "item_line",
            lineKind: "principal",
            economicRole: "vendor",
          },
          ctx.actor,
        );

        // Bank-first posted refund credit (-$30.00 on May 7, within match window).
        const refundTx = await seedBankTransaction(ctx.db, {
          accountId: card.id,
          kind: "refund",
          status: "posted",
          amount: -3000n,
          transactionDate: "2026-05-07",
          postedDate: "2026-05-07",
          merchant,
          rawDescription: `${merchant} REFUND`,
        });

        return { orderPurchase, refundTx };
      }

      const piFixture = await buildRefundFixture("PI");
      const manualFixture = await buildRefundFixture("MANUAL");

      const piInput = {
        transactionId: parseShortcodeFor(
          "financialTransaction",
          piFixture.refundTx.shortcode,
        ),
        priorAllocations: [],
        allocations: [
          {
            purchaseId: parseShortcodeFor(
              "purchase",
              piFixture.orderPurchase.shortcode,
            ),
            amount: -30,
            confirmsMerchant: true,
          },
        ],
      };
      await expect(
        applyFinancialSettlementAllocation(
          ctx.db,
          {
            ...piInput,
            allocations: [
              ...piInput.allocations,
              {
                purchaseId: parseShortcodeFor(
                  "purchase",
                  manualFixture.orderPurchase.shortcode,
                ),
                amount: -1,
                confirmsMerchant: true,
              },
            ],
          },
          piActor,
        ),
      ).rejects.toThrow(/exactly one proposed allocation/);
      expect(
        await getDb(ctx.db)
          .select({ id: financialTransactionAllocation.id })
          .from(financialTransactionAllocation)
          .where(
            and(
              eq(
                financialTransactionAllocation.transactionId,
                piFixture.refundTx.id,
              ),
              notDeleted(financialTransactionAllocation),
            ),
          ),
      ).toEqual([]);

      // Path A: Pi resolves via applyFinancialSettlementAllocation -> convergeFinancialEvidence -> reconcilePurchaseOrder.
      const piResult = await applyFinancialSettlementAllocation(
        ctx.db,
        piInput,
        piActor,
      );
      expect(piResult.allocations).toHaveLength(1);
      expect(piResult.allocations[0]?.amount).toBe(-30);

      // Path B: Manual member command via previewFinancialBooking + commitFinancialBooking.
      const manualPreview = await previewFinancialBooking(
        ctx.db,
        financialBookingInput.parse({
          transactionId: manualFixture.refundTx.shortcode,
          purchaseId: manualFixture.orderPurchase.shortcode,
        }),
      );
      expect(manualPreview.action).toBe("link_existing");
      const manualResult = await commitFinancialBooking(
        ctx.db,
        manualPreview,
        ctx.actor,
      );
      expect(manualResult.purchaseId).toBe(
        manualFixture.orderPurchase.shortcode,
      );
      expect(manualResult.expenseId).toBeNull();

      // Compare final settlement state across both fixtures.
      await publishQualityFixtures(ctx.db, "purchase");
      const readState = async (
        purchaseId: PurchaseId,
        txId: ReturnType<typeof parseEntityId<"financialTransaction">>,
      ) => {
        const [allocs, expenses, purchaseRow, audits] = await Promise.all([
          db
            .select()
            .from(financialTransactionAllocation)
            .where(
              and(
                eq(financialTransactionAllocation.transactionId, txId),
                notDeleted(financialTransactionAllocation),
              ),
            ),
          db
            .select()
            .from(expense)
            .where(
              and(eq(expense.purchaseId, purchaseId), notDeleted(expense)),
            ),
          readPurchaseById(ctx.db, purchaseId),
          db
            .select()
            .from(auditLog)
            .where(
              and(
                eq(auditLog.entityKind, "financialTransaction"),
                eq(auditLog.entityId, txId),
                eq(auditLog.action, "update"),
              ),
            ),
        ]);
        return {
          allocationCount: allocs.length,
          allocationMinor: allocs[0]?.amountMinor ?? null,
          expenseCosts: expenses
            .map((e) => e.cost)
            .sort((a, b) => Number((a ?? 0n) - (b ?? 0n))),
          statedTotal: purchaseRow?.statedTotal ?? null,
          expenseTotal: purchaseRow?.expenseTotal ?? null,
          reconciliation: purchaseRow?.reconciliation ?? null,
          financialStatus: purchaseRow?.financialReconciliation?.status ?? null,
          postedRefundTotal:
            purchaseRow?.financialReconciliation?.postedRefundTotal ?? null,
          postedTotal:
            purchaseRow?.financialReconciliation?.postedTotal ?? null,
          auditCount: audits.length,
        };
      };

      const [piState, manualState] = await Promise.all([
        readState(piFixture.orderPurchase.id, piFixture.refundTx.id),
        readState(manualFixture.orderPurchase.id, manualFixture.refundTx.id),
      ]);

      expect(piState).toEqual({
        allocationCount: 1,
        allocationMinor: -3000n,
        expenseCosts: [-3000n, 10_000n],
        statedTotal: 100,
        expenseTotal: 70,
        reconciliation: "refund_adjusted",
        financialStatus: "match",
        postedRefundTotal: -30,
        postedTotal: 70,
        auditCount: 1,
      });
      expect(manualState).toEqual(piState);
    });

    it("holds competing plausible refund orders and unverified/unmatched refund credits open with zero duplicate writes and exposes the next trigger", async () => {
      const db = getDb(ctx.db);
      const piActor = { ...ctx.actor, agentId: "pi:refund-hold-proof" };
      const merchant = "Synthetic M6 Ambiguous Merchant";

      const member = await insertFieldsFixture(ctx.db, "ledgerParty", {
        name: "Synthetic M6 Hold Member",
        kind: "member",
        userId: ctx.actor.userId,
      });
      const vendor = await insertFieldsFixture(ctx.db, "vendor", {
        name: merchant,
      });
      const card = await insertFieldsFixture(ctx.db, "financialAccount", {
        name: "Synthetic M6 Hold Card",
        identity: { kind: "credit_card", network: "mastercard" },
        ledgerPartyId: member.id,
        primaryCardholderId: member.id,
      });

      // Two competing orders at the same vendor, each carrying a plausible -$25.00 refund line.
      const makeCompetingOrder = async (orderId: string) => {
        const p = await createPurchaseEventRecord(
          ctx.db,
          "purchase",
          {
            vendorId: vendor.id,
            purchaserOverrideId: member.id,
            orderId,
            date: "2026-05-10",
            statedTotal: 7500n,
          },
          ctx.actor,
        );
        await createPurchaseEventRecord(
          ctx.db,
          "expense",
          {
            purchaseId: p.id,
            name: `Synthetic item ${orderId}`,
            cost: 7500n,
            date: "2026-05-10",
            costType: "materials",
            trade: "other",
            lineBasis: "item_line",
            lineKind: "principal",
            economicRole: "vendor",
          },
          ctx.actor,
        );
        await createPurchaseEventRecord(
          ctx.db,
          "expense",
          {
            purchaseId: p.id,
            name: `Synthetic return ${orderId}`,
            cost: -2500n,
            date: "2026-05-12",
            costType: "materials",
            trade: "other",
            lineBasis: "item_line",
            lineKind: "principal",
            economicRole: "vendor",
          },
          ctx.actor,
        );
        return p;
      };

      const orderA = await makeCompetingOrder("SYN-M6-COMP-A");
      const orderB = await makeCompetingOrder("SYN-M6-COMP-B");

      const ambiguousRefundTx = await seedBankTransaction(ctx.db, {
        accountId: card.id,
        kind: "refund",
        status: "posted",
        amount: -2500n,
        transactionDate: "2026-05-13",
        postedDate: "2026-05-13",
        merchant,
        rawDescription: `${merchant} CREDIT`,
      });

      // Case 1: Competing plausible orders -> Pi cannot break tie arbitrarily.
      const converged1 = await convergeFinancialEvidence(
        ctx.db,
        {
          transactionId: parseShortcodeFor(
            "financialTransaction",
            ambiguousRefundTx.shortcode,
          ),
        },
        piActor,
      );
      expect(converged1.status).toBe("review_required");

      // Replaying convergence does NOT duplicate allocations or NeedsYou holds.
      const converged2 = await convergeFinancialEvidence(
        ctx.db,
        {
          transactionId: parseShortcodeFor(
            "financialTransaction",
            ambiguousRefundTx.shortcode,
          ),
        },
        piActor,
      );
      expect(converged2.status).toBe("review_required");

      // Direct Pi settlement proposal picking orderA must be refused.
      await expect(
        applyFinancialSettlementAllocation(
          ctx.db,
          {
            transactionId: parseShortcodeFor(
              "financialTransaction",
              ambiguousRefundTx.shortcode,
            ),
            priorAllocations: [],
            allocations: [
              {
                purchaseId: parseShortcodeFor("purchase", orderA.shortcode),
                amount: -25,
                confirmsMerchant: true,
              },
            ],
          },
          piActor,
        ),
      ).rejects.toMatchObject({ reason: "MACHINERY_DECISION_NOT_OFFERED" });

      const competingAllocs = await db
        .select()
        .from(financialTransactionAllocation)
        .where(
          and(
            eq(
              financialTransactionAllocation.transactionId,
              ambiguousRefundTx.id,
            ),
            notDeleted(financialTransactionAllocation),
          ),
        );
      expect(competingAllocs).toHaveLength(0);

      // Exactly ONE open NeedsYouQuestion hold exposing both candidates as the next trigger.
      const openQuestions = await db
        .select()
        .from(needsYouQuestion)
        .where(
          and(
            eq(needsYouQuestion.primaryEntityId, ambiguousRefundTx.id),
            eq(needsYouQuestion.status, "open"),
          ),
        );
      expect(openQuestions).toHaveLength(1);
      const candidateSecondaryIds = openQuestions[0]!.actions.map(
        (action) => action.payload.secondaryId,
      );
      expect(candidateSecondaryIds).toEqual(
        expect.arrayContaining([orderA.id, orderB.id]),
      );

      // Case 2: Missing refund authority/evidence (unresolved merchant, no order proof)
      // remains unallocated with zero writes and rejects Pi's proposed allocation.
      const unattributedRefundTx = await seedBankTransaction(ctx.db, {
        accountId: card.id,
        kind: "refund",
        status: "posted",
        amount: -1800n,
        transactionDate: "2026-05-14",
        postedDate: "2026-05-14",
        merchant: "Synthetic Unrecognized Refund Merchant",
        rawDescription: "SYNTHETIC UNRECOGNIZED REFUND CREDIT",
      });
      const unattributedConverge = await convergeFinancialEvidence(
        ctx.db,
        {
          transactionId: parseShortcodeFor(
            "financialTransaction",
            unattributedRefundTx.shortcode,
          ),
        },
        piActor,
      );
      expect(unattributedConverge).toEqual({
        status: "review_required",
        reason: "Waiting for accepted evidence",
      });
      await expect(
        applyFinancialSettlementAllocation(
          ctx.db,
          {
            transactionId: parseShortcodeFor(
              "financialTransaction",
              unattributedRefundTx.shortcode,
            ),
            priorAllocations: [],
            allocations: [
              {
                purchaseId: parseShortcodeFor("purchase", orderA.shortcode),
                amount: -18,
                confirmsMerchant: true,
              },
            ],
          },
          piActor,
        ),
      ).rejects.toMatchObject({ reason: "MACHINERY_DECISION_NOT_OFFERED" });

      const unattributedAllocs = await db
        .select()
        .from(financialTransactionAllocation)
        .where(
          and(
            eq(
              financialTransactionAllocation.transactionId,
              unattributedRefundTx.id,
            ),
            notDeleted(financialTransactionAllocation),
          ),
        );
      expect(unattributedAllocs).toHaveLength(0);

      // Case 3: Locked unmatched-credit policy — when an unmatched refund matches
      // a KNOWN vendor by merchant name alone (exceeding any open refund capacity),
      // reconcilePurchaseOrder MUST hold it unallocated (never fabricating a
      // standalone negative Purchase or Expense).
      const purchasesBeforeUnmatched = await db
        .select({ id: purchase.id })
        .from(purchase)
        .where(notDeleted(purchase));
      const expensesBeforeUnmatched = await db
        .select({ id: expense.id })
        .from(expense)
        .where(notDeleted(expense));
      const knownVendorUnmatchedRefundTx = await seedBankTransaction(ctx.db, {
        accountId: card.id,
        kind: "refund",
        status: "posted",
        amount: -4000n,
        transactionDate: "2026-05-14",
        postedDate: "2026-05-14",
        merchant,
        rawDescription: `${merchant} UNMATCHED REFUND`,
      });
      await expect(
        applyFinancialSettlementAllocation(
          ctx.db,
          {
            transactionId: parseShortcodeFor(
              "financialTransaction",
              knownVendorUnmatchedRefundTx.shortcode,
            ),
            priorAllocations: [],
            allocations: [
              {
                purchaseId: parseShortcodeFor("purchase", orderA.shortcode),
                amount: -40,
                confirmsMerchant: true,
              },
            ],
          },
          piActor,
        ),
      ).rejects.toMatchObject({ reason: "MACHINERY_DECISION_NOT_OFFERED" });
      const rawUnmatchedOutcome = await reconcilePurchaseOrder(
        ctx.db,
        {
          kind: "transaction",
          transactionId: knownVendorUnmatchedRefundTx.id,
        },
        { actor: piActor },
      );
      expect(rawUnmatchedOutcome).toEqual({
        kind: "noop",
        reason: "unmatched_refund_credit",
      });

      // A -$19 credit at the same vendor while both -$25 orders remain open is a
      // plausible partial return on BOTH orders -> held ambiguous (zero writes).
      const partialPlausibleRefundTx = await seedBankTransaction(ctx.db, {
        accountId: card.id,
        kind: "refund",
        status: "posted",
        amount: -1900n,
        transactionDate: "2026-05-14",
        postedDate: "2026-05-14",
        merchant,
        rawDescription: `${merchant} PARTIAL REFUND`,
      });
      const partialAmbiguousOutcome = await reconcilePurchaseOrder(
        ctx.db,
        {
          kind: "transaction",
          transactionId: partialPlausibleRefundTx.id,
        },
        { actor: piActor },
      );
      expect(partialAmbiguousOutcome).toMatchObject({
        kind: "ambiguous",
        candidatePurchaseIds: expect.arrayContaining([orderA.id, orderB.id]),
      });
      const [purchasesAfterUnmatched, expensesAfterUnmatched, unmatchedAllocs] =
        await Promise.all([
          db
            .select({ id: purchase.id })
            .from(purchase)
            .where(notDeleted(purchase)),
          db
            .select({ id: expense.id })
            .from(expense)
            .where(notDeleted(expense)),
          db
            .select()
            .from(financialTransactionAllocation)
            .where(
              and(
                inArray(financialTransactionAllocation.transactionId, [
                  knownVendorUnmatchedRefundTx.id,
                  partialPlausibleRefundTx.id,
                ]),
                notDeleted(financialTransactionAllocation),
              ),
            ),
        ]);
      expect(purchasesAfterUnmatched).toHaveLength(
        purchasesBeforeUnmatched.length,
      );
      expect(expensesAfterUnmatched).toHaveLength(
        expensesBeforeUnmatched.length,
      );
      expect(unmatchedAllocs).toHaveLength(0);
    });
  });

  describe("M7 — Mixed-tender refund ($40 = $15 stored_value + $25 card to different member) + store-credit redemption + overdue Work", () => {
    it.each(["stored_value_first", "card_first"] as const)(
      "closes a 40 USD mixed-tender refund (15 USD stored_value + 25 USD card to Member B) in %s order, redeems 15 USD without double-counting, and preserves original funder + actual recipient",
      async (arrivalOrder) => {
        const db = getDb(ctx.db);
        const merchant = `Synthetic M7 MixedShop ${arrivalOrder}`;

        const { output: memberA, entityId: memberAId } = await createRepoEntity(
          ctx,
          "ledgerParty",
          { name: `Synthetic M7 Member A ${arrivalOrder}`, kind: "member" },
        );
        const { output: memberB, entityId: memberBId } = await createRepoEntity(
          ctx,
          "ledgerParty",
          { name: `Synthetic M7 Member B ${arrivalOrder}`, kind: "member" },
        );
        const { output: vendor, entityId: vendorId } = await createRepoEntity(
          ctx,
          "vendor",
          { name: merchant },
        );
        const { output: vendorAccount, entityId: vendorAccountId } =
          await createRepoEntity(ctx, "vendorAccount", {
            vendorId: vendor.id,
            ledgerPartyId: memberA.id,
          });
        const { entityId: cardAId } = await createRepoEntity(
          ctx,
          "financialAccount",
          {
            name: `Synthetic M7 Card A ${arrivalOrder}`,
            identity: { kind: "credit_card", network: "visa" },
            ledgerPartyId: memberA.id,
            primaryCardholderId: memberA.id,
          },
        );
        const { entityId: cardBId } = await createRepoEntity(
          ctx,
          "financialAccount",
          {
            name: `Synthetic M7 Card B ${arrivalOrder}`,
            identity: { kind: "credit_card", network: "mastercard" },
            ledgerPartyId: memberB.id,
            primaryCardholderId: memberB.id,
          },
        );
        const { entityId: storedValueId } = await createRepoEntity(
          ctx,
          "financialAccount",
          {
            name: `Synthetic M7 Store Credit ${arrivalOrder}`,
            identity: { kind: "stored_value" },
            providerVendorId: vendor.id,
            ledgerPartyId: memberA.id,
          },
        );

        // 1. Original $100.00 Purchase by Member A funded by Member A's card.
        const order1Id = `SYN-M7-ORIG-${arrivalOrder}`;
        const captured1 = await withMoneyLock(ctx.db, async (tx) => {
          const ingested = await ingestRetailerCapture(
            tx,
            ctx.actor,
            memberAId,
            ingestRetailerCaptureInput.parse({
              orders: [
                {
                  vendorId: vendor.id,
                  vendorAccountId: vendorAccount.id,
                  source: { externalKey: `synthetic:${order1Id}:v1` },
                  orderId: order1Id,
                  orderedAt: "2026-06-01",
                  printedGrandTotal: 100,
                  lines: [
                    {
                      title: "Synthetic cookware set",
                      quantity: 1,
                      amount: 100,
                    },
                  ],
                  payments: [{ tender: "card", amount: 100 }],
                },
              ],
            }),
          );
          const item = ingested.items[0]!;
          const settled = await settleCapturedReceipt(tx, ctx.actor, {
            vendorId,
            vendorAccountId,
            ledgerPartyId: memberAId,
            orderId: order1Id,
            externalKey: item.externalKey,
            checksum: item.checksum,
          });
          return { item, settled };
        });
        const purchase1Id = captured1.settled.purchaseId!;
        const purchase1Row = await readPurchaseById(ctx.db, purchase1Id);
        const origChargeTx = await seedBankTransaction(ctx.db, {
          accountId: cardAId,
          kind: "purchase",
          status: "posted",
          amount: 10_000n,
          transactionDate: "2026-06-01",
          postedDate: "2026-06-01",
          merchant,
        });
        await reconcilePurchaseOrder(
          ctx.db,
          { kind: "transaction", transactionId: origChargeTx.id },
          { actor: ctx.actor },
        );

        // 2. Apply $15 stored_value refund leg and $25 Member-B card refund leg in both arrival orders.
        const settleStoredValueLeg = async () => {
          const res = await settleCapturedReceipt(ctx.db, ctx.actor, {
            vendorId,
            vendorAccountId,
            ledgerPartyId: memberAId,
            orderId: order1Id,
            externalKey: captured1.item.externalKey,
            checksum: captured1.item.checksum,
            giftCardRefunds: [
              {
                reference: `SYN-M7-SV-REF-${arrivalOrder}`,
                amount: 15,
                creditedAt: "2026-06-04",
              },
            ],
          });
          expect(res.status).toBe("settled");
          expect(res.refunds[0]).toMatchObject({ status: "created" });
        };

        const settleCardLegToMemberB = async () => {
          const cardRefundTx = await seedBankTransaction(ctx.db, {
            accountId: cardBId,
            kind: "refund",
            status: "posted",
            amount: -2500n,
            transactionDate: "2026-06-06",
            postedDate: "2026-06-06",
            merchant,
            rawDescription: `${merchant} CARD REFUND`,
          });
          // Record the receipt-first refund Expense line for the $25 card credit leg
          // WITHOUT manually setting `bookingTransactionCode` (matching the real
          // production receipt-first path linked via applyFinancialSettlementAllocation).
          await createPurchaseEventRecord(
            ctx.db,
            "expense",
            {
              purchaseId: purchase1Id,
              name: "Synthetic card refund to Member B",
              cost: -2500n,
              date: "2026-06-06",
              costType: "materials",
              trade: "other",
              lineBasis: "item_line",
              lineKind: "principal",
              economicRole: "vendor",
            },
            ctx.actor,
          );
          // Settlement conflict check (settlement-conflicts.ts:271-276): allocating Member B's
          // refund card onto Member A's Purchase requires explicit conflict acknowledgement
          // because settlement_party_conflict does not currently exempt refund credits.
          await expect(
            applyFinancialSettlementAllocation(
              ctx.db,
              {
                transactionId: parseShortcodeFor(
                  "financialTransaction",
                  cardRefundTx.shortcode,
                ),
                priorAllocations: [],
                allocations: [
                  {
                    purchaseId: purchase1Row.id,
                    amount: -25,
                    confirmsMerchant: true,
                  },
                ],
              },
              ctx.actor,
            ),
          ).rejects.toThrow(/belongs to|settlement/i);

          // With explicit acknowledgement, settlement succeeds cleanly.
          const applied = await applyFinancialSettlementAllocation(
            ctx.db,
            {
              transactionId: parseShortcodeFor(
                "financialTransaction",
                cardRefundTx.shortcode,
              ),
              priorAllocations: [],
              allocations: [
                {
                  purchaseId: purchase1Row.id,
                  amount: -25,
                  confirmsMerchant: true,
                },
              ],
              acknowledgeConflicts: {
                note: "Synthetic merchant credited Member B card for Member A order",
              },
            },
            ctx.actor,
          );
          expect(applied.allocations).toHaveLength(1);
          expect(applied.allocations[0]?.amount).toBe(-25);
        };

        if (arrivalOrder === "stored_value_first") {
          await settleStoredValueLeg();
          await settleCardLegToMemberB();
        } else {
          await settleCardLegToMemberB();
          await settleStoredValueLeg();
        }

        // Verify Purchase 1 open refund balance closed to $0 ($100 - $15 - $25 = $60).
        await publishQualityFixtures(ctx.db, "purchase");
        const p1AfterRefunds = await readPurchaseById(ctx.db, purchase1Id);
        expect(p1AfterRefunds).toMatchObject({
          statedTotal: 100,
          expenseTotal: 60,
          reconciliation: "refund_adjusted",
          financialReconciliation: {
            status: "match",
            delta: 0,
            postedRefundTotal: -40,
            postedTotal: 60,
            transactionCount: 3,
          },
        });

        // Verify original funder (Member A card) is preserved AND actual recipient (Member B card) is recorded.
        const p1Allocs = await db
          .select({
            amountMinor: financialTransactionAllocation.amountMinor,
            accountId: financialTransaction.accountId,
            kind: financialTransaction.kind,
            accountOwnerId: financialAccount.ledgerPartyId,
          })
          .from(financialTransactionAllocation)
          .innerJoin(
            financialTransaction,
            eq(
              financialTransaction.id,
              financialTransactionAllocation.transactionId,
            ),
          )
          .innerJoin(
            financialAccount,
            eq(financialAccount.id, financialTransaction.accountId),
          )
          .where(
            and(
              eq(financialTransactionAllocation.purchaseId, purchase1Id),
              notDeleted(financialTransactionAllocation),
              notDeleted(financialTransaction),
            ),
          );
        expect(p1Allocs).toHaveLength(3);
        expect(p1Allocs).toEqual(
          expect.arrayContaining([
            {
              amountMinor: 10_000n,
              accountId: cardAId,
              kind: "purchase",
              accountOwnerId: memberAId,
            },
            {
              amountMinor: -1500n,
              accountId: storedValueId,
              kind: "refund",
              accountOwnerId: memberAId,
            },
            {
              amountMinor: -2500n,
              accountId: cardBId,
              kind: "refund",
              accountOwnerId: memberBId,
            },
          ]),
        );

        // Calendar readback check: original stays gross $100, stored-value refund
        // renders as -$15 on Jun 4, and card refund renders as -$25 on Jun 6 in both arrival orders.
        const p1Calendar = await loadPurchaseSpending(ctx.db, {
          startDate: "2026-06-01",
          endDateExclusive: "2026-06-10",
        });
        expect(
          p1Calendar.find((e) => e.occurrence === "original"),
        ).toMatchObject({
          date: "2026-06-01",
          amount: 100,
          ledgerAmount: 100,
        });
        expect(
          p1Calendar.find(
            (e) => e.occurrence === "refund" && e.date === "2026-06-04",
          ),
        ).toMatchObject({
          amount: -15,
          ledgerAmount: -15,
        });
        expect(
          p1Calendar.find(
            (e) => e.occurrence === "refund" && e.date === "2026-06-06",
          ),
        ).toMatchObject({
          amount: -25,
          ledgerAmount: -25,
        });

        // 3. Later $15.00 store-credit redemption on a NEW Purchase (2026-06-15).
        const order2Id = `SYN-M7-REDEEM-${arrivalOrder}`;
        const redeemed = await withMoneyLock(ctx.db, async (tx) => {
          const ingested = await ingestRetailerCapture(
            tx,
            ctx.actor,
            memberAId,
            ingestRetailerCaptureInput.parse({
              orders: [
                {
                  vendorId: vendor.id,
                  vendorAccountId: vendorAccount.id,
                  source: { externalKey: `synthetic:${order2Id}:v1` },
                  orderId: order2Id,
                  orderedAt: "2026-06-15",
                  printedGrandTotal: 15,
                  lines: [
                    {
                      title: "Synthetic kitchen timer",
                      quantity: 1,
                      amount: 15,
                    },
                  ],
                  payments: [{ tender: "stored_value", amount: 15 }],
                },
              ],
            }),
          );
          const item = ingested.items[0]!;
          return settleCapturedReceipt(tx, ctx.actor, {
            vendorId,
            vendorAccountId,
            ledgerPartyId: memberAId,
            orderId: order2Id,
            externalKey: item.externalKey,
            checksum: item.checksum,
            giftCardApplied: 15,
          });
        });
        expect(redeemed.status).toBe("settled");
        expect(redeemed.giftCard).toMatchObject({ status: "created" });

        // Stored-value account net movement is $0 (-$15 refund credit + $15 redemption debit).
        const svMovements = await db
          .select()
          .from(financialTransaction)
          .where(
            and(
              eq(financialTransaction.accountId, storedValueId),
              notDeleted(financialTransaction),
            ),
          );
        expect(svMovements).toHaveLength(2);
        const svNetMinor = svMovements.reduce(
          (sum, row) => sum + row.amount,
          0n,
        );
        expect(svNetMinor).toBe(0n);

        // The refund sits on order 1 and the redemption on order 2.
        const svAllocations = await db
          .select({
            purchaseId: financialTransactionAllocation.purchaseId,
            amount: financialTransactionAllocation.amountMinor,
          })
          .from(financialTransactionAllocation)
          .where(
            and(
              inArray(
                financialTransactionAllocation.transactionId,
                svMovements.map((row) => row.id),
              ),
              notDeleted(financialTransactionAllocation),
            ),
          );
        expect(svAllocations).toHaveLength(2);
        expect(svAllocations).toEqual(
          expect.arrayContaining([
            { purchaseId: purchase1Id, amount: -1500n },
            { purchaseId: redeemed.purchaseId, amount: 1500n },
          ]),
        );
        expect(svMovements.map((row) => row.kind).sort()).toEqual([
          "purchase",
          "refund",
        ]);

        // Monthly & contribution readbacks: redemption is NOT double-counted as a second refund!
        // Purchase 1 net = $60 ($100 - $40), Purchase 2 = $15 -> combined net = $75.
        const monthly = await expenseMonthlySummary(ctx.db, {
          dateFrom: "2026-06-01",
          dateTo: "2026-06-30",
        });
        expect(monthly).toEqual([
          expect.objectContaining({
            month: "2026-06",
            actual: 115,
            credits: 40,
            net: 75,
          }),
        ]);
        const ledger = await householdContributionLedger(ctx.db, {
          since: "2026-06-01",
          asOf: "2026-06-30",
        });
        expect(ledger.checks.expenseTotal).toBe(75);
        expect(ledger.checks.fundedTotal).toBe(75);
        expect(ledger.unattributed.funding).toBe(0);
        // Actual refund recipient attribution: Member A retains original $100 outlay
        // ($100 card - $15 stored-value credit + $15 store-credit redemption = $100),
        // while Member B receives -$25 for the card refund posted to Member B's card.
        expect(
          ledger.parties.find((p) => p.party.id === memberA.id)
            ?.initiallyOutlaid,
        ).toBe(100);
        expect(
          ledger.parties.find((p) => p.party.id === memberB.id)
            ?.initiallyOutlaid ?? 0,
        ).toBe(-25);
      },
    );

    it("holds an ambiguous two-recipient unlinked refund in unattributed funding instead of attributing it back to the original funder", async () => {
      const merchant = "Synthetic M7 Ambiguous Recipient Co";
      const { output: memberA, entityId: memberAId } = await createRepoEntity(
        ctx,
        "ledgerParty",
        { name: "Synthetic M7 Amb Member A", kind: "member" },
      );
      const { output: memberB } = await createRepoEntity(ctx, "ledgerParty", {
        name: "Synthetic M7 Amb Member B",
        kind: "member",
      });
      const { entityId: vendorId } = await createRepoEntity(ctx, "vendor", {
        name: merchant,
      });
      const { entityId: cardAId } = await createRepoEntity(
        ctx,
        "financialAccount",
        {
          name: "Synthetic M7 Amb Card A",
          identity: { kind: "credit_card", network: "visa" },
          ledgerPartyId: memberA.id,
          primaryCardholderId: memberA.id,
        },
      );
      const { entityId: cardBId } = await createRepoEntity(
        ctx,
        "financialAccount",
        {
          name: "Synthetic M7 Amb Card B",
          identity: { kind: "credit_card", network: "mastercard" },
          ledgerPartyId: memberB.id,
          primaryCardholderId: memberB.id,
        },
      );

      // Original $100 Purchase funded by Member A, with an unbooked -$40 refund
      // Expense settled across TWO unclaimed refund legs (-$15 to Member A and -$25 to Member B).
      const ambPurchase = await createPurchaseEventRecord(
        ctx.db,
        "purchase",
        {
          vendorId,
          purchaserOverrideId: memberAId,
          orderId: "SYN-M7-AMB-01",
          date: "2026-06-20",
          statedTotal: 10_000n,
        },
        ctx.actor,
      );
      await createPurchaseEventRecord(
        ctx.db,
        "expense",
        {
          purchaseId: ambPurchase.id,
          name: "Synthetic table",
          cost: 10_000n,
          date: "2026-06-20",
          costType: "materials",
          trade: "other",
          lineBasis: "item_line",
          lineKind: "principal",
          economicRole: "vendor",
        },
        ctx.actor,
      );
      await createPurchaseEventRecord(
        ctx.db,
        "expense",
        {
          purchaseId: ambPurchase.id,
          name: "Synthetic ambiguous refund",
          cost: -4000n,
          date: "2026-06-22",
          costType: "materials",
          trade: "other",
          lineBasis: "item_line",
          lineKind: "principal",
          economicRole: "vendor",
        },
        ctx.actor,
      );
      const origTx = await seedBankTransaction(ctx.db, {
        accountId: cardAId,
        kind: "purchase",
        status: "posted",
        amount: 10_000n,
        transactionDate: "2026-06-20",
        postedDate: "2026-06-20",
        merchant,
      });
      await reconcilePurchaseOrder(
        ctx.db,
        { kind: "transaction", transactionId: origTx.id },
        { actor: ctx.actor },
      );
      const legATx = await seedBankTransaction(ctx.db, {
        accountId: cardAId,
        kind: "refund",
        status: "posted",
        amount: -1500n,
        transactionDate: "2026-06-22",
        postedDate: "2026-06-22",
        merchant,
      });
      const legBTx = await seedBankTransaction(ctx.db, {
        accountId: cardBId,
        kind: "refund",
        status: "posted",
        amount: -2500n,
        transactionDate: "2026-06-23",
        postedDate: "2026-06-23",
        merchant,
      });
      await applyFinancialSettlementAllocation(
        ctx.db,
        {
          transactionId: parseShortcodeFor(
            "financialTransaction",
            legATx.shortcode,
          ),
          priorAllocations: [],
          allocations: [
            {
              purchaseId: parseShortcodeFor("purchase", ambPurchase.shortcode),
              amount: -15,
              confirmsMerchant: true,
            },
          ],
        },
        ctx.actor,
      );
      await applyFinancialSettlementAllocation(
        ctx.db,
        {
          transactionId: parseShortcodeFor(
            "financialTransaction",
            legBTx.shortcode,
          ),
          priorAllocations: [],
          allocations: [
            {
              purchaseId: parseShortcodeFor("purchase", ambPurchase.shortcode),
              amount: -25,
              confirmsMerchant: true,
            },
          ],
          acknowledgeConflicts: {
            note: "Synthetic ambiguous second recipient refund leg",
          },
        },
        ctx.actor,
      );

      const ledger = await householdContributionLedger(ctx.db, {
        since: "2026-06-20",
        asOf: "2026-06-25",
      });
      // Original $100 stays attributed to Member A; the ambiguous -$40 unlinked
      // refund across 2 recipients is held in unattributed.funding (never silently
      // attributed back to Member A).
      expect(
        ledger.parties.find((p) => p.party.id === memberA.id)?.initiallyOutlaid,
      ).toBe(100);
      expect(
        ledger.parties.find((p) => p.party.id === memberB.id)
          ?.initiallyOutlaid ?? 0,
      ).toBe(0);
      expect(ledger.unattributed.funding).toBe(-40);
      expect(ledger.checks.expenseTotal).toBe(60);

      // Conservation check (Item 4): one $25 refund allocation to Member B + TWO
      // unbooked refund lines (-$25 and -$15) -> -$25 funded by Member B, -$15
      // stays in unattributed.funding (never reusing Member B's $25 allocation!).
      const conservationPurchase = await createPurchaseEventRecord(
        ctx.db,
        "purchase",
        {
          vendorId,
          purchaserOverrideId: memberAId,
          orderId: "SYN-M7-CONSERVE-01",
          date: "2026-06-26",
          statedTotal: 10_000n,
        },
        ctx.actor,
      );
      await createPurchaseEventRecord(
        ctx.db,
        "expense",
        {
          purchaseId: conservationPurchase.id,
          name: "Synthetic chair",
          cost: 10_000n,
          date: "2026-06-26",
          costType: "materials",
          trade: "other",
          lineBasis: "item_line",
          lineKind: "principal",
          economicRole: "vendor",
        },
        ctx.actor,
      );
      const consBackedRefund = await createPurchaseEventRecord(
        ctx.db,
        "expense",
        {
          purchaseId: conservationPurchase.id,
          name: "Synthetic backed -$25 refund",
          cost: -2500n,
          date: "2026-06-27",
          costType: "materials",
          trade: "other",
          lineBasis: "item_line",
          lineKind: "principal",
          economicRole: "vendor",
        },
        ctx.actor,
      );
      await createPurchaseEventRecord(
        ctx.db,
        "expense",
        {
          purchaseId: conservationPurchase.id,
          name: "Synthetic unbacked -$15 refund",
          cost: -1500n,
          date: "2026-06-28",
          costType: "materials",
          trade: "other",
          lineBasis: "item_line",
          lineKind: "principal",
          economicRole: "vendor",
        },
        ctx.actor,
      );
      const consOrigTx = await seedBankTransaction(ctx.db, {
        accountId: cardAId,
        kind: "purchase",
        status: "posted",
        amount: 10_000n,
        transactionDate: "2026-06-26",
        postedDate: "2026-06-26",
        merchant,
      });
      await reconcilePurchaseOrder(
        ctx.db,
        { kind: "transaction", transactionId: consOrigTx.id },
        { actor: ctx.actor },
      );
      const consRefundBTx = await seedBankTransaction(ctx.db, {
        accountId: cardBId,
        kind: "refund",
        status: "posted",
        amount: -2500n,
        transactionDate: "2026-06-27",
        postedDate: "2026-06-27",
        merchant,
      });
      await applyFinancialSettlementAllocation(
        ctx.db,
        {
          transactionId: parseShortcodeFor(
            "financialTransaction",
            consRefundBTx.shortcode,
          ),
          priorAllocations: [],
          allocations: [
            {
              purchaseId: parseShortcodeFor(
                "purchase",
                conservationPurchase.shortcode,
              ),
              amount: -25,
              confirmsMerchant: true,
            },
          ],
          acknowledgeConflicts: {
            note: "Synthetic single -$25 refund to Member B",
          },
        },
        ctx.actor,
      );

      const consLedger = await householdContributionLedger(ctx.db, {
        since: "2026-06-26",
        asOf: "2026-06-29",
      });
      expect(
        consLedger.parties.find((p) => p.party.id === memberA.id)
          ?.initiallyOutlaid,
      ).toBe(100);
      expect(
        consLedger.parties.find((p) => p.party.id === memberB.id)
          ?.initiallyOutlaid,
      ).toBe(-25);
      expect(consLedger.unattributed.funding).toBe(-15);
      expect(consLedger.checks.expenseTotal).toBe(60);

      // Explicitly booking the -$25 refund line (so zero unclaimed refund
      // allocations remain) must NOT cause the unbacked -$15 line to fall
      // back onto Member A's original gross_cents.
      await getDb(ctx.db)
        .update(expense)
        .set({ bookingTransactionCode: consRefundBTx.shortcode })
        .where(eq(expense.id, consBackedRefund.id));

      const bookedConsLedger = await householdContributionLedger(ctx.db, {
        since: "2026-06-26",
        asOf: "2026-06-29",
      });
      expect(
        bookedConsLedger.parties.find((p) => p.party.id === memberA.id)
          ?.initiallyOutlaid,
      ).toBe(100);
      expect(
        bookedConsLedger.parties.find((p) => p.party.id === memberB.id)
          ?.initiallyOutlaid,
      ).toBe(-25);
      expect(bookedConsLedger.unattributed.funding).toBe(-15);
      expect(bookedConsLedger.checks.expenseTotal).toBe(60);
    });

    it("surfaces an overdue unposted refund leg in the Work queue and clears it once the refund posts", async () => {
      const merchant = "Synthetic M7 Overdue Refund Co";
      const { output: memberA, entityId: memberAId } = await createRepoEntity(
        ctx,
        "ledgerParty",
        { name: "Synthetic M7 Work Member", kind: "member" },
      );
      const { output: vendor, entityId: vendorId } = await createRepoEntity(
        ctx,
        "vendor",
        { name: merchant },
      );
      const { output: vendorAccount, entityId: vendorAccountId } =
        await createRepoEntity(ctx, "vendorAccount", {
          vendorId: vendor.id,
          ledgerPartyId: memberA.id,
        });
      const { entityId: cardAId } = await createRepoEntity(
        ctx,
        "financialAccount",
        {
          name: "Synthetic M7 Work Card",
          identity: { kind: "credit_card", network: "visa" },
          ledgerPartyId: memberA.id,
          primaryCardholderId: memberA.id,
        },
      );
      await createRepoEntity(ctx, "financialAccount", {
        name: "Synthetic M7 Work Store Credit",
        identity: { kind: "stored_value" },
        providerVendorId: vendor.id,
        ledgerPartyId: memberA.id,
      });

      // Original Jan 10 $100.00 Purchase settled by Jan 10 $100.00 card charge.
      const orderId = "SYN-M7-OVERDUE-1";
      const captured = await withMoneyLock(ctx.db, async (tx) => {
        const ingested = await ingestRetailerCapture(
          tx,
          ctx.actor,
          memberAId,
          ingestRetailerCaptureInput.parse({
            orders: [
              {
                vendorId: vendor.id,
                vendorAccountId: vendorAccount.id,
                source: { externalKey: `synthetic:${orderId}:v1` },
                orderId,
                orderedAt: "2026-01-10",
                printedGrandTotal: 100,
                lines: [{ title: "Synthetic mixer", quantity: 1, amount: 100 }],
                payments: [{ tender: "card", amount: 100 }],
              },
            ],
          }),
        );
        const item = ingested.items[0]!;
        const settled = await settleCapturedReceipt(tx, ctx.actor, {
          vendorId,
          vendorAccountId,
          ledgerPartyId: memberAId,
          orderId,
          externalKey: item.externalKey,
          checksum: item.checksum,
          giftCardRefunds: [
            {
              reference: "SYN-M7-OVERDUE-SV-15",
              amount: 15,
              creditedAt: "2026-01-12",
            },
          ],
        });
        return settled;
      });
      const purchaseId = captured.purchaseId!;
      const purchaseRow = await readPurchaseById(ctx.db, purchaseId);
      const origCharge = await seedBankTransaction(ctx.db, {
        accountId: cardAId,
        kind: "purchase",
        status: "posted",
        amount: 10_000n,
        transactionDate: "2026-01-10",
        postedDate: "2026-01-10",
        merchant,
      });
      await reconcilePurchaseOrder(
        ctx.db,
        { kind: "transaction", transactionId: origCharge.id },
        { actor: ctx.actor },
      );

      // Promised $25 card refund leg is overdue and still unposted (Jan 14 refund line, no bank posting).
      await createPurchaseEventRecord(
        ctx.db,
        "expense",
        {
          purchaseId,
          name: "Synthetic promised $25 card refund (unposted)",
          cost: -2500n,
          date: "2026-01-14",
          costType: "materials",
          trade: "other",
          lineBasis: "item_line",
          lineKind: "principal",
          economicRole: "vendor",
        },
        ctx.actor,
      );

      await publishQualityFixtures(ctx.db, "purchase");
      const openWork = await readMemberRecordChecks(
        ctx.db,
        memberAId,
        purchaseRow.id,
      );
      expect(openWork.checks).toEqual(
        expect.arrayContaining(["settlement_mismatch", "paperwork_mismatch"]),
      );

      // Once the overdue $25 card refund posts and settles, both Work checks clear cleanly.
      const postedRefund = await seedBankTransaction(ctx.db, {
        accountId: cardAId,
        kind: "refund",
        status: "posted",
        amount: -2500n,
        transactionDate: "2026-01-20",
        postedDate: "2026-01-20",
        merchant,
      });
      const booked = await commitFinancialBooking(
        ctx.db,
        await previewFinancialBooking(
          ctx.db,
          financialBookingInput.parse({
            transactionId: postedRefund.shortcode,
            purchaseId: purchaseRow.id,
          }),
        ),
        ctx.actor,
      );
      expect(booked.expenseId).toBeNull();

      await publishQualityFixtures(ctx.db, "purchase");
      const clearedWork = await readMemberRecordChecks(
        ctx.db,
        memberAId,
        purchaseRow.id,
      );
      expect(clearedWork.checks).not.toContain("settlement_mismatch");
      expect(clearedWork.checks).not.toContain("paperwork_mismatch");
    });
  });

  describe("M8 — Estimated (future: true) lines, deliberate member overrides & receiptless standalone card spend", () => {
    it("counts future: true estimated lines toward committed spend only, requires verified bank proof to auto-finalize in place under stable lineage, and protects creation-time decisions and financial overrides", async () => {
      const db = getDb(ctx.db);
      const merchant = "Synthetic M8 Estimate Grocer";
      const orderDate = "2026-07-10";

      const member = await insertFieldsFixture(ctx.db, "ledgerParty", {
        name: "Synthetic M8 Future Member",
        kind: "member",
        userId: ctx.actor.userId,
      });
      const vendor = await insertFieldsFixture(ctx.db, "vendor", {
        name: merchant,
      });
      const card = await insertFieldsFixture(ctx.db, "financialAccount", {
        name: "Synthetic M8 Future Card",
        identity: { kind: "credit_card", network: "visa" },
        ledgerPartyId: member.id,
        primaryCardholderId: member.id,
        cardNumbers: [
          {
            last4: "8801",
            kind: "primary",
            note: null,
            validFrom: null,
            validTo: null,
          },
        ],
      });
      const customCategory = await insertFieldsFixture(
        ctx.db,
        "spendingCategory",
        { name: "Synthetic Future Estimate Override" },
      );

      const estPurchase = await createPurchaseEventRecord(
        ctx.db,
        "purchase",
        {
          vendorId: vendor.id,
          purchaserOverrideId: member.id,
          orderId: "SYN-M8-FUTURE-01",
          date: orderDate,
          statedTotal: 5000n,
        },
        ctx.actor,
      );
      // Creation-time household metadata (spendingCategoryId + notes + ExpenseAttribution)
      // on estLine1 — NO subsequent updateExpense call!
      const estLine1 = await createPurchaseEventRecord(
        ctx.db,
        "expense",
        {
          purchaseId: estPurchase.id,
          name: "Synthetic produce estimate",
          cost: 3500n,
          date: orderDate,
          costType: "materials",
          trade: "other",
          lineBasis: "item_line",
          lineKind: "principal",
          economicRole: "vendor",
          spendingCategoryId: customCategory.id,
          notes: "Keep creation-time estimate note",
          future: true,
        },
        ctx.actor,
      );
      await db.insert(expenseAttribution).values({
        expenseId: estLine1.id,
        role: "beneficiary",
        ledgerPartyId: member.id,
        weight: 100,
      });
      const estLine2 = await createPurchaseEventRecord(
        ctx.db,
        "expense",
        {
          purchaseId: estPurchase.id,
          name: "Synthetic bakery estimate",
          cost: 1500n,
          date: orderDate,
          costType: "materials",
          trade: "other",
          lineBasis: "item_line",
          lineKind: "principal",
          economicRole: "vendor",
          future: true,
        },
        ctx.actor,
      );

      // Before finalization: committed = $50, actual = $0, Calendar ledgerAmount = $0.
      const [monthlyBefore, summaryBefore, calendarBefore] = await Promise.all([
        expenseMonthlySummary(ctx.db, {
          dateFrom: "2026-07-01",
          dateTo: "2026-07-31",
        }),
        expenseSpendSummary(ctx.db, {
          dateFrom: "2026-07-01",
          dateTo: "2026-07-31",
        }),
        loadPurchaseSpending(ctx.db, {
          startDate: "2026-07-01",
          endDateExclusive: "2026-08-01",
        }),
      ]);
      expect(monthlyBefore).toEqual([
        expect.objectContaining({
          month: "2026-07",
          actual: 0,
          committed: 50,
          credits: 0,
          net: 50,
          count: 2,
        }),
      ]);
      expect(summaryBefore).toMatchObject({
        actual: 0,
        committed: 50,
        credits: 0,
        net: 50,
        actualCount: 0,
        plannedCount: 2,
      });
      expect(calendarBefore).toHaveLength(1);
      expect(calendarBefore[0]).toMatchObject({
        occurrence: "original",
        ledgerAmount: 0,
        lines: [],
      });

      // (a) Unproved confirmation with `payments: []` and NO posted bank charge MUST NOT
      // auto-finalize provisional `future: true` lines.
      const unprovedObs = await saveOrderObservation({
        vendorId: vendor.id,
        ledgerPartyId: member.id,
        orderKey: "SYN-M8-FUTURE-01",
        purchaseId: null,
        sourceKind: "mail_message",
        sourceExternalKey: "synthetic:m8-future-unproved",
        checksumSeed: "m8-future-unproved",
        candidate: {
          orderId: "SYN-M8-FUTURE-01",
          merchant,
          orderedAt: orderDate,
          currency: "USD",
          printedGrandTotal: 52,
          lines: [
            {
              title: "Synthetic produce estimate",
              amount: 37,
              lineKind: "principal",
            },
            {
              title: "Synthetic bakery estimate",
              amount: 15,
              lineKind: "principal",
            },
          ],
          payments: [],
        },
      });
      const [unprovedOutcome] = await settleOrderEvidence(
        ctx.db,
        [unprovedObs],
        { actor: ctx.actor },
      );
      expect(unprovedOutcome?.result.kind).toBe("conflict");

      // (a2 / Item 5a) A PENDING bank transaction MUST NOT qualify as verified
      // final proof for `future: true` finalization, even when payment details match.
      const pendingBankTx = await seedBankTransaction(ctx.db, {
        accountId: card.id,
        kind: "purchase",
        status: "pending",
        amount: 5200n,
        transactionDate: orderDate,
        postedDate: null,
        merchant,
      });
      const finalObs = await saveOrderObservation({
        vendorId: vendor.id,
        ledgerPartyId: member.id,
        orderKey: "SYN-M8-FUTURE-01",
        purchaseId: null,
        sourceKind: "mail_message",
        sourceExternalKey: "synthetic:m8-future-final",
        checksumSeed: "m8-future-final",
        candidate: {
          orderId: "SYN-M8-FUTURE-01",
          merchant,
          orderedAt: orderDate,
          currency: "USD",
          printedGrandTotal: 52,
          lines: [
            {
              title: "Synthetic produce estimate",
              amount: 37,
              lineKind: "principal",
            },
            {
              title: "Synthetic bakery estimate",
              amount: 15,
              lineKind: "principal",
            },
          ],
          payments: [
            {
              amount: 52,
              tender: "card",
              cardLastFour: "8801",
              chargedAt: `${orderDate}T14:00:00.000Z`,
            },
          ],
        },
      });
      const [pendingOutcome] = await settleOrderEvidence(ctx.db, [finalObs], {
        actor: ctx.actor,
      });
      expect(pendingOutcome?.result.kind).toBe("conflict");
      const stillFuture = await db
        .select()
        .from(expense)
        .where(
          and(eq(expense.purchaseId, estPurchase.id), notDeleted(expense)),
        );
      expect(
        stillFuture
          .map(({ id, future }) => ({ id, future }))
          .sort((a, b) => a.id.localeCompare(b.id)),
      ).toEqual(
        [estLine1.id, estLine2.id].sort().map((id) => ({ id, future: true })),
      );

      // (b / Item 5b) Once that bank charge posts (transitioning pending -> posted),
      // retrying the SAME previously linked `finalObs` auto-finalizes the `future: true`
      // lines IN PLACE, commits the $52 allocation atomically, and preserves
      // creation-time category/notes/ExpenseAttribution.
      await db
        .update(financialTransaction)
        .set({ status: "posted", postedDate: "2026-07-11" })
        .where(eq(financialTransaction.id, pendingBankTx.id));
      const [reloadedFinalObs] = await db
        .select()
        .from(sourceOrderObservation)
        .where(eq(sourceOrderObservation.id, finalObs.id));
      expect(reloadedFinalObs?.purchaseId).toBe(estPurchase.id);
      const [reconcileOutcome] = await settleOrderEvidence(
        ctx.db,
        [reloadedFinalObs!],
        { actor: ctx.actor },
      );
      expect(reconcileOutcome?.status).toBe("settled");
      expect(reconcileOutcome?.result).toMatchObject({
        kind: "noop",
        reason: "estimated_lines_finalized",
        purchaseId: estPurchase.id,
      });

      const [finalizedRows, finalizedAllocs, preservedAttrs] =
        await Promise.all([
          db
            .select()
            .from(expense)
            .where(
              and(eq(expense.purchaseId, estPurchase.id), notDeleted(expense)),
            ),
          db
            .select()
            .from(financialTransactionAllocation)
            .where(
              and(
                eq(
                  financialTransactionAllocation.transactionId,
                  pendingBankTx.id,
                ),
                notDeleted(financialTransactionAllocation),
              ),
            ),
          db
            .select()
            .from(expenseAttribution)
            .where(
              and(
                eq(expenseAttribution.expenseId, estLine1.id),
                notDeleted(expenseAttribution),
              ),
            ),
        ]);
      expect(finalizedRows.map((r) => r.id).sort()).toEqual(
        [estLine1.id, estLine2.id].sort(),
      );
      expect(finalizedRows.find((r) => r.id === estLine1.id)).toMatchObject({
        cost: 3700n,
        future: false,
        spendingCategoryId: customCategory.id,
        notes: "Keep creation-time estimate note",
      });
      expect(finalizedRows.find((r) => r.id === estLine2.id)).toMatchObject({
        cost: 1500n,
        future: false,
      });
      expect(finalizedAllocs).toHaveLength(1);
      expect(finalizedAllocs[0]).toMatchObject({
        purchaseId: estPurchase.id,
        amountMinor: 5200n,
      });
      expect(preservedAttrs).toHaveLength(1);
      expect(preservedAttrs[0]).toMatchObject({
        role: "beneficiary",
        ledgerPartyId: member.id,
        weight: 100,
      });

      // Replay is idempotent with zero duplicate lines.
      const [replayOutcome] = await settleOrderEvidence(ctx.db, [finalObs], {
        actor: ctx.actor,
      });
      expect(replayOutcome?.status).toBe("settled");
      const afterReplayRows = await db
        .select()
        .from(expense)
        .where(
          and(eq(expense.purchaseId, estPurchase.id), notDeleted(expense)),
        );
      expect(afterReplayRows).toHaveLength(2);

      const [summaryAfter, calendarAfter] = await Promise.all([
        expenseSpendSummary(ctx.db, {
          dateFrom: "2026-07-01",
          dateTo: "2026-07-31",
        }),
        loadPurchaseSpending(ctx.db, {
          startDate: "2026-07-01",
          endDateExclusive: "2026-08-01",
        }),
      ]);
      expect(summaryAfter).toMatchObject({
        actual: 52,
        committed: 0,
        credits: 0,
        net: 52,
        actualCount: 2,
        plannedCount: 0,
      });
      expect(calendarAfter[0]).toMatchObject({
        occurrence: "original",
        ledgerAmount: 52,
      });

      // (c / Item 5c) A `future: true` line carrying creation-time metadata/attributions
      // WITH a prior same-source observation MUST refuse silent soft-deletion when a
      // substitution arrives AND MUST NOT fall through to `tryHandleBankProvenOrderRevision`
      // (which would insert a duplicate actual line alongside the protected future line!).
      const subPurchase = await createPurchaseEventRecord(
        ctx.db,
        "purchase",
        {
          vendorId: vendor.id,
          purchaserOverrideId: member.id,
          orderId: "SYN-M8-FUTURE-SUB",
          date: "2026-07-11",
          statedTotal: 3000n,
        },
        ctx.actor,
      );
      await saveOrderObservation({
        vendorId: vendor.id,
        ledgerPartyId: member.id,
        orderKey: "SYN-M8-FUTURE-SUB",
        purchaseId: subPurchase.id,
        sourceKind: "mail_message",
        sourceExternalKey: "synthetic:m8-future-sub-initial-est",
        checksumSeed: "m8-future-sub-initial-est",
        candidate: {
          orderId: "SYN-M8-FUTURE-SUB",
          merchant,
          orderedAt: "2026-07-11",
          currency: "USD",
          printedGrandTotal: 30,
          lines: [
            {
              title: "Synthetic gala apples estimate",
              amount: 30,
              lineKind: "principal",
            },
          ],
          payments: [],
        },
      });
      const subProtectedLine = await createPurchaseEventRecord(
        ctx.db,
        "expense",
        {
          purchaseId: subPurchase.id,
          name: "Synthetic gala apples estimate",
          cost: 3000n,
          date: "2026-07-11",
          costType: "materials",
          trade: "other",
          lineBasis: "item_line",
          lineKind: "principal",
          economicRole: "vendor",
          spendingCategoryId: customCategory.id,
          notes: "Creation-time household choice",
          future: true,
        },
        ctx.actor,
      );
      await db.insert(expenseAttribution).values({
        expenseId: subProtectedLine.id,
        role: "beneficiary",
        ledgerPartyId: member.id,
        weight: 100,
      });
      await seedBankTransaction(ctx.db, {
        accountId: card.id,
        kind: "purchase",
        status: "posted",
        amount: 3100n,
        transactionDate: "2026-07-11",
        postedDate: "2026-07-12",
        merchant,
      });
      const subFinalObs = await saveOrderObservation({
        vendorId: vendor.id,
        ledgerPartyId: member.id,
        orderKey: "SYN-M8-FUTURE-SUB",
        purchaseId: null,
        sourceKind: "mail_message",
        sourceExternalKey: "synthetic:m8-future-sub-final",
        checksumSeed: "m8-future-sub-final",
        candidate: {
          orderId: "SYN-M8-FUTURE-SUB",
          merchant,
          orderedAt: "2026-07-11",
          currency: "USD",
          printedGrandTotal: 31,
          lines: [
            {
              title: "Synthetic honeycrisp substitution",
              amount: 31,
              lineKind: "principal",
            },
          ],
          payments: [
            {
              amount: 31,
              tender: "card",
              cardLastFour: "8801",
              chargedAt: "2026-07-11T14:00:00.000Z",
            },
          ],
        },
      });
      const [subOutcome] = await settleOrderEvidence(ctx.db, [subFinalObs], {
        actor: ctx.actor,
      });
      expect(subOutcome?.result.kind).toBe("conflict");
      const allSubLines = await db
        .select()
        .from(expense)
        .where(
          and(eq(expense.purchaseId, subPurchase.id), notDeleted(expense)),
        );
      // Zero duplicate actual lines inserted alongside the protected future estimate!
      expect(allSubLines).toHaveLength(1);
      expect(allSubLines[0]).toMatchObject({
        id: subProtectedLine.id,
        cost: 3000n,
        future: true,
        spendingCategoryId: customCategory.id,
        notes: "Creation-time household choice",
      });

      // (d) Explicit member financial (cost) override on a future: true estimated line
      // MUST surface a conflict even with matching bank proof.
      const strictFuturePurchase = await createPurchaseEventRecord(
        ctx.db,
        "purchase",
        {
          vendorId: vendor.id,
          purchaserOverrideId: member.id,
          orderId: "SYN-M8-FUTURE-STRICT",
          date: "2026-07-11",
          statedTotal: 4000n,
        },
        ctx.actor,
      );
      const strictFutureLine = await createPurchaseEventRecord(
        ctx.db,
        "expense",
        {
          purchaseId: strictFuturePurchase.id,
          name: "Synthetic fish estimate",
          cost: 4000n,
          date: "2026-07-11",
          costType: "materials",
          trade: "other",
          lineBasis: "item_line",
          lineKind: "principal",
          economicRole: "vendor",
          future: true,
        },
        ctx.actor,
      );
      await updateExpense(
        ctx.db,
        parseShortcodeFor("expense", strictFutureLine.shortcode),
        { cost: 38 },
        ctx.actor,
      );
      await seedBankTransaction(ctx.db, {
        accountId: card.id,
        kind: "purchase",
        status: "posted",
        amount: 4300n,
        transactionDate: "2026-07-11",
        postedDate: "2026-07-12",
        merchant,
      });
      const strictFinalObs = await saveOrderObservation({
        vendorId: vendor.id,
        ledgerPartyId: member.id,
        orderKey: "SYN-M8-FUTURE-STRICT",
        purchaseId: null,
        sourceKind: "mail_message",
        sourceExternalKey: "synthetic:m8-future-strict-final",
        checksumSeed: "m8-future-strict-final",
        candidate: {
          orderId: "SYN-M8-FUTURE-STRICT",
          merchant,
          orderedAt: "2026-07-11",
          currency: "USD",
          printedGrandTotal: 43,
          lines: [
            {
              title: "Synthetic fish estimate",
              amount: 43,
              lineKind: "principal",
            },
          ],
          payments: [
            {
              amount: 43,
              tender: "card",
              cardLastFour: "8801",
              chargedAt: "2026-07-11T14:00:00.000Z",
            },
          ],
        },
      });
      const [strictOutcome] = await settleOrderEvidence(
        ctx.db,
        [strictFinalObs],
        { actor: ctx.actor },
      );
      expect(strictOutcome?.result.kind).toBe("conflict");
      const [protectedFutureLine] = await db
        .select()
        .from(expense)
        .where(eq(expense.id, strictFutureLine.id));
      expect(protectedFutureLine?.cost).toBe(3800n);
      expect(protectedFutureLine?.future).toBe(true);
    });

    it("preserves deliberate member metadata Decision overrides under stable lineage on final receipt revision AND surfaces conflict on explicit financial overrides", async () => {
      const db = getDb(ctx.db);
      const merchant = "Synthetic M8 Revision Grocer";
      const orderDate = "2026-07-12";

      const member = await insertFieldsFixture(ctx.db, "ledgerParty", {
        name: "Synthetic M8 Override Member",
        kind: "member",
        userId: ctx.actor.userId,
      });
      const vendor = await insertFieldsFixture(ctx.db, "vendor", {
        name: merchant,
      });
      const card = await insertFieldsFixture(ctx.db, "financialAccount", {
        name: "Synthetic M8 Override Card",
        identity: { kind: "credit_card", network: "amex" },
        ledgerPartyId: member.id,
        primaryCardholderId: member.id,
        cardNumbers: [
          {
            last4: "8811",
            kind: "primary",
            note: null,
            validFrom: null,
            validTo: null,
          },
        ],
      });
      const customCategory = await insertFieldsFixture(
        ctx.db,
        "spendingCategory",
        { name: "Synthetic Groceries Override" },
      );

      // Sub-case A: Member metadata override (spendingCategoryId + notes) preserved when
      // bank-proven final receipt revises weighted item price ($28 -> $30.50).
      const estObsA = await saveOrderObservation({
        vendorId: vendor.id,
        ledgerPartyId: member.id,
        orderKey: "SYN-M8-META-A",
        purchaseId: null,
        sourceKind: "mail_message",
        sourceExternalKey: "synthetic:m8-meta-est",
        checksumSeed: "m8-meta-est",
        candidate: {
          orderId: "SYN-M8-META-A",
          merchant,
          orderedAt: orderDate,
          currency: "USD",
          printedGrandTotal: 42,
          lines: [
            {
              title: "Synthetic weighted salmon",
              amount: 28,
              lineKind: "principal",
            },
            {
              title: "Synthetic olive oil",
              amount: 14,
              lineKind: "principal",
            },
          ],
          payments: [],
        },
      });
      const [estSettledA] = await settleOrderEvidence(ctx.db, [estObsA], {
        actor: ctx.actor,
      });
      expect(estSettledA?.status).toBe("settled");
      const purchaseAId = parseEntityId("purchase", estSettledA!.purchaseId!);
      const initialLinesA = await db
        .select()
        .from(expense)
        .where(and(eq(expense.purchaseId, purchaseAId), notDeleted(expense)));
      const salmonLine = initialLinesA.find((l) => l.name.includes("salmon"))!;
      expect(salmonLine.cost).toBe(2800n);

      // Member applies deliberate metadata overrides (category + notes) & Decision record.
      await updateExpense(
        ctx.db,
        parseShortcodeFor("expense", salmonLine.shortcode),
        {
          spendingCategoryId: parseShortcodeFor(
            "spendingCategory",
            customCategory.shortcode,
          ),
          notes: "Member deliberate household override",
        },
        ctx.actor,
      );
      await db.insert(decision).values({
        channel: "assignment",
        kind: "set",
        subject: `expense:${salmonLine.id}`,
        slot: "spendingCategoryId",
        field: "spendingCategoryId",
        value: customCategory.id,
        other: null,
        actorKind: "member",
        actorId: ctx.actor.userId,
      });

      // Bank charge posts for final $44.50 and verified final receipt arrives.
      await seedBankTransaction(ctx.db, {
        accountId: card.id,
        kind: "purchase",
        status: "posted",
        amount: 4450n,
        transactionDate: orderDate,
        postedDate: "2026-07-13",
        merchant,
      });
      const finalObsA = await saveOrderObservation({
        vendorId: vendor.id,
        ledgerPartyId: member.id,
        orderKey: "SYN-M8-META-A",
        purchaseId: null,
        sourceKind: "mail_message",
        sourceExternalKey: "synthetic:m8-meta-final",
        checksumSeed: "m8-meta-final",
        candidate: {
          orderId: "SYN-M8-META-A",
          merchant,
          orderedAt: orderDate,
          currency: "USD",
          printedGrandTotal: 44.5,
          lines: [
            {
              title: "Synthetic weighted salmon",
              amount: 30.5,
              lineKind: "principal",
            },
            {
              title: "Synthetic olive oil",
              amount: 14,
              lineKind: "principal",
            },
          ],
          payments: [
            {
              amount: 44.5,
              tender: "card",
              cardLastFour: "8811",
              chargedAt: `${orderDate}T14:00:00.000Z`,
            },
          ],
        },
      });
      const [finalSettledA] = await settleOrderEvidence(ctx.db, [finalObsA], {
        actor: ctx.actor,
      });
      expect(finalSettledA?.result).toMatchObject({
        kind: "noop",
        reason: "bank_proven_revision_applied",
        purchaseId: purchaseAId,
      });

      // Verify stable lineage (same Expense ID), revised cost (3050n), future=false,
      // AND preserved deliberate member category & notes overrides!
      const [updatedSalmon] = await db
        .select()
        .from(expense)
        .where(eq(expense.id, salmonLine.id));
      expect(updatedSalmon).toMatchObject({
        id: salmonLine.id,
        cost: 3050n,
        future: false,
        spendingCategoryId: customCategory.id,
        notes: "Member deliberate household override",
      });

      // Sub-case B: Explicit member financial (cost) override triggers strict protection ->
      // final receipt surfaces a conflict instead of silently clobbering the member's edit.
      const estObsB = await saveOrderObservation({
        vendorId: vendor.id,
        ledgerPartyId: member.id,
        orderKey: "SYN-M8-STRICT-B",
        purchaseId: null,
        sourceKind: "mail_message",
        sourceExternalKey: "synthetic:m8-strict-est",
        checksumSeed: "m8-strict-est",
        candidate: {
          orderId: "SYN-M8-STRICT-B",
          merchant,
          orderedAt: "2026-07-18",
          currency: "USD",
          printedGrandTotal: 60,
          lines: [
            { title: "Synthetic roast", amount: 60, lineKind: "principal" },
          ],
          payments: [],
        },
      });
      const [estSettledB] = await settleOrderEvidence(ctx.db, [estObsB], {
        actor: ctx.actor,
      });
      const purchaseBId = parseEntityId("purchase", estSettledB!.purchaseId!);
      const [roastLine] = await db
        .select()
        .from(expense)
        .where(and(eq(expense.purchaseId, purchaseBId), notDeleted(expense)));
      // Member explicitly overrides the financial cost field ($60 -> $58).
      await updateExpense(
        ctx.db,
        parseShortcodeFor("expense", roastLine!.shortcode),
        { cost: 58 },
        ctx.actor,
      );
      await seedBankTransaction(ctx.db, {
        accountId: card.id,
        kind: "purchase",
        status: "posted",
        amount: 6300n,
        transactionDate: "2026-07-18",
        postedDate: "2026-07-19",
        merchant,
      });
      const finalObsB = await saveOrderObservation({
        vendorId: vendor.id,
        ledgerPartyId: member.id,
        orderKey: "SYN-M8-STRICT-B",
        purchaseId: null,
        sourceKind: "mail_message",
        sourceExternalKey: "synthetic:m8-strict-final",
        checksumSeed: "m8-strict-final",
        candidate: {
          orderId: "SYN-M8-STRICT-B",
          merchant,
          orderedAt: "2026-07-18",
          currency: "USD",
          printedGrandTotal: 63,
          lines: [
            { title: "Synthetic roast", amount: 63, lineKind: "principal" },
          ],
          payments: [
            {
              amount: 63,
              tender: "card",
              cardLastFour: "8811",
              chargedAt: "2026-07-18T14:00:00.000Z",
            },
          ],
        },
      });
      const [finalSettledB] = await settleOrderEvidence(ctx.db, [finalObsB], {
        actor: ctx.actor,
      });
      expect(finalSettledB?.result.kind).toBe("conflict");
      const [protectedRoast] = await db
        .select()
        .from(expense)
        .where(eq(expense.id, roastLine!.id));
      expect(protectedRoast?.cost).toBe(5800n);
    });

    describe.each(["mail_message", "vendor_export"] as const)(
      "a refund from %s that prints what the order bought",
      (sourceKind) => {
        const DAY = "2026-07-12";
        const ORDER = "SYN-M8-REFUND-RESTATES";
        const merchant = "Synthetic M8 Refund Market";

        async function world() {
          const db = getDb(ctx.db);
          const member = await insertFieldsFixture(ctx.db, "ledgerParty", {
            name: "Synthetic M8 Refund Member",
            kind: "member",
            userId: ctx.actor.userId,
          });
          const vendor = await insertFieldsFixture(ctx.db, "vendor", {
            name: merchant,
          });
          const card = await insertFieldsFixture(ctx.db, "financialAccount", {
            name: "Synthetic M8 Refund Card",
            identity: { kind: "credit_card", network: "amex" },
            ledgerPartyId: member.id,
            primaryCardholderId: member.id,
            cardNumbers: [
              {
                last4: "8811",
                kind: "primary",
                note: null,
                validFrom: null,
                validTo: null,
              },
            ],
          });
          const send = async (
            seed: string,
            prices: [number, number],
            more: Partial<ExtractedOrderCandidate> = {},
          ) => {
            const total = prices[0] + prices[1];
            const saved = await saveOrderObservation({
              vendorId: vendor.id,
              ledgerPartyId: member.id,
              orderKey: ORDER,
              purchaseId: null,
              sourceKind,
              sourceExternalKey: `synthetic:${seed}`,
              checksumSeed: seed,
              candidate: {
                orderId: ORDER,
                merchant,
                orderedAt: DAY,
                currency: "USD",
                printedGrandTotal: total,
                lines: [
                  {
                    title: "Synthetic plums",
                    amount: prices[0],
                    lineKind: "principal",
                  },
                  {
                    title: "Synthetic oil",
                    amount: prices[1],
                    lineKind: "principal",
                  },
                ],
                payments: [],
                ...more,
              },
            });
            const [settled] = await settleOrderEvidence(ctx.db, [saved], {
              actor: ctx.actor,
            });
            return { ...settled!, observationId: saved.id };
          };
          const refund = () =>
            send("restates", [31, 14], {
              sourceEvent: "refunded",
              payments: [
                {
                  amount: 45,
                  tender: "card",
                  cardLastFour: "8811",
                  chargedAt: `${DAY}T14:00:00.000Z`,
                },
              ],
            });
          const charge = (amount = 4500n) =>
            seedBankTransaction(ctx.db, {
              accountId: card.id,
              kind: "purchase",
              status: "posted",
              amount,
              transactionDate: DAY,
              postedDate: "2026-07-13",
              merchant,
            });
          const lines = async () =>
            (
              await db
                .select({ name: expense.name, cost: expense.cost })
                .from(expense)
                .where(notDeleted(expense))
            ).toSorted((a, b) => a.name.localeCompare(b.name));
          const holder = async (id: string) =>
            (
              await db
                .select({ purchaseId: sourceOrderObservation.purchaseId })
                .from(sourceOrderObservation)
                .where(eq(sourceOrderObservation.id, id))
            )[0]!.purchaseId;
          return { vendor, send, refund, charge, lines, holder };
        }
        type World = Awaited<ReturnType<typeof world>>;

        it("revises no line of an unpaid order a posted charge matches", async () => {
          const w = await world();
          const order = await w.send("order", [28, 14]);
          await w.charge();
          const before = await w.lines();
          const refund = await w.refund();
          expect(await w.lines()).toEqual(before);
          expect(await w.holder(refund.observationId)).toBe(order.purchaseId);
        });

        it("adds no line to an order that has none", async () => {
          const w = await world();
          const order = await insertFieldsFixture(ctx.db, "purchase", {
            vendorId: w.vendor.id,
            orderId: ORDER,
            date: DAY,
          });
          const refund = await w.refund();
          expect(await w.lines()).toEqual([]);
          expect(await w.holder(refund.observationId)).toBe(order.id);
        });

        it("waits for its order, which then books only its own lines", async () => {
          const w = await world();
          await w.charge();
          const refund = await w.refund();
          expect(refund).toMatchObject({ status: "waiting", purchaseId: null });
          expect(await w.lines()).toEqual([]);
          expect(await getDb(ctx.db).$count(purchase)).toBe(0);

          const order = await w.send("order", [28, 14]);
          expect(await w.lines()).toEqual([
            { name: "Synthetic oil", cost: 1400n },
            { name: "Synthetic plums", cost: 2800n },
          ]);
          expect(await w.holder(refund.observationId)).toBe(order.purchaseId);
        });

        const item = (title: string, amount: number) => ({
          title,
          amount,
          lineKind: "principal" as const,
        });
        const paid = (amount: number) => ({
          amount,
          tender: "card" as const,
          cardLastFour: "8811",
          chargedAt: `${DAY}T14:00:00.000Z`,
        });

        it("books an exchange that has no order, and once", async () => {
          const w = await world();
          const exchange = {
            sourceEvent: "refunded" as const,
            printedGrandTotal: -11,
            lines: [
              item("Synthetic lid", 3),
              item("Synthetic oil returned", -14),
            ],
            payments: [paid(-11)],
          };
          const booked = [
            { name: "Synthetic lid", cost: 300n },
            { name: "Synthetic oil returned", cost: -1400n },
          ];
          await w.send("exchange", [3, -14], exchange);
          expect(await w.lines()).toEqual(booked);
          await w.send("exchange copy", [3, -14], exchange);
          expect(await w.lines()).toEqual(booked);
        });

        it.each<[string, Partial<ExtractedOrderCandidate>]>([
          [
            "an item",
            {
              printedGrandTotal: 28,
              lines: [
                item("Synthetic plums", 28),
                item("Synthetic oil", 14),
                item("Synthetic oil returned", -14),
              ],
              payments: [paid(-14)],
            },
          ],
          ["a payment", { payments: [paid(-14)] }],
          [
            "a payment, without a total,",
            { printedGrandTotal: null, payments: [paid(-14)] },
          ],
          [
            "a payment, without a date,",
            { orderedAt: null, payments: [paid(-14)] },
          ],
        ])("asks about %s given back on a booked order", async (_, given) => {
          const w = await world();
          const order = await w.send("order", [28, 14]);
          const before = await w.lines();
          const refund = await w.send("refund", [28, 14], {
            sourceEvent: "refunded",
            ...given,
          });
          expect(refund.status).toBe("conflict");
          expect(await w.lines()).toEqual(before);
          expect(await w.holder(refund.observationId)).toBe(order.purchaseId);
        });

        it.each<[string, (w: World) => Promise<unknown>]>([
          ["an unpaid order", (w) => w.send("order", [28, 14])],
          [
            "an order without lines",
            (w) =>
              insertFieldsFixture(ctx.db, "purchase", {
                vendorId: w.vendor.id,
                orderId: ORDER,
                date: DAY,
              }),
          ],
          [
            "one booked charge",
            async (w) =>
              reconcilePurchaseOrder(ctx.db, {
                kind: "transaction",
                transactionId: (await w.charge(2800n)).id,
              }),
          ],
        ])("adds and raises no item of %s", async (_, make) => {
          const w = await world();
          await make(w);
          if (!(await getDb(ctx.db).$count(financialTransaction)))
            await w.charge(2800n);
          const before = await w.lines();
          const refund = await w.send("refund", [28, 14], {
            sourceEvent: "refunded",
            printedGrandTotal: 28,
            lines: [
              item("Synthetic plums", 31),
              item("Synthetic oil", 11),
              item("Synthetic oil returned", -14),
            ],
            payments: [paid(28)],
          });
          expect(refund.status).toBe("conflict");
          expect(await w.lines()).toEqual(before);
        });
      },
    );

    it("supports reversible receiptless standalone card spend AND converges late receipt arrival to ONE spend contribution with zero double-counting", async () => {
      const db = getDb(ctx.db);
      const merchant = "Synthetic M8 Standalone Hardware";

      const member = await insertFieldsFixture(ctx.db, "ledgerParty", {
        name: "Synthetic M8 Standalone Member",
        kind: "member",
        userId: ctx.actor.userId,
      });
      const recipient = await createRepoEntity(ctx, "ledgerParty", {
        name: "Synthetic M8 Transfer Guest",
        kind: "guest",
      });
      const vendor = await insertFieldsFixture(ctx.db, "vendor", {
        name: merchant,
      });
      const card = await insertFieldsFixture(ctx.db, "financialAccount", {
        name: "Synthetic M8 Standalone Card",
        identity: { kind: "credit_card", network: "visa" },
        ledgerPartyId: member.id,
        primaryCardholderId: member.id,
        cardNumbers: [
          {
            last4: "9922",
            kind: "primary",
            note: null,
            validFrom: null,
            validTo: null,
          },
        ],
      });

      // Part A: Receiptless standalone card spend ($32.00) -> reversible cleanly.
      const reversibleTx = await seedBankTransaction(ctx.db, {
        accountId: card.id,
        kind: "purchase",
        status: "posted",
        amount: 3200n,
        transactionDate: "2026-08-02",
        postedDate: "2026-08-03",
        merchant,
      });
      const revBooked = await commitFinancialBooking(
        ctx.db,
        await previewFinancialBooking(
          ctx.db,
          financialBookingInput.parse({
            transactionId: reversibleTx.shortcode,
            vendorId: vendor.shortcode,
          }),
        ),
        ctx.actor,
      );
      expect(revBooked.expenseId).not.toBeNull();
      const [revExpense] = await db
        .select()
        .from(expense)
        .where(
          and(
            eq(expense.bookingTransactionCode, reversibleTx.shortcode),
            notDeleted(expense),
          ),
        );
      // Honest non-itemized standalone Expense with no invented Product.
      expect(revExpense).toMatchObject({
        cost: 3200n,
        productId: null,
        lineBasis: "allocation",
      });

      const transfer = await createLedgerTransfer(
        ctx.db,
        buildEntity("ledgerTransfer", {
          fromPartyId: member.shortcode,
          toPartyId: recipient.output.id,
          amount: 32,
          date: "2026-08-02",
        }),
        ctx.actor,
      );
      const correction = await commitFinancialBookingCorrection(
        ctx.db,
        await previewFinancialBookingCorrection(ctx.db, {
          transactionId: parseShortcodeFor(
            "financialTransaction",
            reversibleTx.shortcode,
          ),
          action: {
            kind: "convert_to_transfer",
            transferId: transfer.output.id,
          },
        }),
        ctx.actor,
      );
      expect(correction.retiredExpenseIds).toHaveLength(1);
      const monthlyAfterReversal = await expenseMonthlySummary(ctx.db, {
        dateFrom: "2026-08-01",
        dateTo: "2026-08-04",
      });
      expect(monthlyAfterReversal).toHaveLength(0);

      // Part B: Receiptless standalone card spend ($58.00) -> late itemized receipt arrives
      // and converges onto ONE Purchase and ONE spend contribution ($58.00, zero double-counting).
      const lateReceiptTx = await seedBankTransaction(ctx.db, {
        accountId: card.id,
        kind: "purchase",
        status: "posted",
        amount: 5800n,
        transactionDate: "2026-08-10",
        postedDate: "2026-08-11",
        merchant,
      });
      const standalone = await commitFinancialBooking(
        ctx.db,
        await previewFinancialBooking(
          ctx.db,
          financialBookingInput.parse({
            transactionId: lateReceiptTx.shortcode,
            vendorId: vendor.shortcode,
          }),
        ),
        ctx.actor,
      );
      const standalonePurchaseId = parseEntityId(
        "purchase",
        (
          await db
            .select({ id: purchase.id })
            .from(purchase)
            .where(eq(purchase.shortcode, standalone.purchaseId))
        )[0]!.id,
      );

      // Late itemized receipt arrives for the exact $58.00 charge.
      const lateObs = await saveOrderObservation({
        vendorId: vendor.id,
        ledgerPartyId: member.id,
        orderKey: "SYN-M8-LATE-58",
        purchaseId: null,
        sourceKind: "mail_message",
        sourceExternalKey: "synthetic:m8-late-receipt-58",
        checksumSeed: "m8-late-receipt-58",
        candidate: {
          orderId: "SYN-M8-LATE-58",
          merchant,
          orderedAt: "2026-08-10",
          currency: "USD",
          printedGrandTotal: 58,
          lines: [
            { title: "Synthetic hand saw", amount: 40, lineKind: "principal" },
            { title: "Shipping", amount: 18, lineKind: "shipping" },
          ],
          payments: [
            {
              amount: 58,
              tender: "card",
              cardLastFour: "9922",
              chargedAt: "2026-08-10T12:00:00.000Z",
            },
          ],
        },
      });
      const [converged] = await settleOrderEvidence(ctx.db, [lateObs], {
        actor: ctx.actor,
      });
      expect(converged?.result).toMatchObject({
        kind: "enriched_bank_purchase",
        purchaseId: standalonePurchaseId,
      });

      // Verify: lump retired, 2 itemized lines active, 1 allocation of 5800n, ONE $58 spend contribution.
      const [liveExpenses, liveAllocs, monthlyAug, calendarAug, ledgerAug] =
        await Promise.all([
          db
            .select()
            .from(expense)
            .where(
              and(
                eq(expense.purchaseId, standalonePurchaseId),
                notDeleted(expense),
              ),
            ),
          db
            .select()
            .from(financialTransactionAllocation)
            .where(
              and(
                eq(
                  financialTransactionAllocation.transactionId,
                  lateReceiptTx.id,
                ),
                notDeleted(financialTransactionAllocation),
              ),
            ),
          expenseMonthlySummary(ctx.db, {
            dateFrom: "2026-08-01",
            dateTo: "2026-08-31",
          }),
          loadPurchaseSpending(ctx.db, {
            startDate: "2026-08-01",
            endDateExclusive: "2026-09-01",
          }),
          householdContributionLedger(ctx.db, {
            since: "2026-08-01",
            asOf: "2026-08-31",
          }),
        ]);
      expect(liveExpenses).toHaveLength(2);
      expect(liveExpenses.every((e) => e.lineBasis === "item_line")).toBe(true);
      expect(liveAllocs).toHaveLength(1);
      expect(liveAllocs[0]?.amountMinor).toBe(5800n);
      expect(monthlyAug).toEqual([
        expect.objectContaining({
          month: "2026-08",
          actual: 58,
          committed: 0,
          credits: 0,
          net: 58,
          count: 2,
        }),
      ]);
      // The reversed $32 container on 2026-08-02 carries $0 ledgerAmount;
      // the converged $58 Purchase on 2026-08-10 is the ONLY realized spend event.
      const realizedCalendarAug = calendarAug.filter(
        (event) => event.ledgerAmount !== 0,
      );
      expect(realizedCalendarAug).toHaveLength(1);
      expect(realizedCalendarAug[0]).toMatchObject({
        occurrence: "original",
        date: "2026-08-10",
        amount: 58,
        ledgerAmount: 58,
      });
      expect(ledgerAug.checks.expenseTotal).toBe(58);
      expect(ledgerAug.checks.fundedTotal).toBe(58);
    });
  });
});
