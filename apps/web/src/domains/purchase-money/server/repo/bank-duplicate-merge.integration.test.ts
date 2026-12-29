import { randomUUID } from "node:crypto";

import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import type { ExtractedOrderCandidate } from "@cubby/schemas/purchase-import";
import { and, eq, inArray, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import { loadExpenseProvenance } from "~/domains/expense/server/repo/provenance";
import { expenseAttributionSummary } from "~/domains/expense/server/repo/report-summary";
import { seedBankTransaction } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import { createPurchaseEventRecords } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import * as fxSnap from "~/domains/fx/server/repo/fx-snap";
import { retainedMailFixture } from "~/domains/purchase-import/server/operations/order-import.fixtures";
import { startImportRunFixture } from "~/domains/purchase-import/server/service/import-run.fixtures";
import { orderObservationFactKeys } from "~/domains/purchase-money/server/policy/payment-keys";
import * as purchaseFold from "~/domains/purchase/server/repo/purchase-fold";
import { merchantVendorInferences } from "~/domains/vendor/server/repo/merchant-vendor-inference";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  auditLog,
  email,
  emailPurchaseLink,
  entityAttachment,
  entityExternalId,
  entityIdentity,
  exchangeRate,
  expense,
  expenseAttribution,
  externalSource,
  financialTransaction,
  financialTransactionAllocation,
  importSourceClaim,
  importSourceOrder,
  orderMailEvent,
  purchase,
  shipment,
  sourceOrderObservation,
} from "~/server/db/schema";
import {
  decision,
  decisionCurrentState,
} from "~/server/db/tables/field-provenance";
import { createAppError } from "~/server/errors/app-error";
import { findUnsettledOrdersWithBankDuplicates } from "~/server/generic/problems/repo/detectors-integrity";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";

import { convergeFinancialEvidence } from "./financial-convergence";
import {
  attachResidualOrderPayments,
  reconcilePurchaseOrder,
  undoOrderSettlementSetFold,
} from "./reconcile-purchase-order";
import { safeSqlUtcDate } from "./sql-date-guard";

describe("order reconciliation of an itemized Purchase and bank duplicate", () => {
  const ctx = withTestDb();
  const date = "2026-09-01";
  const orderId = "EXAMPLE-142";
  const merchant = "Synthetic duplicate shop";
  const orderNotes = "Synthetic note from the itemized order";
  const bankNotes = "Synthetic note from the statement";
  const grossMinor = 4300n;
  const refundMinor = -600n;

  async function seed(conflict?: "purchaser" | "itemization") {
    const db = getDb(ctx.db);
    const member = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic receipt owner",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const bankPurchaser =
      conflict === "purchaser"
        ? await insertFieldsFixture(ctx.db, "ledgerParty", {
            name: "Synthetic second purchaser",
            kind: "member",
          })
        : member;
    const vendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: merchant,
    });
    const account = await insertFieldsFixture(ctx.db, "financialAccount", {
      name: "Synthetic settlement card",
      identity: { kind: "credit_card", network: "visa" },
      ledgerPartyId: bankPurchaser.id,
    });
    const [survivor, duplicate] = await createPurchaseEventRecords(
      ctx.db,
      "purchase",
      [
        {
          vendorId: vendor.id,
          date,
          statedTotal: grossMinor,
          orderId,
          purchaserOverrideId: member.id,
          itemizationExpectation: "required",
          notes: orderNotes,
        },
        {
          vendorId: vendor.id,
          date,
          statedTotal: grossMinor,
          purchaserOverrideId: bankPurchaser.id,
          itemizationExpectation:
            conflict === "itemization" ? "not_expected" : "required",
          notes: bankNotes,
        },
      ],
    );
    if (!survivor || !duplicate) throw new Error("Missing synthetic Purchases");

    const charge = await seedBankTransaction(ctx.db, {
      accountId: account.id,
      merchant,
      kind: "purchase",
      status: "posted",
      postedDate: date,
      amount: grossMinor,
    });
    const refund = await seedBankTransaction(ctx.db, {
      accountId: account.id,
      merchant,
      kind: "refund",
      status: "posted",
      postedDate: "2026-09-02",
      amount: refundMinor,
    });
    const expenseDefaults = {
      date,
      costType: "materials",
      trade: "other",
      economicRole: "vendor",
      lineKind: "principal",
    } as const;
    const [item, lump, credit] = await createPurchaseEventRecords(
      ctx.db,
      "expense",
      [
        {
          ...expenseDefaults,
          purchaseId: survivor.id,
          name: "Synthetic order item",
          cost: grossMinor,
          lineBasis: "item_line",
        },
        {
          ...expenseDefaults,
          purchaseId: duplicate.id,
          name: "Synthetic statement lump",
          cost: grossMinor,
          lineBasis: "allocation",
          bookingTransactionCode: charge.shortcode,
        },
        {
          ...expenseDefaults,
          purchaseId: duplicate.id,
          name: "Synthetic statement refund",
          date: "2026-09-02",
          cost: refundMinor,
          lineBasis: "allocation",
          bookingTransactionCode: refund.shortcode,
        },
      ],
    );
    if (!item || !lump || !credit)
      throw new Error("Missing synthetic Expenses");
    await createPurchaseEventRecords(ctx.db, "FinancialTransactionAllocation", [
      {
        purchaseId: duplicate.id,
        transactionId: charge.id,
        amountMinor: grossMinor,
      },
      {
        purchaseId: duplicate.id,
        transactionId: refund.id,
        amountMinor: refundMinor,
      },
    ]);

    const vendorAccount = await insertFieldsFixture(ctx.db, "vendorAccount", {
      ledgerPartyId: member.id,
      vendorId: vendor.id,
    });
    const run = await startImportRunFixture(ctx.db, {
      ledgerPartyId: member.id,
      vendorAccountId: vendorAccount.id,
    });
    const [claim] = await db
      .insert(importSourceClaim)
      .values({
        ledgerPartyId: member.id,
        vendorAccountId: vendorAccount.id,
        kind: "vendor_export",
        externalKey: "synthetic:historical-export",
        checksum: "a".repeat(64),
        firstRunId: run.id,
        lastRunId: run.id,
      })
      .returning();
    if (!claim) throw new Error("Missing synthetic import claim");
    const [association] = await db
      .insert(importSourceOrder)
      .values({
        sourceClaimId: claim.id,
        orderKey: "synthetic:historical-order",
        purchaseId: duplicate.id,
        checksum: "a".repeat(64),
        outputFingerprint: "b".repeat(64),
      })
      .returning();
    if (!association) throw new Error("Missing synthetic import association");

    const observationId = randomUUID();
    const candidate: ExtractedOrderCandidate = {
      orderId,
      merchant,
      orderedAt: date,
      currency: "USD",
      printedGrandTotal: 43,
      lines: [{ title: item.name, amount: 43, lineKind: "principal" }],
      payments: [],
    };
    const observation = {
      id: observationId,
      vendorId: vendor.id,
      orderKey: orderId,
      sourceKind: "vendor_export",
      sourceExternalKey: "synthetic:new-order-observation",
      sourceClaimId: null,
      // The observation names the order without settling the Purchases' ownership.
      ledgerPartyId: null,
      extraction: { status: "ready", candidate } as const,
    };
    await db.insert(sourceOrderObservation).values({
      ...observation,
      checksum: "c".repeat(64),
      contentFingerprint: "c".repeat(64),
      productBindings: [],
      factKeys: [
        `row:SourceOrderObservation:${observationId}`,
        ...orderObservationFactKeys(observation),
      ],
    });

    const readGraph = async () => {
      return {
        purchases: await db.select().from(purchase).orderBy(purchase.id),
        identities: await db
          .select()
          .from(entityIdentity)
          .where(
            inArray(entityIdentity.id, [survivor.id, duplicate.id, lump.id]),
          )
          .orderBy(entityIdentity.id),
        expenses: await db.select().from(expense).orderBy(expense.id),
        transactions: await db
          .select()
          .from(financialTransaction)
          .orderBy(financialTransaction.id),
        allocations: await db
          .select()
          .from(financialTransactionAllocation)
          .orderBy(financialTransactionAllocation.id),
        associations: await db
          .select()
          .from(importSourceOrder)
          .orderBy(importSourceOrder.id),
        observations: await db
          .select()
          .from(sourceOrderObservation)
          .orderBy(sourceOrderObservation.id),
        audit: await db.select().from(auditLog).orderBy(auditLog.id),
      };
    };

    return {
      association,
      survivor,
      duplicate,
      item,
      lump,
      credit,
      charge,
      refund,
      observationId,
      readGraph,
      reconcile: () =>
        reconcilePurchaseOrder(
          ctx.db,
          { kind: "order", observationId },
          { actor: ctx.actor },
        ),
    };
  }

  it("moves the source association, keeps both notes and preserves the paired refund", async () => {
    const f = await seed();
    expect(await f.reconcile()).toMatchObject({
      kind: "merged_duplicate",
      purchaseId: f.survivor.id,
      mergedPurchaseId: f.duplicate.id,
      transferredAllocations: 2,
    });

    const graph = await f.readGraph();
    expect(
      graph.purchases.find((p) => p.id === f.duplicate.id)?.deletedAt,
    ).toBeInstanceOf(Date);
    expect(
      graph.identities.find((row) => row.id === f.duplicate.id)?.mergedIntoId,
    ).toBe(f.survivor.id);
    expect(graph.observations).toMatchObject([
      { id: f.observationId, purchaseId: f.survivor.id },
    ]);

    expect(
      graph.expenses.find((row) => row.id === f.lump.id)?.deletedAt,
    ).toBeInstanceOf(Date);
    expect(graph.expenses.filter((row) => row.deletedAt === null)).toHaveLength(
      2,
    );
    expect(graph.expenses.find((row) => row.id === f.item.id)).toMatchObject({
      purchaseId: f.survivor.id,
      cost: grossMinor,
      deletedAt: null,
    });
    expect(graph.expenses.find((row) => row.id === f.credit.id)).toMatchObject({
      purchaseId: f.survivor.id,
      cost: refundMinor,
      bookingTransactionCode: f.refund.shortcode,
      deletedAt: null,
    });
    const liveAllocations = graph.allocations.filter(
      (row) => row.deletedAt === null,
    );
    expect(
      liveAllocations.map(({ purchaseId, transactionId, amountMinor }) => ({
        purchaseId,
        transactionId,
        amountMinor,
      })),
    ).toEqual(
      expect.arrayContaining([
        {
          purchaseId: f.survivor.id,
          transactionId: f.charge.id,
          amountMinor: grossMinor,
        },
        {
          purchaseId: f.survivor.id,
          transactionId: f.refund.id,
          amountMinor: refundMinor,
        },
      ]),
    );
    expect(liveAllocations).toHaveLength(2);

    const notes = graph.purchases.find((p) => p.id === f.survivor.id)?.notes;
    expect.soft(notes).toContain(orderNotes);
    expect.soft(notes).toContain(bankNotes);
    const { updatedAt: _updatedAt, ...association } = f.association;
    expect(graph.associations).toMatchObject([
      { ...association, purchaseId: f.survivor.id },
    ]);
  });

  it.each([
    ["purchaser", /conflicting purchaser overrides/i],
    ["itemization", /conflicting itemization expectations/i],
  ] as const)(
    "refuses conflicting %s metadata without partial writes",
    async (conflict, message) => {
      const f = await seed(conflict);
      const before = await f.readGraph();
      const outcome = await f.reconcile();
      expect(await f.reconcile()).toMatchObject({
        kind: "conflict",
        reason: expect.stringMatching(message),
        gaps: [{ cause: "purchaseEvent.order.fold-conflict", actor: "member" }],
      });
      expect.soft(outcome).toMatchObject({
        kind: "conflict",
        reason: expect.stringMatching(message),
      });
      expect(await f.readGraph()).toEqual(before);
    },
  );

  it("revises an estimated order confirmation from a bank-proven final receipt and folds the duplicate lump", async () => {
    const db = getDb(ctx.db);
    const grocer = "Synthetic corner grocer";
    const orderNumber = "GROCER-8821";
    const orderDate = "2026-09-10";
    const postDate = "2026-09-11";
    const member = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic grocer buyer",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const vendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: grocer,
    });
    const beansProduct = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic Green Beans",
    });
    const account = await insertFieldsFixture(ctx.db, "financialAccount", {
      name: "Synthetic grocer card",
      identity: { kind: "credit_card", network: "amex" },
      cardNumbers: [
        {
          last4: "9042",
          kind: "primary",
          validFrom: null,
          validTo: null,
          note: null,
        },
      ],
      ledgerPartyId: member.id,
    });
    const [orderPurchase, bankLumpPurchase] = await createPurchaseEventRecords(
      ctx.db,
      "purchase",
      [
        {
          vendorId: vendor.id,
          date: orderDate,
          statedTotal: 2150n,
          orderId: orderNumber,
          purchaserOverrideId: member.id,
          itemizationExpectation: "required",
        },
        {
          vendorId: vendor.id,
          date: postDate,
          statedTotal: null,
          purchaserOverrideId: member.id,
          itemizationExpectation: "required",
        },
      ],
    );
    if (!orderPurchase || !bankLumpPurchase)
      throw new Error("Missing synthetic grocer Purchases");

    const charge = await seedBankTransaction(ctx.db, {
      accountId: account.id,
      merchant: grocer,
      kind: "purchase",
      status: "posted",
      postedDate: postDate,
      amount: 2240n,
    });
    const [beansLine, waterLine, lumpLine] = await createPurchaseEventRecords(
      ctx.db,
      "expense",
      [
        {
          purchaseId: orderPurchase.id,
          date: orderDate,
          name: "Green Beans",
          cost: 450n,
          productId: beansProduct.id,
          productQuantity: 1,
          costType: "materials",
          trade: "other",
          economicRole: "vendor",
          lineKind: "principal",
          lineBasis: "item_line",
        },
        {
          purchaseId: orderPurchase.id,
          date: orderDate,
          name: "Sparkling Water",
          cost: 1700n,
          costType: "materials",
          trade: "other",
          economicRole: "vendor",
          lineKind: "principal",
          lineBasis: "item_line",
        },
        {
          purchaseId: bankLumpPurchase.id,
          date: postDate,
          name: grocer,
          cost: 2240n,
          costType: "materials",
          trade: "other",
          economicRole: "vendor",
          lineKind: "principal",
          lineBasis: "allocation",
          bookingTransactionCode: charge.shortcode,
        },
      ],
    );
    if (!beansLine || !waterLine || !lumpLine)
      throw new Error("Missing synthetic grocer Expenses");

    await db.insert(financialTransactionAllocation).values({
      transactionId: charge.id,
      purchaseId: bankLumpPurchase.id,
      amountMinor: 2240n,
    });

    const estimateObsId = randomUUID();
    const estimateObs = {
      id: estimateObsId,
      vendorId: vendor.id,
      orderKey: orderNumber,
      purchaseId: orderPurchase.id,
      sourceKind: "mail_message",
      sourceExternalKey: "gmail:synthetic:estimate-msg",
      sourceClaimId: null,
      ledgerPartyId: member.id,
      extraction: {
        status: "ready" as const,
        candidate: {
          orderId: orderNumber,
          merchant: grocer,
          orderedAt: orderDate,
          currency: "USD",
          printedGrandTotal: 21.5,
          lines: [
            { title: "Green Beans", amount: 4.5, lineKind: "principal" },
            { title: "Sparkling Water", amount: 17, lineKind: "principal" },
          ],
          payments: [],
        } satisfies ExtractedOrderCandidate,
      },
    };
    await db.insert(sourceOrderObservation).values({
      ...estimateObs,
      checksum: "1".repeat(64),
      contentFingerprint: "1".repeat(64),
      productBindings: [],
      factKeys: [
        `row:SourceOrderObservation:${estimateObsId}`,
        ...orderObservationFactKeys(estimateObs),
      ],
    });

    // Before the final receipt reconciles: detector flags the grouped candidate, and attribution report explains the missing funder.
    const beforeProblems = await findUnsettledOrdersWithBankDuplicates(ctx.db);
    expect(beforeProblems).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          orderPurchaseId: orderPurchase.shortcode,
          orderTotalMinor: 2150,
          remainingCapacityMinor: 2150,
          candidates: expect.arrayContaining([
            expect.objectContaining({
              bankPurchaseIds: [bankLumpPurchase.shortcode],
              bankTotalMinor: 2240,
              signedDeltaMinor: 90,
            }),
          ]),
        }),
      ]),
    );
    const beforeReport = await expenseAttributionSummary(
      ctx.db,
      beansLine.shortcode,
    );
    expect(beforeReport.figure).toBe("Funder missing");

    const vendorAccount = await insertFieldsFixture(ctx.db, "vendorAccount", {
      ledgerPartyId: member.id,
      vendorId: vendor.id,
    });
    const run = await startImportRunFixture(ctx.db, {
      ledgerPartyId: member.id,
      vendorAccountId: vendorAccount.id,
    });
    const [claim] = await db
      .insert(importSourceClaim)
      .values({
        ledgerPartyId: member.id,
        vendorAccountId: vendorAccount.id,
        kind: "mail_message",
        externalKey: "gmail:synthetic:final-receipt-msg",
        checksum: "b".repeat(64),
        firstRunId: run.id,
        lastRunId: run.id,
      })
      .returning();
    if (!claim) throw new Error("Missing synthetic receipt claim");
    const finalObsId = randomUUID();
    const finalObs = {
      id: finalObsId,
      vendorId: vendor.id,
      orderKey: orderNumber,
      sourceKind: "mail_message",
      sourceExternalKey: "gmail:synthetic:final-receipt-msg",
      sourceClaimId: claim.id,
      ledgerPartyId: member.id,
      extraction: {
        status: "ready" as const,
        candidate: {
          orderId: orderNumber,
          merchant: grocer,
          orderedAt: postDate,
          currency: "USD",
          printedGrandTotal: 22.4,
          lines: [
            {
              title: "Green Beans",
              amount: 3.9,
              quantity: 2,
              lineKind: "principal",
            },
            {
              title: "Sparkling Citrus Water",
              amount: 18.5,
              lineKind: "principal",
            },
          ],
          payments: [
            {
              amount: 22.4,
              chargedAt: `${postDate}T12:00:00.000Z`,
              cardLastFour: "9042",
              tender: "card",
            },
          ],
        } satisfies ExtractedOrderCandidate,
      },
    };
    await db.insert(sourceOrderObservation).values({
      ...finalObs,
      checksum: "2".repeat(64),
      contentFingerprint: "2".repeat(64),
      productBindings: [],
      factKeys: [
        `row:SourceOrderObservation:${finalObsId}`,
        ...orderObservationFactKeys(finalObs),
      ],
    });

    const outcome = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: finalObsId },
      { actor: ctx.actor },
    );
    expect(outcome).toMatchObject({
      kind: "merged_duplicate",
      purchaseId: orderPurchase.id,
      mergedPurchaseId: bankLumpPurchase.id,
      transferredAllocations: 1,
    });

    const [livePurchases, liveExpenses, liveAllocs] = await Promise.all([
      db.select().from(purchase),
      db.select().from(expense),
      db.select().from(financialTransactionAllocation),
    ]);
    expect(
      livePurchases.find((p) => p.id === orderPurchase.id)?.statedTotal,
    ).toBe(2240n);
    const revised = livePurchases.find((p) => p.id === orderPurchase.id);
    expect(revised?.vendorAccountId).toBe(vendorAccount.id);
    const receipts = await db
      .select({ changes: auditLog.changes })
      .from(auditLog)
      .where(
        and(
          eq(auditLog.entityId, orderPurchase.id),
          eq(auditLog.action, "update"),
        ),
      );
    expect(receipts.filter((row) => row.changes?.statedTotal)).toMatchObject([
      {
        changes: {
          vendorAccountId: { from: null, to: vendorAccount.id },
          statedTotal: { from: "2150", to: "2240" },
        },
      },
    ]);
    expect(
      livePurchases.find((p) => p.id === bankLumpPurchase.id)?.deletedAt,
    ).toBeInstanceOf(Date);

    const activeExpenses = liveExpenses.filter((e) => e.deletedAt === null);
    expect(
      activeExpenses.map((e) => [e.name, e.cost, e.productQuantity]),
    ).toEqual(
      expect.arrayContaining([
        ["Green Beans", 390n, 2],
        ["Sparkling Citrus Water", 1850n, null],
      ]),
    );
    expect(activeExpenses).toHaveLength(2);
    expect(
      liveExpenses.find((e) => e.id === waterLine.id)?.deletedAt,
    ).toBeInstanceOf(Date);
    expect(
      liveExpenses.find((e) => e.id === lumpLine.id)?.deletedAt,
    ).toBeInstanceOf(Date);

    const activeAllocs = liveAllocs.filter((a) => a.deletedAt === null);
    expect(activeAllocs).toHaveLength(1);
    expect(activeAllocs[0]).toMatchObject({
      purchaseId: orderPurchase.id,
      transactionId: charge.id,
      amountMinor: 2240n,
    });

    // Re-reconciling the superseded estimate observation must stay a clean noop.
    expect(
      await reconcilePurchaseOrder(
        ctx.db,
        { kind: "order", observationId: estimateObsId },
        { actor: ctx.actor },
      ),
    ).toMatchObject({
      kind: "noop",
      reason: "superseded_by_source_head",
      purchaseId: orderPurchase.id,
    });

    // After the merge: detector clears and attribution report derives the funder.
    expect(await findUnsettledOrdersWithBankDuplicates(ctx.db)).toEqual([]);
    const afterReport = await expenseAttributionSummary(
      ctx.db,
      beansLine.shortcode,
    );
    expect(afterReport.figure).toBe("Synthetic grocer buyer");
  });

  it.each([
    "cancelled",
    "cancelled_equal_total",
    "unpriced",
    "ambiguous_posting",
    "ambiguous_charged_window",
  ] as const)(
    "refuses bank-proven fold revision when guard fails (%s)",
    async (mode) => {
      const db = getDb(ctx.db);
      const grocer = `Synthetic guard grocer ${mode}`;
      const orderNumber = `GUARD-${mode.toUpperCase()}`;
      const orderDate = "2026-09-10";
      const chargedDate =
        mode === "ambiguous_charged_window" ? "2026-09-12" : "2026-09-13";
      const postDate =
        mode === "ambiguous_charged_window" ? "2026-09-12" : "2026-09-13";
      const member = await insertFieldsFixture(ctx.db, "ledgerParty", {
        name: `Synthetic guard buyer ${mode}`,
        kind: "member",
        userId: ctx.actor.userId,
      });
      const vendor = await insertFieldsFixture(ctx.db, "vendor", {
        name: grocer,
      });
      const account = await insertFieldsFixture(ctx.db, "financialAccount", {
        name: `Synthetic guard card ${mode}`,
        identity: { kind: "credit_card", network: "amex" },
        cardNumbers: [
          {
            last4: "8123",
            kind: "primary",
            validFrom: null,
            validTo: null,
            note: null,
          },
        ],
        ledgerPartyId: member.id,
      });
      const orderMinor = mode === "cancelled_equal_total" ? 2100n : 2000n;
      const [orderPurchase, bankLumpPurchase] =
        await createPurchaseEventRecords(ctx.db, "purchase", [
          {
            vendorId: vendor.id,
            date: orderDate,
            statedTotal: orderMinor,
            orderId: orderNumber,
            purchaserOverrideId: member.id,
            lifecycleDisposition:
              mode === "cancelled" || mode === "cancelled_equal_total"
                ? "cancelled"
                : "active",
            itemizationExpectation: "required",
          },
          {
            vendorId: vendor.id,
            date: postDate,
            statedTotal: null,
            purchaserOverrideId: member.id,
            itemizationExpectation: "required",
          },
        ]);
      if (!orderPurchase || !bankLumpPurchase)
        throw new Error("Missing guard Purchases");

      const charge = await seedBankTransaction(ctx.db, {
        accountId: account.id,
        merchant: grocer,
        kind: "purchase",
        status: "posted",
        postedDate: postDate,
        amount: 2100n,
      });
      if (mode === "ambiguous_posting" || mode === "ambiguous_charged_window") {
        // Competing unallocated posting within chargedAt's posting window makes bank proof ambiguous.
        await seedBankTransaction(ctx.db, {
          accountId: account.id,
          merchant: grocer,
          kind: "purchase",
          status: "posted",
          postedDate:
            mode === "ambiguous_charged_window" ? "2026-09-14" : postDate,
          amount: 2100n,
        });
      }

      const expenseRows = [
        {
          purchaseId: orderPurchase.id,
          date: orderDate,
          name: "Guard Item",
          cost: orderMinor,
          costType: "materials" as const,
          trade: "other" as const,
          economicRole: "vendor" as const,
          lineKind: "principal" as const,
          lineBasis: "item_line" as const,
        },
        ...(mode === "unpriced"
          ? [
              {
                purchaseId: orderPurchase.id,
                date: orderDate,
                name: "Unpriced Item",
                cost: null,
                costType: "materials" as const,
                trade: "other" as const,
                economicRole: "vendor" as const,
                lineKind: "principal" as const,
                lineBasis: "item_line" as const,
              },
            ]
          : []),
        {
          purchaseId: bankLumpPurchase.id,
          date: postDate,
          name: grocer,
          cost: 2100n,
          costType: "materials" as const,
          trade: "other" as const,
          economicRole: "vendor" as const,
          lineKind: "principal" as const,
          lineBasis: "allocation" as const,
          bookingTransactionCode: charge.shortcode,
        },
      ];
      await createPurchaseEventRecords(ctx.db, "expense", expenseRows);
      await db.insert(financialTransactionAllocation).values({
        transactionId: charge.id,
        purchaseId: bankLumpPurchase.id,
        amountMinor: 2100n,
      });

      const estimateObsId = randomUUID();
      const estimateObs = {
        id: estimateObsId,
        vendorId: vendor.id,
        orderKey: orderNumber,
        purchaseId: orderPurchase.id,
        sourceKind: "mail_message",
        sourceExternalKey: `gmail:synthetic:guard-est-${mode}`,
        sourceClaimId: null,
        ledgerPartyId: member.id,
        extraction: {
          status: "ready" as const,
          candidate: {
            orderId: orderNumber,
            merchant: grocer,
            orderedAt: orderDate,
            currency: "USD",
            printedGrandTotal: 20,
            lines: [{ title: "Guard Item", amount: 20, lineKind: "principal" }],
            payments: [],
          } satisfies ExtractedOrderCandidate,
        },
      };
      const finalObsId = randomUUID();
      const finalObs = {
        id: finalObsId,
        vendorId: vendor.id,
        orderKey: orderNumber,
        sourceKind: "mail_message",
        sourceExternalKey: `gmail:synthetic:guard-final-${mode}`,
        sourceClaimId: null,
        ledgerPartyId: member.id,
        extraction: {
          status: "ready" as const,
          candidate: {
            orderId: orderNumber,
            merchant: grocer,
            orderedAt:
              mode === "ambiguous_charged_window" ? orderDate : postDate,
            currency: "USD",
            printedGrandTotal: 21,
            lines: [{ title: "Guard Item", amount: 21, lineKind: "principal" }],
            payments: [
              {
                amount: 21,
                chargedAt: `${chargedDate}T12:00:00.000Z`,
                cardLastFour: "8123",
                tender: "card",
              },
            ],
          } satisfies ExtractedOrderCandidate,
        },
      };
      await db.insert(sourceOrderObservation).values([
        {
          ...estimateObs,
          checksum: "3".repeat(64),
          contentFingerprint: "3".repeat(64),
          productBindings: [],
          factKeys: [
            `row:SourceOrderObservation:${estimateObsId}`,
            ...orderObservationFactKeys(estimateObs),
          ],
        },
        {
          ...finalObs,
          checksum: "4".repeat(64),
          contentFingerprint: "4".repeat(64),
          productBindings: [],
          factKeys: [
            `row:SourceOrderObservation:${finalObsId}`,
            ...orderObservationFactKeys(finalObs),
          ],
        },
      ]);

      const outcome = await reconcilePurchaseOrder(
        ctx.db,
        { kind: "order", observationId: finalObsId },
        { actor: ctx.actor },
      );
      expect(outcome.kind).not.toBe("merged_duplicate");
      const [liveLump] = await db
        .select()
        .from(purchase)
        .where(inArray(purchase.id, [bankLumpPurchase.id]));
      expect(liveLump?.deletedAt).toBeNull();
      const [originalOrder] = await db
        .select({ amount: purchase.statedTotal })
        .from(purchase)
        .where(and(eq(purchase.id, orderPurchase.id), notDeleted(purchase)));
      expect(originalOrder?.amount).toBe(orderMinor);
      const allocations = await db
        .select({
          purchaseId: financialTransactionAllocation.purchaseId,
          amountMinor: financialTransactionAllocation.amountMinor,
        })
        .from(financialTransactionAllocation)
        .where(
          and(
            eq(financialTransactionAllocation.transactionId, charge.id),
            notDeleted(financialTransactionAllocation),
          ),
        );
      expect(allocations).toEqual([
        { purchaseId: bankLumpPurchase.id, amountMinor: 2100n },
      ]);
    },
  );

  it("preserves split ownership denominator, intentional null, and current-state distinct decisions", async () => {
    const db = getDb(ctx.db);
    const member = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic split buyer",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const vendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic split market",
    });
    const ownedCard = await insertFieldsFixture(ctx.db, "financialAccount", {
      name: "Synthetic owned card",
      identity: { kind: "credit_card", network: "visa" },
      ledgerPartyId: member.id,
    });
    const unownedCard = await insertFieldsFixture(ctx.db, "financialAccount", {
      name: "Synthetic unowned card",
      identity: { kind: "credit_card", network: "visa" },
      ledgerPartyId: null,
    });
    const [splitPurchase, explicitPurchase, orderDup, bankDup] =
      await createPurchaseEventRecords(ctx.db, "purchase", [
        {
          vendorId: vendor.id,
          date: "2026-09-14",
          statedTotal: 1000n,
          orderId: "SPLIT-100",
        },
        {
          vendorId: vendor.id,
          date: "2026-09-14",
          statedTotal: 100n,
          orderId: "EXPLICIT-100",
        },
        {
          vendorId: vendor.id,
          date: "2026-09-15",
          statedTotal: 1500n,
          orderId: "DISTINCT-100",
        },
        {
          vendorId: vendor.id,
          date: "2026-09-16",
          statedTotal: null,
        },
      ]);
    if (!splitPurchase || !explicitPurchase || !orderDup || !bankDup)
      throw new Error("Missing synthetic split Purchases");

    const [txOwned, txUnowned, txDup] = await Promise.all([
      seedBankTransaction(ctx.db, {
        accountId: ownedCard.id,
        merchant: "Synthetic split market",
        kind: "purchase",
        status: "posted",
        postedDate: "2026-09-14",
        amount: 500n,
      }),
      seedBankTransaction(ctx.db, {
        accountId: unownedCard.id,
        merchant: "Synthetic split market",
        kind: "purchase",
        status: "posted",
        postedDate: "2026-09-14",
        amount: 500n,
      }),
      seedBankTransaction(ctx.db, {
        accountId: ownedCard.id,
        merchant: "Synthetic split market",
        kind: "purchase",
        status: "posted",
        postedDate: "2026-09-16",
        amount: 1550n,
      }),
    ]);

    const [splitExp, explicitExp, _orderExp, _bankExp] =
      await createPurchaseEventRecords(ctx.db, "expense", [
        {
          purchaseId: splitPurchase.id,
          date: "2026-09-14",
          name: "Split funded line",
          cost: 1000n,
          costType: "materials",
          trade: "other",
          economicRole: "vendor",
          lineKind: "principal",
          lineBasis: "item_line",
        },
        {
          purchaseId: explicitPurchase.id,
          date: "2026-09-14",
          name: "Intentional null line",
          cost: 100n,
          costType: "materials",
          trade: "other",
          economicRole: "vendor",
          lineKind: "principal",
          lineBasis: "item_line",
        },
        {
          purchaseId: orderDup.id,
          date: "2026-09-15",
          name: "Distinct test line",
          cost: 1500n,
          costType: "materials",
          trade: "other",
          economicRole: "vendor",
          lineKind: "principal",
          lineBasis: "item_line",
        },
        {
          purchaseId: bankDup.id,
          date: "2026-09-16",
          name: "Synthetic split market",
          cost: 1550n,
          costType: "materials",
          trade: "other",
          economicRole: "vendor",
          lineKind: "principal",
          lineBasis: "allocation",
          bookingTransactionCode: txDup.shortcode,
        },
      ]);
    if (!splitExp || !explicitExp) throw new Error("Missing split Expenses");

    await db.insert(financialTransactionAllocation).values([
      {
        transactionId: txOwned.id,
        purchaseId: splitPurchase.id,
        amountMinor: 500n,
      },
      {
        transactionId: txUnowned.id,
        purchaseId: splitPurchase.id,
        amountMinor: 500n,
      },
      {
        transactionId: txDup.id,
        purchaseId: bankDup.id,
        amountMinor: 1550n,
      },
    ]);
    await db.insert(expenseAttribution).values({
      expenseId: explicitExp.id,
      role: "funder",
      ledgerPartyId: null,
      weight: 1,
    });

    // Split ownership: 50% known + 50% unowned (never overstated as 100%).
    const splitProv = await loadExpenseProvenance(
      { db: ctx.db, actorContext: ctx.actor },
      splitExp.id,
      { entityKind: "expense", entityId: splitExp.shortcode },
      new Map(),
    );
    const splitFunderRole = splitProv.roles.find((r) => r.role === "funder");
    expect(splitFunderRole?.state).toBe("mixed");
    expect(splitFunderRole?.shares).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          partyName: "Synthetic split buyer",
          sharePercent: 50,
        }),
        expect.objectContaining({
          partyName: "Unowned account",
          sharePercent: 50,
        }),
      ]),
    );
    const splitReport = await expenseAttributionSummary(
      ctx.db,
      splitExp.shortcode,
    );
    expect(splitReport.figure).toBe("Account unowned");

    // Intentional null explicit attribution preserves "Unattributed" (not "Unresolved").
    const explicitProv = await loadExpenseProvenance(
      { db: ctx.db, actorContext: ctx.actor },
      explicitExp.id,
      { entityKind: "expense", entityId: explicitExp.shortcode },
      new Map(),
    );
    const explicitFunderRole = explicitProv.roles.find(
      (r) => r.role === "funder",
    );
    expect(explicitFunderRole?.shares).toEqual([
      expect.objectContaining({
        partyName: "Unattributed",
        sharePercent: 100,
        amountMinor: 100,
      }),
    ]);

    // Deleted party in explicit attribution retains "Deleted party" and canonical cents.
    const deletedParty = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic deleted party",
      kind: "member",
      deletedAt: new Date(),
    });
    const [deletedPartyExp] = await createPurchaseEventRecords(
      ctx.db,
      "expense",
      [
        {
          purchaseId: explicitPurchase.id,
          date: "2026-09-14",
          name: "Deleted party line",
          cost: 250n,
          costType: "materials",
          trade: "other",
          economicRole: "vendor",
          lineKind: "principal",
          lineBasis: "item_line",
        },
      ],
    );
    if (!deletedPartyExp) throw new Error("Missing deleted party Expense");
    await db.insert(expenseAttribution).values({
      expenseId: deletedPartyExp.id,
      role: "funder",
      ledgerPartyId: deletedParty.id,
      weight: 1,
    });
    const deletedProv = await loadExpenseProvenance(
      { db: ctx.db, actorContext: ctx.actor },
      deletedPartyExp.id,
      { entityKind: "expense", entityId: deletedPartyExp.shortcode },
      new Map(),
    );
    expect(deletedProv.roles.find((r) => r.role === "funder")?.shares).toEqual([
      expect.objectContaining({
        partyName: "Deleted party",
        sharePercent: 100,
        amountMinor: 250,
      }),
    ]);

    // Current-state distinct decision hides pair while active, and shows it again once superseded.
    const [firstId, secondId] = [orderDup.id, bankDup.id].sort();
    await db.insert(decision).values({
      channel: "identity",
      subject: `purchase:${firstId}`,
      slot: `purchase:${secondId}`,
      field: "identity",
      other: `purchase:${secondId}`,
      kind: "distinct",
      actorKind: "member",
      actorId: ctx.actor.userId,
    });
    expect(
      (await findUnsettledOrdersWithBankDuplicates(ctx.db)).some(
        (p) => p.orderPurchaseId === orderDup.shortcode,
      ),
    ).toBe(false);
    await db.insert(decision).values({
      channel: "identity",
      subject: `purchase:${firstId}`,
      slot: `purchase:${secondId}`,
      field: "identity",
      other: `purchase:${secondId}`,
      kind: "same",
      actorKind: "member",
      actorId: ctx.actor.userId,
    });
    expect(
      (await findUnsettledOrdersWithBankDuplicates(ctx.db)).some(
        (p) => p.orderPurchaseId === orderDup.shortcode,
      ),
    ).toBe(true);
  });

  it("allows revision with released decisions and preserved product-only edits, while refusing removed metadata-assigned or cost-edited lines", async () => {
    const db = getDb(ctx.db);
    const grocer = "Synthetic revision guard grocer";
    const orderDate = "2026-10-05";
    const postDate = "2026-10-06";
    const member = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic guard buyer",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const vendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: grocer,
    });
    const keptProduct = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic Kept Greens",
    });
    const swappedProduct = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic Swapped Citrus",
    });
    const account = await insertFieldsFixture(ctx.db, "financialAccount", {
      name: "Synthetic guard card",
      identity: { kind: "credit_card", network: "amex" },
      cardNumbers: [
        {
          last4: "4210",
          kind: "primary",
          validFrom: null,
          validTo: null,
          note: null,
        },
      ],
      ledgerPartyId: member.id,
    });

    async function seedPair(
      orderNumber: string,
      settledMinor: bigint,
      suffix: string,
      estHex: string,
      finalHex: string,
    ) {
      const [orderPur, lumpPur] = await createPurchaseEventRecords(
        ctx.db,
        "purchase",
        [
          {
            vendorId: vendor.id,
            date: orderDate,
            statedTotal: 1000n,
            orderId: orderNumber,
            purchaserOverrideId: member.id,
          },
          {
            vendorId: vendor.id,
            date: postDate,
            statedTotal: null,
            purchaserOverrideId: member.id,
          },
        ],
      );
      if (!orderPur || !lumpPur) throw new Error("Missing synthetic Purchases");
      const charge = await seedBankTransaction(ctx.db, {
        accountId: account.id,
        merchant: grocer,
        kind: "purchase",
        status: "posted",
        postedDate: postDate,
        amount: settledMinor,
      });
      const [keptLine, swappedLine] = await createPurchaseEventRecords(
        ctx.db,
        "expense",
        [
          {
            purchaseId: orderPur.id,
            date: orderDate,
            name: "Kept Greens",
            cost: 400n,
            productId: keptProduct.id,
            productQuantity: 1,
            costType: "materials",
            trade: "other",
            economicRole: "vendor",
            lineKind: "principal",
            lineBasis: "item_line",
          },
          {
            purchaseId: orderPur.id,
            date: orderDate,
            name: "Original Citrus",
            cost: 600n,
            productId: swappedProduct.id,
            productQuantity: 1,
            costType: "materials",
            trade: "other",
            economicRole: "vendor",
            lineKind: "principal",
            lineBasis: "item_line",
          },
          {
            purchaseId: lumpPur.id,
            date: postDate,
            name: grocer,
            cost: settledMinor,
            costType: "materials",
            trade: "other",
            economicRole: "vendor",
            lineKind: "principal",
            lineBasis: "allocation",
            bookingTransactionCode: charge.shortcode,
          },
        ],
      );
      if (!keptLine || !swappedLine)
        throw new Error("Missing synthetic Expenses");
      await db.insert(financialTransactionAllocation).values({
        transactionId: charge.id,
        purchaseId: lumpPur.id,
        amountMinor: settledMinor,
      });
      const orderKey = `${vendor.id}/order/${orderNumber}`;
      const estimateCandidate: ExtractedOrderCandidate = {
        merchant: grocer,
        orderId: orderNumber,
        orderedAt: orderDate,
        printedGrandTotal: 10,
        currency: "USD",
        sourceEvent: "confirmation",
        lines: [
          {
            title: "Kept Greens",
            amount: 4,
            quantity: 1,
            costType: "materials",
            lineKind: "principal",
          },
          {
            title: "Original Citrus",
            amount: 6,
            quantity: 1,
            costType: "materials",
            lineKind: "principal",
          },
        ],
        payments: [],
        shipments: [],
      };
      const estimateObsId = randomUUID();
      await db.insert(sourceOrderObservation).values({
        id: estimateObsId,
        sourceKind: "mail_message",
        sourceExternalKey: `gmail:guard:est:${suffix}`,
        orderKey,
        purchaseId: orderPur.id,
        vendorId: vendor.id,
        checksum: estHex.repeat(64),
        contentFingerprint: estHex.repeat(64),
        extraction: { status: "ready", candidate: estimateCandidate },
        productBindings: [],
        ledgerPartyId: member.id,
        factKeys: [
          `row:SourceOrderObservation:${estimateObsId}`,
          ...orderObservationFactKeys({
            vendorId: vendor.id,
            sourceKind: "mail_message",
            sourceExternalKey: `gmail:guard:est:${suffix}`,
            sourceClaimId: null,
            ledgerPartyId: member.id,
            orderKey,
            extraction: { status: "ready", candidate: estimateCandidate },
          }),
        ],
      });
      const finalCandidate: ExtractedOrderCandidate = {
        merchant: grocer,
        orderId: orderNumber,
        orderedAt: orderDate,
        printedGrandTotal: Number(settledMinor) / 100,
        currency: "USD",
        sourceEvent: "confirmation",
        lines: [
          {
            title: "Kept Greens",
            amount: 3.5,
            quantity: 1,
            costType: "materials",
            lineKind: "principal",
          },
          {
            title: "Replacement Citrus",
            amount: (Number(settledMinor) - 350) / 100,
            quantity: 1,
            costType: "materials",
            lineKind: "principal",
          },
        ],
        payments: [
          {
            amount: Number(settledMinor) / 100,
            tender: "card",
            cardLastFour: "4210",
            chargedAt: `${orderDate}T12:00:00Z`,
          },
        ],
        shipments: [],
      };
      const finalObsId = randomUUID();
      const [finalObs] = await db
        .insert(sourceOrderObservation)
        .values({
          id: finalObsId,
          sourceKind: "mail_message",
          sourceExternalKey: `gmail:guard:final:${suffix}`,
          orderKey,
          vendorId: vendor.id,
          checksum: finalHex.repeat(64),
          contentFingerprint: finalHex.repeat(64),
          extraction: { status: "ready", candidate: finalCandidate },
          productBindings: [
            { lineIndex: 0, productId: keptProduct.id },
            { lineIndex: 1, productId: null },
          ],
          ledgerPartyId: member.id,
          factKeys: [
            `row:SourceOrderObservation:${finalObsId}`,
            ...orderObservationFactKeys({
              vendorId: vendor.id,
              sourceKind: "mail_message",
              sourceExternalKey: `gmail:guard:final:${suffix}`,
              sourceClaimId: null,
              ledgerPartyId: member.id,
              orderKey,
              extraction: { status: "ready", candidate: finalCandidate },
            }),
          ],
        })
        .returning();
      return { orderPur, lumpPur, keptLine, swappedLine, finalObs: finalObs! };
    }

    // 1. Preserved product-only audit/decision on surviving line + released category decision on swapped line -> succeeds.
    const okCase = await seedPair("GUARD-OK", 1120n, "ok", "1", "2");
    await db.insert(auditLog).values({
      entityKind: "expense",
      entityId: okCase.keptLine.id,
      action: "update",
      channel: "api",
      userId: ctx.actor.userId,
      changes: { productId: { from: null, to: keptProduct.id } },
    });
    await db.insert(decision).values([
      {
        channel: "assignment",
        subject: `expense:${okCase.keptLine.id}`,
        slot: "productId",
        field: "productId",
        kind: "set",
        value: keptProduct.id,
        actorKind: "member",
        actorId: ctx.actor.userId,
      },
      {
        channel: "assignment",
        subject: `expense:${okCase.swappedLine.id}`,
        slot: "spendingCategoryId",
        field: "spendingCategoryId",
        kind: "release",
        value: null,
        actorKind: "member",
        actorId: ctx.actor.userId,
      },
    ]);
    const okOutcome = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: okCase.finalObs.id },
      { actor: ctx.actor },
    );
    expect(okOutcome).toMatchObject({
      kind: "merged_duplicate",
      purchaseId: okCase.orderPur.id,
      mergedPurchaseId: okCase.lumpPur.id,
    });
    const [okKeptAfter] = await db
      .select()
      .from(expense)
      .where(inArray(expense.id, [okCase.keptLine.id]));
    expect(okKeptAfter?.cost).toBe(350n);
    expect(okKeptAfter?.productId).toBe(keptProduct.id);

    // 2. Active product assignment on a removed (substituted) line -> refused.
    const removedAssigned = await seedPair("GUARD-DEL", 1130n, "del", "3", "4");
    await db.insert(decision).values({
      channel: "assignment",
      subject: `expense:${removedAssigned.swappedLine.id}`,
      slot: "productId",
      field: "productId",
      kind: "set",
      value: swappedProduct.id,
      actorKind: "member",
      actorId: ctx.actor.userId,
    });
    const delOutcome = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: removedAssigned.finalObs.id },
      { actor: ctx.actor },
    );
    expect(delOutcome).toMatchObject({
      kind: "conservation_mismatch",
      reason: "bank_duplicate_amount_mismatch",
    });

    // 3. Non-system cost edit on surviving line -> refused.
    const costEdited = await seedPair("GUARD-COST", 1140n, "cost", "5", "6");
    await db.insert(auditLog).values({
      entityKind: "expense",
      entityId: costEdited.keptLine.id,
      action: "update",
      channel: "api",
      userId: ctx.actor.userId,
      changes: { cost: { from: "400", to: "410" } },
    });
    const costOutcome = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: costEdited.finalObs.id },
      { actor: ctx.actor },
    );
    expect(costOutcome).toMatchObject({
      kind: "conservation_mismatch",
      reason: "bank_duplicate_amount_mismatch",
    });

    // 4. Non-financial importReview decision, agent productQuantity decision,
    // and acceptedSourceProduct audit entry do NOT strictly block revision.
    const nonFinancialCase = await seedPair(
      "GUARD-NONFIN",
      1150n,
      "nonfin",
      "7",
      "8",
    );
    await db.insert(auditLog).values({
      entityKind: "expense",
      entityId: nonFinancialCase.keptLine.id,
      action: "update",
      channel: "mcp",
      userId: ctx.actor.userId,
      changes: {
        acceptedSourceProduct: { from: null, to: "src-prod-1" },
      },
    });
    await db.insert(decision).values([
      {
        channel: "assignment",
        subject: `expense:${nonFinancialCase.keptLine.id}`,
        slot: "productQuantity",
        field: "productQuantity",
        kind: "set",
        value: 1,
        actorKind: "agent",
        actorId: null,
      },
      {
        channel: "assignment",
        subject: `expense:${nonFinancialCase.swappedLine.id}`,
        slot: "work:import-review:legacy-1",
        field: "importReview",
        kind: "set",
        value: "reviewed",
        actorKind: "member",
        actorId: ctx.actor.userId,
      },
    ]);
    const nonFinancialOutcome = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: nonFinancialCase.finalObs.id },
      { actor: ctx.actor },
    );
    expect(nonFinancialOutcome).toMatchObject({
      kind: "merged_duplicate",
      purchaseId: nonFinancialCase.orderPur.id,
      mergedPurchaseId: nonFinancialCase.lumpPur.id,
    });

    // 5. Member productQuantity decision remains strictly protected.
    const memberQtyCase = await seedPair(
      "GUARD-MEMQTY",
      1160n,
      "memqty",
      "9",
      "a",
    );
    await db.insert(decision).values({
      channel: "assignment",
      subject: `expense:${memberQtyCase.keptLine.id}`,
      slot: "productQuantity",
      field: "productQuantity",
      kind: "set",
      value: 2,
      actorKind: "member",
      actorId: ctx.actor.userId,
    });
    const memberQtyOutcome = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: memberQtyCase.finalObs.id },
      { actor: ctx.actor },
    );
    expect(memberQtyOutcome).toMatchObject({
      kind: "conservation_mismatch",
      reason: "bank_duplicate_amount_mismatch",
    });
  });

  it("folds a foreign-currency order onto a USD bank lump within FX tolerance and snaps FX costs", async () => {
    const db = getDb(ctx.db);
    const member = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic traveler",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const vendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic transit service",
    });
    const card = await insertFieldsFixture(ctx.db, "financialAccount", {
      name: "Synthetic travel card",
      identity: { kind: "credit_card", network: "visa" },
      ledgerPartyId: member.id,
    });
    const fxDate = "2026-08-10";
    // Seed cached ECB rate 1 EUR = 1.10 USD (18.00 EUR -> $19.80 estimated USD).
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

    // Case A: Existing ECB-estimated foreign Purchase ($19.80) + posted USD bank lump ($20.15, +$0.35 within ±3%).
    const [fxSurvivor, fxLump] = await createPurchaseEventRecords(
      ctx.db,
      "purchase",
      [
        {
          vendorId: vendor.id,
          date: fxDate,
          orderId: "SYN-FX-MERGE-1",
          statedTotal: 1_980n,
          sourceCurrency: "EUR",
          sourceStatedTotalMinor: 1_800,
          fxStatus: "estimated",
          fxRate: 1.1,
          fxRateDate: fxDate,
          purchaserOverrideId: member.id,
        },
        {
          vendorId: vendor.id,
          date: "2026-08-11",
          statedTotal: 2_015n,
          purchaserOverrideId: member.id,
        },
      ],
      ctx.actor,
    );
    const fxTx = await seedBankTransaction(ctx.db, {
      accountId: card.id,
      transactionDate: fxDate,
      postedDate: "2026-08-11",
      amount: 2_015n,
      status: "posted",
      kind: "purchase",
      merchant: vendor.name,
    });
    await createPurchaseEventRecords(
      ctx.db,
      "expense",
      [
        {
          purchaseId: fxSurvivor!.id,
          name: "Base fare",
          cost: 1_650n,
          sourceCurrency: "EUR",
          sourceCostMinor: 1_500,
          date: fxDate,
          lineBasis: "item_line",
          lineKind: "principal",
          costType: "services",
          economicRole: "vendor",
        },
        {
          purchaseId: fxSurvivor!.id,
          name: "Booking fee",
          cost: 330n,
          sourceCurrency: "EUR",
          sourceCostMinor: 300,
          date: fxDate,
          lineBasis: "item_line",
          lineKind: "fee",
          costType: "services",
          economicRole: "vendor",
        },
        {
          purchaseId: fxLump!.id,
          name: vendor.name,
          cost: 2_015n,
          date: "2026-08-11",
          lineBasis: "allocation",
          lineKind: "principal",
          costType: "services",
          economicRole: "vendor",
          bookingTransactionCode: fxTx.shortcode,
        },
      ],
      ctx.actor,
    );
    await db.insert(financialTransactionAllocation).values({
      transactionId: fxTx.id,
      purchaseId: fxLump!.id,
      amountMinor: 2_015n,
    });
    const fxOrderKey = `order:${vendor.id}:SYN-FX-MERGE-1`;
    const fxCandidate: ExtractedOrderCandidate = {
      merchant: vendor.name,
      orderId: "SYN-FX-MERGE-1",
      orderedAt: fxDate,
      printedGrandTotal: 18,
      currency: "EUR",
      sourceEvent: "confirmation",
      lines: [
        {
          title: "Base fare",
          amount: 15,
          quantity: 1,
          costType: "services",
          lineKind: "principal",
        },
        {
          title: "Booking fee",
          amount: 3,
          quantity: 1,
          costType: "services",
          lineKind: "fee",
        },
      ],
      payments: [
        { amount: 18, tender: "card", chargedAt: `${fxDate}T10:00:00Z` },
      ],
      shipments: [],
    };
    const fxObsId = randomUUID();
    const [fxObs] = await db
      .insert(sourceOrderObservation)
      .values({
        id: fxObsId,
        sourceKind: "mail_message",
        sourceExternalKey: "gmail:fx-merge:1",
        orderKey: fxOrderKey,
        vendorId: vendor.id,
        purchaseId: fxSurvivor!.id,
        checksum: "b".repeat(64),
        contentFingerprint: "b".repeat(64),
        extraction: { status: "ready", candidate: fxCandidate },
        productBindings: [],
        ledgerPartyId: member.id,
        factKeys: [
          `row:SourceOrderObservation:${fxObsId}`,
          ...orderObservationFactKeys({
            vendorId: vendor.id,
            sourceKind: "mail_message",
            sourceExternalKey: "gmail:fx-merge:1",
            sourceClaimId: null,
            ledgerPartyId: member.id,
            orderKey: fxOrderKey,
            extraction: { status: "ready", candidate: fxCandidate },
          }),
        ],
      })
      .returning();

    const fxOutcome = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: fxObs!.id },
      { actor: ctx.actor },
    );
    expect(fxOutcome).toMatchObject({
      kind: "merged_duplicate",
      purchaseId: fxSurvivor!.id,
      mergedPurchaseId: fxLump!.id,
    });
    const [survivorAfter] = await db
      .select()
      .from(purchase)
      .where(eq(purchase.id, fxSurvivor!.id));
    expect(survivorAfter?.statedTotal).toBe(2_015n);
    expect(survivorAfter?.fxStatus).toBe("settled");
    const liveFxExpenses = await db
      .select()
      .from(expense)
      .where(and(eq(expense.purchaseId, fxSurvivor!.id), notDeleted(expense)));
    expect(liveFxExpenses).toHaveLength(2);
    expect(liveFxExpenses.every((row) => row.lineBasis === "item_line")).toBe(
      true,
    );
    expect(
      liveFxExpenses.reduce((sum, row) => sum + (row.cost ?? 0n), 0n),
    ).toBe(2_015n);
    const liveFxAllocs = await db
      .select()
      .from(financialTransactionAllocation)
      .where(
        and(
          eq(financialTransactionAllocation.purchaseId, fxSurvivor!.id),
          notDeleted(financialTransactionAllocation),
        ),
      );
    expect(liveFxAllocs).toHaveLength(1);
    expect(liveFxAllocs[0]?.amountMinor).toBe(2_015n);

    // Case B: USD bank lump ($20.15) arrives FIRST, foreign order (18.00 EUR) arrives SECOND -> enriches & snaps.
    const [bankFirstLump] = await createPurchaseEventRecords(
      ctx.db,
      "purchase",
      [
        {
          vendorId: vendor.id,
          date: "2026-08-12",
          statedTotal: 2_015n,
          purchaserOverrideId: member.id,
        },
      ],
      ctx.actor,
    );
    const bankFirstTx = await seedBankTransaction(ctx.db, {
      accountId: card.id,
      transactionDate: "2026-08-12",
      postedDate: "2026-08-12",
      amount: 2_015n,
      status: "posted",
      kind: "purchase",
      merchant: vendor.name,
    });
    await createPurchaseEventRecords(
      ctx.db,
      "expense",
      [
        {
          purchaseId: bankFirstLump!.id,
          name: vendor.name,
          cost: 2_015n,
          date: "2026-08-12",
          lineBasis: "allocation",
          lineKind: "principal",
          costType: "services",
          economicRole: "vendor",
          bookingTransactionCode: bankFirstTx.shortcode,
        },
      ],
      ctx.actor,
    );
    await db.insert(financialTransactionAllocation).values({
      transactionId: bankFirstTx.id,
      purchaseId: bankFirstLump!.id,
      amountMinor: 2_015n,
    });
    const enrichKey = `order:${vendor.id}:SYN-FX-ENRICH-2`;
    const enrichCandidate: ExtractedOrderCandidate = {
      ...fxCandidate,
      orderId: "SYN-FX-ENRICH-2",
    };
    const enrichObsId = randomUUID();
    const [enrichObs] = await db
      .insert(sourceOrderObservation)
      .values({
        id: enrichObsId,
        sourceKind: "mail_message",
        sourceExternalKey: "gmail:fx-enrich:2",
        orderKey: enrichKey,
        vendorId: vendor.id,
        checksum: "c".repeat(64),
        contentFingerprint: "c".repeat(64),
        extraction: { status: "ready", candidate: enrichCandidate },
        productBindings: [],
        ledgerPartyId: member.id,
        factKeys: [
          `row:SourceOrderObservation:${enrichObsId}`,
          ...orderObservationFactKeys({
            vendorId: vendor.id,
            sourceKind: "mail_message",
            sourceExternalKey: "gmail:fx-enrich:2",
            sourceClaimId: null,
            ledgerPartyId: member.id,
            orderKey: enrichKey,
            extraction: { status: "ready", candidate: enrichCandidate },
          }),
        ],
      })
      .returning();

    const enrichOutcome = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: enrichObs!.id },
      { actor: ctx.actor },
    );
    expect(enrichOutcome).toMatchObject({
      kind: "enriched_bank_purchase",
      purchaseId: bankFirstLump!.id,
    });
    const [enrichedPur] = await db
      .select()
      .from(purchase)
      .where(eq(purchase.id, bankFirstLump!.id));
    expect(enrichedPur?.sourceCurrency).toBe("EUR");
    expect(enrichedPur?.statedTotal).toBe(2_015n);
    expect(enrichedPur?.fxStatus).toBe("settled");
    const enrichReceipts = await db
      .select({ changes: auditLog.changes })
      .from(auditLog)
      .where(
        and(
          eq(auditLog.entityId, bankFirstLump!.id),
          eq(auditLog.action, "update"),
        ),
      );
    expect(
      enrichReceipts.filter((row) => row.changes?.sourceCurrency),
    ).toMatchObject([
      {
        changes: {
          sourceCurrency: { from: null, to: "EUR" },
          fxStatus: { from: null, to: "estimated" },
        },
      },
    ]);
    const enrichedExpenses = await db
      .select()
      .from(expense)
      .where(
        and(eq(expense.purchaseId, bankFirstLump!.id), notDeleted(expense)),
      );
    expect(enrichedExpenses).toHaveLength(2);
    expect(
      enrichedExpenses.reduce((sum, row) => sum + (row.cost ?? 0n), 0n),
    ).toBe(2_015n);
  });

  it("folds a stored_value + card-residual bank lump without double-counting or amount mismatch", async () => {
    const db = getDb(ctx.db);
    const member = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic commuter",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const vendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic rideshare",
    });
    const card = await insertFieldsFixture(ctx.db, "financialAccount", {
      name: "Synthetic commuter card",
      identity: { kind: "credit_card", network: "visa" },
      ledgerPartyId: member.id,
    });
    const rideDate = "2026-08-22";

    // Itemized order Purchase ($23.45 = $15.00 stored_value + $8.45 card) + posted card lump ($8.45).
    const [orderPur, cardLumpPur] = await createPurchaseEventRecords(
      ctx.db,
      "purchase",
      [
        {
          vendorId: vendor.id,
          date: rideDate,
          orderId: "SYN-SPLIT-100",
          statedTotal: 2_345n,
          purchaserOverrideId: member.id,
        },
        {
          vendorId: vendor.id,
          date: "2026-08-23",
          statedTotal: 845n,
          purchaserOverrideId: member.id,
        },
      ],
      ctx.actor,
    );
    const cardTx = await seedBankTransaction(ctx.db, {
      accountId: card.id,
      transactionDate: rideDate,
      postedDate: "2026-08-23",
      amount: 845n,
      status: "posted",
      kind: "purchase",
      merchant: vendor.name,
    });
    await createPurchaseEventRecords(
      ctx.db,
      "expense",
      [
        {
          purchaseId: orderPur!.id,
          name: "Trip fare",
          cost: 2_000n,
          date: rideDate,
          lineBasis: "item_line",
          lineKind: "principal",
          costType: "services",
          economicRole: "vendor",
        },
        {
          purchaseId: orderPur!.id,
          name: "Service fee",
          cost: 345n,
          date: rideDate,
          lineBasis: "item_line",
          lineKind: "fee",
          costType: "services",
          economicRole: "vendor",
        },
        {
          purchaseId: cardLumpPur!.id,
          name: vendor.name,
          cost: 845n,
          date: "2026-08-23",
          lineBasis: "allocation",
          lineKind: "principal",
          costType: "services",
          economicRole: "vendor",
          bookingTransactionCode: cardTx.shortcode,
        },
      ],
      ctx.actor,
    );
    await db.insert(financialTransactionAllocation).values({
      transactionId: cardTx.id,
      purchaseId: cardLumpPur!.id,
      amountMinor: 845n,
    });

    const splitKey = `order:${vendor.id}:SYN-SPLIT-100`;
    const splitCandidate: ExtractedOrderCandidate = {
      merchant: vendor.name,
      orderId: "SYN-SPLIT-100",
      orderedAt: rideDate,
      printedGrandTotal: 23.45,
      currency: "USD",
      sourceEvent: "confirmation",
      lines: [
        {
          title: "Trip fare",
          amount: 20,
          quantity: 1,
          costType: "services",
          lineKind: "principal",
        },
        {
          title: "Service fee",
          amount: 3.45,
          quantity: 1,
          costType: "services",
          lineKind: "fee",
        },
      ],
      payments: [
        { amount: 15, tender: "stored_value" },
        { amount: 8.45, tender: "card", chargedAt: `${rideDate}T14:00:00Z` },
      ],
      shipments: [],
    };
    const splitObsId = randomUUID();
    const [splitObs] = await db
      .insert(sourceOrderObservation)
      .values({
        id: splitObsId,
        sourceKind: "mail_message",
        sourceExternalKey: "gmail:split-fold:1",
        orderKey: splitKey,
        vendorId: vendor.id,
        purchaseId: orderPur!.id,
        checksum: "d".repeat(64),
        contentFingerprint: "d".repeat(64),
        extraction: { status: "ready", candidate: splitCandidate },
        productBindings: [],
        ledgerPartyId: member.id,
        factKeys: [
          `row:SourceOrderObservation:${splitObsId}`,
          ...orderObservationFactKeys({
            vendorId: vendor.id,
            sourceKind: "mail_message",
            sourceExternalKey: "gmail:split-fold:1",
            sourceClaimId: null,
            ledgerPartyId: member.id,
            orderKey: splitKey,
            extraction: { status: "ready", candidate: splitCandidate },
          }),
        ],
      })
      .returning();

    const splitOutcome = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: splitObs!.id },
      { actor: ctx.actor },
    );
    expect(splitOutcome).toMatchObject({
      kind: "merged_duplicate",
      purchaseId: orderPur!.id,
      mergedPurchaseId: cardLumpPur!.id,
    });
    const liveSplitExpenses = await db
      .select()
      .from(expense)
      .where(and(eq(expense.purchaseId, orderPur!.id), notDeleted(expense)));
    expect(liveSplitExpenses).toHaveLength(2);
    expect(
      liveSplitExpenses.every((row) => row.lineBasis === "item_line"),
    ).toBe(true);
    expect(
      liveSplitExpenses.reduce((sum, row) => sum + (row.cost ?? 0n), 0n),
    ).toBe(2_345n);
    const liveSplitAllocs = await db
      .select()
      .from(financialTransactionAllocation)
      .where(
        and(
          eq(financialTransactionAllocation.purchaseId, orderPur!.id),
          notDeleted(financialTransactionAllocation),
        ),
      );
    expect(liveSplitAllocs).toHaveLength(1);
    expect(liveSplitAllocs[0]?.amountMinor).toBe(845n);
  });

  it("persists atomic USD shares on FX enrichment even if post-commit snap is skipped, and enforces FX & split write-boundary guards", async () => {
    const db = getDb(ctx.db);
    const member = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic guard traveler",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const vendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic guard carrier",
    });
    const card = await insertFieldsFixture(ctx.db, "financialAccount", {
      name: "Synthetic guard card",
      identity: { kind: "credit_card", network: "visa" },
      ledgerPartyId: member.id,
    });
    const wallet = await insertFieldsFixture(ctx.db, "financialAccount", {
      name: "Synthetic guard wallet",
      identity: { kind: "stored_value" },
      ledgerPartyId: member.id,
      providerVendorId: vendor.id,
    });
    const fxDate = "2026-09-04";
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

    // P1 #1: Even when snapForeignPurchasesFxAfterCommit is a no-op, bank-first FX enrichment
    // persists proportional USD costs atomically inside the transaction (never cost: null).
    const snapSpy = vi
      .spyOn(fxSnap, "snapForeignPurchasesFxAfterCommit")
      .mockResolvedValue(undefined);
    try {
      const [atomicLump] = await createPurchaseEventRecords(
        ctx.db,
        "purchase",
        [
          {
            vendorId: vendor.id,
            date: fxDate,
            statedTotal: 2_015n,
            purchaserOverrideId: member.id,
          },
        ],
        ctx.actor,
      );
      const atomicTx = await seedBankTransaction(ctx.db, {
        accountId: card.id,
        transactionDate: fxDate,
        postedDate: fxDate,
        amount: 2_015n,
        status: "posted",
        kind: "purchase",
        merchant: vendor.name,
      });
      await createPurchaseEventRecords(
        ctx.db,
        "expense",
        [
          {
            purchaseId: atomicLump!.id,
            name: vendor.name,
            cost: 2_015n,
            date: fxDate,
            lineBasis: "allocation",
            lineKind: "principal",
            costType: "services",
            economicRole: "vendor",
            bookingTransactionCode: atomicTx.shortcode,
          },
        ],
        ctx.actor,
      );
      await db.insert(financialTransactionAllocation).values({
        transactionId: atomicTx.id,
        purchaseId: atomicLump!.id,
        amountMinor: 2_015n,
      });
      const atomicCandidate: ExtractedOrderCandidate = {
        merchant: vendor.name,
        orderId: "SYN-FX-ATOMIC-1",
        orderedAt: fxDate,
        printedGrandTotal: 18,
        currency: "EUR",
        sourceEvent: "confirmation",
        lines: [
          {
            title: "Base fare",
            amount: 15,
            quantity: 1,
            costType: "services",
            lineKind: "principal",
          },
          {
            title: "Service fee",
            amount: 3,
            quantity: 1,
            costType: "services",
            lineKind: "fee",
          },
        ],
        payments: [
          { amount: 18, tender: "card", chargedAt: `${fxDate}T10:00:00Z` },
        ],
        shipments: [],
      };
      const atomicObsId = randomUUID();
      const [atomicObs] = await db
        .insert(sourceOrderObservation)
        .values({
          id: atomicObsId,
          sourceKind: "mail_message",
          sourceExternalKey: "gmail:fx-atomic:1",
          orderKey: `order:${vendor.id}:SYN-FX-ATOMIC-1`,
          vendorId: vendor.id,
          checksum: "e".repeat(64),
          contentFingerprint: "e".repeat(64),
          extraction: { status: "ready", candidate: atomicCandidate },
          productBindings: [],
          ledgerPartyId: member.id,
          factKeys: [
            `row:SourceOrderObservation:${atomicObsId}`,
            ...orderObservationFactKeys({
              vendorId: vendor.id,
              sourceKind: "mail_message",
              sourceExternalKey: "gmail:fx-atomic:1",
              sourceClaimId: null,
              ledgerPartyId: member.id,
              orderKey: `order:${vendor.id}:SYN-FX-ATOMIC-1`,
              extraction: { status: "ready", candidate: atomicCandidate },
            }),
          ],
        })
        .returning();

      const atomicOutcome = await reconcilePurchaseOrder(
        ctx.db,
        { kind: "order", observationId: atomicObs!.id },
        { actor: ctx.actor },
      );
      expect(atomicOutcome).toMatchObject({
        kind: "enriched_bank_purchase",
        purchaseId: atomicLump!.id,
      });
      const atomicLines = await db
        .select()
        .from(expense)
        .where(
          and(eq(expense.purchaseId, atomicLump!.id), notDeleted(expense)),
        );
      expect(
        atomicLines
          .map(({ name, cost }) => ({ name, cost }))
          .sort((a, b) => a.name.localeCompare(b.name)),
      ).toEqual([
        { name: "Base fare", cost: 1679n },
        { name: "Service fee", cost: 336n },
      ]);
    } finally {
      snapSpy.mockRestore();
    }

    // P1 #2: Mixed-currency survivor (USD-native line + EUR line) must NOT FX-fold.
    const [mixedSurvivor, mixedLump] = await createPurchaseEventRecords(
      ctx.db,
      "purchase",
      [
        {
          vendorId: vendor.id,
          date: fxDate,
          orderId: "SYN-FX-MIXED-2",
          statedTotal: 1_980n,
          sourceCurrency: "EUR",
          sourceStatedTotalMinor: 1_800,
          fxStatus: "estimated",
          purchaserOverrideId: member.id,
        },
        {
          vendorId: vendor.id,
          date: fxDate,
          statedTotal: 2_015n,
          purchaserOverrideId: member.id,
        },
      ],
      ctx.actor,
    );
    const mixedTx = await seedBankTransaction(ctx.db, {
      accountId: card.id,
      transactionDate: fxDate,
      postedDate: fxDate,
      amount: 2_015n,
      status: "posted",
      kind: "purchase",
      merchant: vendor.name,
    });
    await createPurchaseEventRecords(
      ctx.db,
      "expense",
      [
        {
          purchaseId: mixedSurvivor!.id,
          name: "Foreign leg",
          cost: 1_650n,
          sourceCurrency: "EUR",
          sourceCostMinor: 1_500,
          date: fxDate,
          lineBasis: "item_line",
          lineKind: "principal",
          costType: "services",
          economicRole: "vendor",
        },
        {
          purchaseId: mixedSurvivor!.id,
          name: "USD-native fee",
          cost: 330n,
          sourceCurrency: null,
          sourceCostMinor: null,
          date: fxDate,
          lineBasis: "item_line",
          lineKind: "fee",
          costType: "services",
          economicRole: "vendor",
        },
        {
          purchaseId: mixedLump!.id,
          name: vendor.name,
          cost: 2_015n,
          date: fxDate,
          lineBasis: "allocation",
          lineKind: "principal",
          costType: "services",
          economicRole: "vendor",
          bookingTransactionCode: mixedTx.shortcode,
        },
      ],
      ctx.actor,
    );
    await db.insert(financialTransactionAllocation).values({
      transactionId: mixedTx.id,
      purchaseId: mixedLump!.id,
      amountMinor: 2_015n,
    });
    const mixedCandidate: ExtractedOrderCandidate = {
      merchant: vendor.name,
      orderId: "SYN-FX-MIXED-2",
      orderedAt: fxDate,
      printedGrandTotal: 18,
      currency: "EUR",
      sourceEvent: "confirmation",
      lines: [
        {
          title: "Foreign leg",
          amount: 18,
          quantity: 1,
          costType: "services",
          lineKind: "principal",
        },
      ],
      payments: [
        { amount: 18, tender: "card", chargedAt: `${fxDate}T10:00:00Z` },
      ],
      shipments: [],
    };
    const mixedObsId = randomUUID();
    const [mixedObs] = await db
      .insert(sourceOrderObservation)
      .values({
        id: mixedObsId,
        sourceKind: "mail_message",
        sourceExternalKey: "gmail:fx-mixed:2",
        orderKey: `order:${vendor.id}:SYN-FX-MIXED-2`,
        vendorId: vendor.id,
        purchaseId: mixedSurvivor!.id,
        checksum: "f".repeat(64),
        contentFingerprint: "f".repeat(64),
        extraction: { status: "ready", candidate: mixedCandidate },
        productBindings: [],
        ledgerPartyId: member.id,
        factKeys: [
          `row:SourceOrderObservation:${mixedObsId}`,
          ...orderObservationFactKeys({
            vendorId: vendor.id,
            sourceKind: "mail_message",
            sourceExternalKey: "gmail:fx-mixed:2",
            sourceClaimId: null,
            ledgerPartyId: member.id,
            orderKey: `order:${vendor.id}:SYN-FX-MIXED-2`,
            extraction: { status: "ready", candidate: mixedCandidate },
          }),
        ],
      })
      .returning();
    const mixedOutcome = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: mixedObs!.id },
      { actor: ctx.actor },
    );
    expect(mixedOutcome).toMatchObject({
      kind: "conservation_mismatch",
      reason: "bank_duplicate_amount_mismatch",
    });

    // P1 #4a: Existing-order FX enrichment refuses a bank lump outside independent FX tolerance ($35 vs $19.80 ECB).
    const [badFxExisting] = await createPurchaseEventRecords(
      ctx.db,
      "purchase",
      [
        {
          vendorId: vendor.id,
          date: fxDate,
          orderId: "SYN-FX-OUTOFBAND-3",
          statedTotal: 3_500n,
          purchaserOverrideId: member.id,
        },
      ],
      ctx.actor,
    );
    const badFxTx = await seedBankTransaction(ctx.db, {
      accountId: card.id,
      transactionDate: fxDate,
      postedDate: fxDate,
      amount: 3_500n,
      status: "posted",
      kind: "purchase",
      merchant: vendor.name,
    });
    await createPurchaseEventRecords(
      ctx.db,
      "expense",
      [
        {
          purchaseId: badFxExisting!.id,
          name: vendor.name,
          cost: 3_500n,
          date: fxDate,
          lineBasis: "allocation",
          lineKind: "principal",
          costType: "services",
          economicRole: "vendor",
          bookingTransactionCode: badFxTx.shortcode,
        },
      ],
      ctx.actor,
    );
    await db.insert(financialTransactionAllocation).values({
      transactionId: badFxTx.id,
      purchaseId: badFxExisting!.id,
      amountMinor: 3_500n,
    });
    const badFxCandidate: ExtractedOrderCandidate = {
      merchant: vendor.name,
      orderId: "SYN-FX-OUTOFBAND-3",
      orderedAt: fxDate,
      printedGrandTotal: 18,
      currency: "EUR",
      sourceEvent: "confirmation",
      lines: [
        {
          title: "Base fare",
          amount: 18,
          quantity: 1,
          costType: "services",
          lineKind: "principal",
        },
      ],
      payments: [
        { amount: 18, tender: "card", chargedAt: `${fxDate}T10:00:00Z` },
      ],
      shipments: [],
    };
    const badFxObsId = randomUUID();
    const [badFxObs] = await db
      .insert(sourceOrderObservation)
      .values({
        id: badFxObsId,
        sourceKind: "mail_message",
        sourceExternalKey: "gmail:fx-oob:3",
        orderKey: `order:${vendor.id}:SYN-FX-OUTOFBAND-3`,
        vendorId: vendor.id,
        checksum: "1".repeat(64),
        contentFingerprint: "1".repeat(64),
        extraction: { status: "ready", candidate: badFxCandidate },
        productBindings: [],
        ledgerPartyId: member.id,
        factKeys: [
          `row:SourceOrderObservation:${badFxObsId}`,
          ...orderObservationFactKeys({
            vendorId: vendor.id,
            sourceKind: "mail_message",
            sourceExternalKey: "gmail:fx-oob:3",
            sourceClaimId: null,
            ledgerPartyId: member.id,
            orderKey: `order:${vendor.id}:SYN-FX-OUTOFBAND-3`,
            extraction: { status: "ready", candidate: badFxCandidate },
          }),
        ],
      })
      .returning();
    const badFxOutcome = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: badFxObs!.id },
      { actor: ctx.actor },
    );
    expect(badFxOutcome).toMatchObject({
      kind: "conservation_mismatch",
      reason: "unpriced_itemized_lines",
    });

    // P1 #4b: Existing-order split enrichment refuses a lump allocated to a stored_value account.
    const [badSplitExisting] = await createPurchaseEventRecords(
      ctx.db,
      "purchase",
      [
        {
          vendorId: vendor.id,
          date: fxDate,
          orderId: "SYN-SPLIT-WALLET-4",
          statedTotal: 845n,
          purchaserOverrideId: member.id,
        },
      ],
      ctx.actor,
    );
    const walletTx = await seedBankTransaction(ctx.db, {
      accountId: wallet.id,
      transactionDate: fxDate,
      postedDate: fxDate,
      amount: 845n,
      status: "posted",
      kind: "purchase",
      merchant: vendor.name,
    });
    await createPurchaseEventRecords(
      ctx.db,
      "expense",
      [
        {
          purchaseId: badSplitExisting!.id,
          name: vendor.name,
          cost: 845n,
          date: fxDate,
          lineBasis: "allocation",
          lineKind: "principal",
          costType: "services",
          economicRole: "vendor",
          bookingTransactionCode: walletTx.shortcode,
        },
      ],
      ctx.actor,
    );
    await db.insert(financialTransactionAllocation).values({
      transactionId: walletTx.id,
      purchaseId: badSplitExisting!.id,
      amountMinor: 845n,
    });
    const badSplitCandidate: ExtractedOrderCandidate = {
      merchant: vendor.name,
      orderId: "SYN-SPLIT-WALLET-4",
      orderedAt: fxDate,
      printedGrandTotal: 23.45,
      currency: "USD",
      sourceEvent: "confirmation",
      lines: [
        {
          title: "Trip fare",
          amount: 23.45,
          quantity: 1,
          costType: "services",
          lineKind: "principal",
        },
      ],
      payments: [
        { amount: 15, tender: "stored_value" },
        { amount: 8.45, tender: "card", chargedAt: `${fxDate}T14:00:00Z` },
      ],
      shipments: [],
    };
    const badSplitObsId = randomUUID();
    const [badSplitObs] = await db
      .insert(sourceOrderObservation)
      .values({
        id: badSplitObsId,
        sourceKind: "mail_message",
        sourceExternalKey: "gmail:split-wallet:4",
        orderKey: `order:${vendor.id}:SYN-SPLIT-WALLET-4`,
        vendorId: vendor.id,
        checksum: "2".repeat(64),
        contentFingerprint: "2".repeat(64),
        extraction: { status: "ready", candidate: badSplitCandidate },
        productBindings: [],
        ledgerPartyId: member.id,
        factKeys: [
          `row:SourceOrderObservation:${badSplitObsId}`,
          ...orderObservationFactKeys({
            vendorId: vendor.id,
            sourceKind: "mail_message",
            sourceExternalKey: "gmail:split-wallet:4",
            sourceClaimId: null,
            ledgerPartyId: member.id,
            orderKey: `order:${vendor.id}:SYN-SPLIT-WALLET-4`,
            extraction: { status: "ready", candidate: badSplitCandidate },
          }),
        ],
      })
      .returning();
    const badSplitOutcome = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: badSplitObs!.id },
      { actor: ctx.actor },
    );
    expect(badSplitOutcome).toMatchObject({
      kind: "conservation_mismatch",
      reason: "split_tender_allocation_mismatch",
    });

    // P1 #1 (equal-total FX mixed coverage): 800c foreign principal + 200c USD-native
    // tax = 1000c survivor vs 1000c posted USD lump must refuse BEFORE folding so
    // snapForeignPurchasesFxAfterCommit cannot reprice the foreign line to 1000c (1200c total).
    const [eqMixedSurvivor, eqMixedLump] = await createPurchaseEventRecords(
      ctx.db,
      "purchase",
      [
        {
          vendorId: vendor.id,
          purchaserOverrideId: member.id,
          orderId: "SYN-FX-EQMIX-5",
          displayLabel: "Synthetic Equal-Total Mixed FX",
          date: fxDate,
          statedTotal: 1_000n,
          sourceCurrency: "EUR",
          sourceStatedTotalMinor: 1_000,
          fxStatus: "estimated",
        },
        {
          vendorId: vendor.id,
          purchaserOverrideId: member.id,
          orderId: null,
          displayLabel: vendor.name,
          date: fxDate,
          statedTotal: 1_000n,
        },
      ],
      ctx.actor,
    );
    const eqMixedTx = await seedBankTransaction(ctx.db, {
      accountId: card.id,
      merchant: vendor.name,
      kind: "purchase",
      status: "posted",
      transactionDate: fxDate,
      postedDate: fxDate,
      amount: 1_000n,
    });
    await createPurchaseEventRecords(
      ctx.db,
      "expense",
      [
        {
          purchaseId: eqMixedSurvivor!.id,
          name: "Foreign principal",
          date: fxDate,
          cost: 800n,
          sourceCurrency: "EUR",
          sourceCostMinor: 800,
          costType: "services",
          trade: "other",
          economicRole: "vendor",
          lineKind: "principal",
          lineBasis: "item_line",
        },
        {
          purchaseId: eqMixedSurvivor!.id,
          name: "USD-native local tax",
          date: fxDate,
          cost: 200n,
          costType: "services",
          trade: "other",
          economicRole: "vendor",
          lineKind: "tax",
          lineBasis: "item_line",
        },
        {
          purchaseId: eqMixedLump!.id,
          name: vendor.name,
          date: fxDate,
          cost: 1_000n,
          costType: "services",
          trade: "other",
          economicRole: "vendor",
          lineKind: "principal",
          lineBasis: "allocation",
          bookingTransactionCode: eqMixedTx.shortcode,
        },
      ],
      ctx.actor,
    );
    await db.insert(financialTransactionAllocation).values({
      transactionId: eqMixedTx.id,
      purchaseId: eqMixedLump!.id,
      amountMinor: 1_000n,
    });
    const eqMixedCandidate: ExtractedOrderCandidate = {
      merchant: vendor.name,
      orderId: "SYN-FX-EQMIX-5",
      orderedAt: fxDate,
      printedGrandTotal: 10,
      currency: "EUR",
      sourceEvent: "confirmation",
      lines: [
        {
          title: "Foreign principal",
          amount: 10,
          quantity: 1,
          costType: "services",
          lineKind: "principal",
        },
      ],
      payments: [
        { amount: 10, tender: "card", chargedAt: `${fxDate}T16:00:00Z` },
      ],
      shipments: [],
    };
    const eqMixedObsId = randomUUID();
    const [eqMixedObs] = await db
      .insert(sourceOrderObservation)
      .values({
        id: eqMixedObsId,
        sourceKind: "mail_message",
        sourceExternalKey: "gmail:fx-eqmix:5",
        orderKey: `order:${vendor.id}:SYN-FX-EQMIX-5`,
        vendorId: vendor.id,
        purchaseId: eqMixedSurvivor!.id,
        checksum: "3".repeat(64),
        contentFingerprint: "3".repeat(64),
        extraction: { status: "ready", candidate: eqMixedCandidate },
        productBindings: [],
        ledgerPartyId: member.id,
        factKeys: [
          `row:SourceOrderObservation:${eqMixedObsId}`,
          ...orderObservationFactKeys({
            vendorId: vendor.id,
            sourceKind: "mail_message",
            sourceExternalKey: "gmail:fx-eqmix:5",
            sourceClaimId: null,
            ledgerPartyId: member.id,
            orderKey: `order:${vendor.id}:SYN-FX-EQMIX-5`,
            extraction: { status: "ready", candidate: eqMixedCandidate },
          }),
        ],
      })
      .returning();
    const eqMixedOutcome = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: eqMixedObs!.id },
      { actor: ctx.actor },
    );
    expect(eqMixedOutcome.kind).toBe("conservation_mismatch");
    const eqMixedExpensesAfter = await db
      .select({ cost: expense.cost })
      .from(expense)
      .where(
        and(eq(expense.purchaseId, eqMixedSurvivor!.id), notDeleted(expense)),
      );
    expect(
      eqMixedExpensesAfter.reduce((sum, row) => sum + (row.cost ?? 0n), 0n),
    ).toBe(1_000n);

    // P1 #2 (equal-total split over-allocation): 800c itemized survivor already
    // holding 200c stored_value + 800c card lump against a 1000c split receipt
    // (200c stored_value + 800c card) must NOT merge into 1000c allocated on 800c.
    const [eqSplitSurvivor, eqSplitLump] = await createPurchaseEventRecords(
      ctx.db,
      "purchase",
      [
        {
          vendorId: vendor.id,
          purchaserOverrideId: member.id,
          orderId: "SYN-SPLIT-OVER-6",
          displayLabel: "Synthetic Equal-Total Split Survivor",
          date: fxDate,
          statedTotal: 800n,
        },
        {
          vendorId: vendor.id,
          purchaserOverrideId: member.id,
          orderId: null,
          displayLabel: vendor.name,
          date: fxDate,
          statedTotal: 800n,
        },
      ],
      ctx.actor,
    );
    const eqSplitWalletTx = await seedBankTransaction(ctx.db, {
      accountId: wallet.id,
      merchant: vendor.name,
      kind: "purchase",
      status: "posted",
      transactionDate: fxDate,
      postedDate: fxDate,
      amount: 200n,
    });
    const eqSplitCardTx = await seedBankTransaction(ctx.db, {
      accountId: card.id,
      merchant: vendor.name,
      kind: "purchase",
      status: "posted",
      transactionDate: fxDate,
      postedDate: fxDate,
      amount: 800n,
    });
    await createPurchaseEventRecords(
      ctx.db,
      "expense",
      [
        {
          purchaseId: eqSplitSurvivor!.id,
          name: "Understated ride fare",
          date: fxDate,
          cost: 800n,
          costType: "services",
          trade: "other",
          economicRole: "vendor",
          lineKind: "principal",
          lineBasis: "item_line",
        },
        {
          purchaseId: eqSplitLump!.id,
          name: vendor.name,
          date: fxDate,
          cost: 800n,
          costType: "services",
          trade: "other",
          economicRole: "vendor",
          lineKind: "principal",
          lineBasis: "allocation",
          bookingTransactionCode: eqSplitCardTx.shortcode,
        },
      ],
      ctx.actor,
    );
    await db.insert(financialTransactionAllocation).values([
      {
        transactionId: eqSplitWalletTx.id,
        purchaseId: eqSplitSurvivor!.id,
        amountMinor: 200n,
      },
      {
        transactionId: eqSplitCardTx.id,
        purchaseId: eqSplitLump!.id,
        amountMinor: 800n,
      },
    ]);
    const eqSplitCandidate: ExtractedOrderCandidate = {
      merchant: vendor.name,
      orderId: "SYN-SPLIT-OVER-6",
      orderedAt: fxDate,
      printedGrandTotal: 10,
      currency: "USD",
      sourceEvent: "confirmation",
      lines: [
        {
          title: "Full ride fare",
          amount: 10,
          quantity: 1,
          costType: "services",
          lineKind: "principal",
        },
      ],
      payments: [
        { amount: 2, tender: "stored_value" },
        { amount: 8, tender: "card", chargedAt: `${fxDate}T17:00:00Z` },
      ],
      shipments: [],
    };
    const eqSplitObsId = randomUUID();
    const [eqSplitObs] = await db
      .insert(sourceOrderObservation)
      .values({
        id: eqSplitObsId,
        sourceKind: "mail_message",
        sourceExternalKey: "gmail:split-over:6",
        orderKey: `order:${vendor.id}:SYN-SPLIT-OVER-6`,
        vendorId: vendor.id,
        purchaseId: eqSplitSurvivor!.id,
        checksum: "4".repeat(64),
        contentFingerprint: "4".repeat(64),
        extraction: { status: "ready", candidate: eqSplitCandidate },
        productBindings: [],
        ledgerPartyId: member.id,
        factKeys: [
          `row:SourceOrderObservation:${eqSplitObsId}`,
          ...orderObservationFactKeys({
            vendorId: vendor.id,
            sourceKind: "mail_message",
            sourceExternalKey: "gmail:split-over:6",
            sourceClaimId: null,
            ledgerPartyId: member.id,
            orderKey: `order:${vendor.id}:SYN-SPLIT-OVER-6`,
            extraction: { status: "ready", candidate: eqSplitCandidate },
          }),
        ],
      })
      .returning();
    const eqSplitOutcome = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: eqSplitObs!.id },
      { actor: ctx.actor },
    );
    expect(eqSplitOutcome.kind).not.toBe("merged_duplicate");
    const eqSplitAllocsAfter = await db
      .select({ amountMinor: financialTransactionAllocation.amountMinor })
      .from(financialTransactionAllocation)
      .where(
        and(
          eq(financialTransactionAllocation.purchaseId, eqSplitSurvivor!.id),
          notDeleted(financialTransactionAllocation),
        ),
      );
    expect(
      eqSplitAllocsAfter.reduce((sum, row) => sum + row.amountMinor, 0n),
    ).toBe(200n);

    // P1 #3 (fail-closed split enrichment): a full 1000c card lump against a
    // 1000c split receipt (200c stored_value + 800c card) must refuse with
    // split_tender_allocation_mismatch instead of falling through to ordinary booking.
    const [fullCardExisting] = await createPurchaseEventRecords(
      ctx.db,
      "purchase",
      [
        {
          vendorId: vendor.id,
          purchaserOverrideId: member.id,
          orderId: "SYN-SPLIT-GROSS-7",
          displayLabel: vendor.name,
          date: fxDate,
          statedTotal: 1_000n,
        },
      ],
      ctx.actor,
    );
    const fullCardTx = await seedBankTransaction(ctx.db, {
      accountId: card.id,
      merchant: vendor.name,
      kind: "purchase",
      status: "posted",
      transactionDate: fxDate,
      postedDate: fxDate,
      amount: 1_000n,
    });
    await createPurchaseEventRecords(
      ctx.db,
      "expense",
      [
        {
          purchaseId: fullCardExisting!.id,
          name: vendor.name,
          date: fxDate,
          cost: 1_000n,
          costType: "services",
          trade: "other",
          economicRole: "vendor",
          lineKind: "principal",
          lineBasis: "allocation",
          bookingTransactionCode: fullCardTx.shortcode,
        },
      ],
      ctx.actor,
    );
    await db.insert(financialTransactionAllocation).values({
      transactionId: fullCardTx.id,
      purchaseId: fullCardExisting!.id,
      amountMinor: 1_000n,
    });
    const fullCardCandidate: ExtractedOrderCandidate = {
      merchant: vendor.name,
      orderId: "SYN-SPLIT-GROSS-7",
      orderedAt: fxDate,
      printedGrandTotal: 10,
      currency: "USD",
      sourceEvent: "confirmation",
      lines: [
        {
          title: "Full ride fare",
          amount: 10,
          quantity: 1,
          costType: "services",
          lineKind: "principal",
        },
      ],
      payments: [
        { amount: 2, tender: "stored_value" },
        { amount: 8, tender: "card", chargedAt: `${fxDate}T18:00:00Z` },
      ],
      shipments: [],
    };
    const fullCardObsId = randomUUID();
    const [fullCardObs] = await db
      .insert(sourceOrderObservation)
      .values({
        id: fullCardObsId,
        sourceKind: "mail_message",
        sourceExternalKey: "gmail:split-gross:7",
        orderKey: `order:${vendor.id}:SYN-SPLIT-GROSS-7`,
        vendorId: vendor.id,
        checksum: "5".repeat(64),
        contentFingerprint: "5".repeat(64),
        extraction: { status: "ready", candidate: fullCardCandidate },
        productBindings: [],
        ledgerPartyId: member.id,
        factKeys: [
          `row:SourceOrderObservation:${fullCardObsId}`,
          ...orderObservationFactKeys({
            vendorId: vendor.id,
            sourceKind: "mail_message",
            sourceExternalKey: "gmail:split-gross:7",
            sourceClaimId: null,
            ledgerPartyId: member.id,
            orderKey: `order:${vendor.id}:SYN-SPLIT-GROSS-7`,
            extraction: { status: "ready", candidate: fullCardCandidate },
          }),
        ],
      })
      .returning();
    const fullCardOutcome = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: fullCardObs!.id },
      { actor: ctx.actor },
    );
    expect(fullCardOutcome).toMatchObject({
      kind: "conservation_mismatch",
      reason: "split_tender_allocation_mismatch",
    });

    // P1 #3b (multi-card stored-value split): a $10 receipt with $2 stored_value
    // and two card legs ($5 + $3) must refuse enriching a single $10 card lump
    // instead of falling through to ordinary booking.
    const multiCardCandidate: ExtractedOrderCandidate = {
      merchant: vendor.name,
      orderId: "SYN-SPLIT-GROSS-7",
      orderedAt: fxDate,
      printedGrandTotal: 10,
      currency: "USD",
      sourceEvent: "confirmation",
      lines: [
        {
          title: "Full ride fare",
          amount: 10,
          quantity: 1,
          costType: "services",
          lineKind: "principal",
        },
      ],
      payments: [
        { amount: 2, tender: "stored_value" },
        { amount: 5, tender: "card", chargedAt: `${fxDate}T18:00:00Z` },
        { amount: 3, tender: "card", chargedAt: `${fxDate}T18:05:00Z` },
      ],
      shipments: [],
    };
    const multiCardObsId = randomUUID();
    const [multiCardObs] = await db
      .insert(sourceOrderObservation)
      .values({
        id: multiCardObsId,
        sourceKind: "mail_message",
        sourceExternalKey: "gmail:split-multicard:8",
        orderKey: `order:${vendor.id}:SYN-SPLIT-GROSS-7`,
        vendorId: vendor.id,
        checksum: "6".repeat(64),
        contentFingerprint: "6".repeat(64),
        extraction: { status: "ready", candidate: multiCardCandidate },
        productBindings: [],
        ledgerPartyId: member.id,
        factKeys: [
          `row:SourceOrderObservation:${multiCardObsId}`,
          ...orderObservationFactKeys({
            vendorId: vendor.id,
            sourceKind: "mail_message",
            sourceExternalKey: "gmail:split-multicard:8",
            sourceClaimId: null,
            ledgerPartyId: member.id,
            orderKey: `order:${vendor.id}:SYN-SPLIT-GROSS-7`,
            extraction: { status: "ready", candidate: multiCardCandidate },
          }),
        ],
      })
      .returning();
    const multiCardOutcome = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: multiCardObs!.id },
      { actor: ctx.actor },
    );
    expect(multiCardOutcome).toMatchObject({
      kind: "conservation_mismatch",
      reason: "split_tender_allocation_mismatch",
    });

    // P1 #1b (unpriced vendor line on equal-total FX survivor): an equal-total
    // foreign survivor that also has an unpriced vendor line must be refused
    // before folding rather than treated as complete foreign coverage.
    const [unpricedFxSurvivor] = await createPurchaseEventRecords(
      ctx.db,
      "purchase",
      [
        {
          vendorId: vendor.id,
          purchaserOverrideId: member.id,
          orderId: "SYN-FX-UNPRICED-9",
          displayLabel: vendor.name,
          date: fxDate,
          statedTotal: 1_300n,
          sourceCurrency: "EUR",
          sourceStatedTotalMinor: 1_300,
          fxStatus: "estimated",
        },
      ],
      ctx.actor,
    );
    await createPurchaseEventRecords(
      ctx.db,
      "expense",
      [
        {
          purchaseId: unpricedFxSurvivor!.id,
          name: "Foreign ride fare",
          date: fxDate,
          cost: 1_300n,
          sourceCurrency: "EUR",
          sourceCostMinor: 1_300,
          costType: "services",
          trade: "other",
          economicRole: "vendor",
          lineKind: "principal",
          lineBasis: "item_line",
        },
        {
          purchaseId: unpricedFxSurvivor!.id,
          name: "Unpriced promo add-on",
          date: fxDate,
          cost: null,
          sourceCurrency: null,
          sourceCostMinor: null,
          costType: "services",
          trade: "other",
          economicRole: "vendor",
          lineKind: "principal",
          lineBasis: "item_line",
        },
      ],
      ctx.actor,
    );
    const [unpricedFxLump] = await createPurchaseEventRecords(
      ctx.db,
      "purchase",
      [
        {
          vendorId: vendor.id,
          purchaserOverrideId: member.id,
          displayLabel: vendor.name,
          date: fxDate,
          statedTotal: 1_300n,
        },
      ],
      ctx.actor,
    );
    const unpricedFxTx = await seedBankTransaction(ctx.db, {
      accountId: card.id,
      merchant: vendor.name,
      kind: "purchase",
      status: "posted",
      transactionDate: fxDate,
      postedDate: fxDate,
      amount: 1_300n,
    });
    await createPurchaseEventRecords(
      ctx.db,
      "expense",
      [
        {
          purchaseId: unpricedFxLump!.id,
          name: vendor.name,
          date: fxDate,
          cost: 1_300n,
          costType: "services",
          trade: "other",
          economicRole: "vendor",
          lineKind: "principal",
          lineBasis: "allocation",
          bookingTransactionCode: unpricedFxTx.shortcode,
        },
      ],
      ctx.actor,
    );
    await db.insert(financialTransactionAllocation).values({
      transactionId: unpricedFxTx.id,
      purchaseId: unpricedFxLump!.id,
      amountMinor: 1_300n,
    });
    const unpricedFxCandidate: ExtractedOrderCandidate = {
      merchant: vendor.name,
      orderId: "SYN-FX-UNPRICED-9",
      orderedAt: fxDate,
      printedGrandTotal: 13,
      currency: "EUR",
      sourceEvent: "confirmation",
      lines: [
        {
          title: "Foreign ride fare",
          amount: 13,
          quantity: 1,
          costType: "services",
          lineKind: "principal",
        },
      ],
      payments: [
        { amount: 13, tender: "card", chargedAt: `${fxDate}T18:00:00Z` },
      ],
      shipments: [],
    };
    const unpricedFxObsId = randomUUID();
    const [unpricedFxObs] = await db
      .insert(sourceOrderObservation)
      .values({
        id: unpricedFxObsId,
        sourceKind: "mail_message",
        sourceExternalKey: "gmail:fx-unpriced:9",
        orderKey: `order:${vendor.id}:SYN-FX-UNPRICED-9`,
        vendorId: vendor.id,
        purchaseId: unpricedFxSurvivor!.id,
        checksum: "7".repeat(64),
        contentFingerprint: "7".repeat(64),
        extraction: { status: "ready", candidate: unpricedFxCandidate },
        productBindings: [],
        ledgerPartyId: member.id,
        factKeys: [
          `row:SourceOrderObservation:${unpricedFxObsId}`,
          ...orderObservationFactKeys({
            vendorId: vendor.id,
            sourceKind: "mail_message",
            sourceExternalKey: "gmail:fx-unpriced:9",
            sourceClaimId: null,
            ledgerPartyId: member.id,
            orderKey: `order:${vendor.id}:SYN-FX-UNPRICED-9`,
            extraction: { status: "ready", candidate: unpricedFxCandidate },
          }),
        ],
      })
      .returning();
    const unpricedFxOutcome = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: unpricedFxObs!.id },
      { actor: ctx.actor },
    );
    expect(unpricedFxOutcome).toMatchObject({
      kind: "conservation_mismatch",
      reason: "bank_duplicate_amount_mismatch",
    });
  });
});

describe("multi-charge settlement set convergence", () => {
  const ctx = withTestDb();
  const orderDate = "2026-10-10";
  const postDate = "2026-10-11";
  const merchant = "Synthetic Skyway Lines";

  async function setupMultiChargeHarness() {
    const db = getDb(ctx.db);
    const member = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic traveler",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const vendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: merchant,
    });
    const card = await insertFieldsFixture(ctx.db, "financialAccount", {
      name: "Synthetic travel card",
      identity: { kind: "credit_card", network: "visa" },
      ledgerPartyId: member.id,
      cardNumbers: [
        {
          last4: "4242",
          kind: "primary",
          note: null,
          validFrom: null,
          validTo: null,
        },
      ],
    });
    const storedAccount = await insertFieldsFixture(
      ctx.db,
      "financialAccount",
      {
        name: "Synthetic voucher balance",
        identity: { kind: "stored_value" },
        ledgerPartyId: member.id,
      },
    );
    await db
      .insert(externalSource)
      .values({ slug: "monarch", label: "Monarch" })
      .onConflictDoNothing();
    const batch = await insertWithShortcode(ctx.db, "transactionImport", {
      source: "monarch",
      label: "Synthetic multi-charge import",
      fingerprint: `batch-${randomUUID()}`,
    });

    const seedVerifiedCharge = async (opts: {
      amountMinor: bigint;
      providerId: string | null;
      date?: string;
      status?: "posted" | "pending";
      kind?: "purchase" | "fee";
      accountId?: typeof card.id;
      merchantText?: string;
      rawDescription?: string;
      proofTier?: "assumed" | "inferred" | "proven" | "member_pinned";
      positioned?: {
        importId: typeof batch.id;
        position: number;
        rawProviderTransactionId?: string | null;
      };
    }) => {
      const txDay = opts.date ?? postDate;
      const status = opts.status ?? "posted";
      const accountId = opts.accountId ?? card.id;
      const txMerchant = opts.merchantText ?? merchant;
      const ft = await seedBankTransaction(ctx.db, {
        accountId,
        merchant: txMerchant,
        rawDescription: opts.rawDescription ?? txMerchant,
        kind: opts.kind ?? "purchase",
        status,
        transactionDate: txDay,
        postedDate: status === "posted" ? txDay : null,
        amount: opts.amountMinor,
        ...(opts.proofTier ? { proofTier: opts.proofTier } : {}),
      });
      if (opts.positioned) {
        const strId = parseEntityId("sourceTransactionRecord", randomUUID());
        await insertWithShortcode(ctx.db, "sourceTransactionRecord", {
          id: strId,
          eventId: strId,
          source: "csv",
          batchId: opts.positioned.importId,
          identityScope: `collection:${opts.positioned.importId}`,
          identityKind: "positioned",
          providerIdentity: null,
          providerTransactionId:
            opts.positioned.rawProviderTransactionId ?? null,
          physicalImportId: opts.positioned.importId,
          physicalPosition: opts.positioned.position,
          accountId,
          accountDescriptor: "Synthetic travel card",
          statementDate: txDay,
          amount: opts.amountMinor,
          providerAmount: opts.amountMinor,
          rawDescription: opts.rawDescription ?? txMerchant,
          providerStatus: status,
          factFingerprint: `pos:${strId}`,
          acceptedTransactionId: ft.id,
        });
      } else if (opts.providerId !== null) {
        const strId = parseEntityId("sourceTransactionRecord", randomUUID());
        await insertWithShortcode(ctx.db, "sourceTransactionRecord", {
          id: strId,
          eventId: strId,
          source: "monarch",
          batchId: batch.id,
          identityScope: `monarch:${accountId}`,
          identityKind: "provider",
          providerIdentity: `${opts.providerId}:${strId}`,
          providerTransactionId: opts.providerId,
          accountId,
          accountDescriptor: "Synthetic travel card",
          statementDate: txDay,
          amount: opts.amountMinor,
          providerAmount: opts.amountMinor,
          rawDescription: opts.rawDescription ?? txMerchant,
          providerStatus: status,
          factFingerprint: `${opts.providerId}:${strId}`,
          acceptedTransactionId: ft.id,
        });
      }
      return ft;
    };

    const insertOrderObs = async (
      orderId: string,
      candidate: ExtractedOrderCandidate,
      purchaseId: typeof purchase.$inferSelect.id | null = null,
      ledgerPartyOverride?: typeof member.id | null,
    ) => {
      const id = randomUUID();
      const checksum = randomUUID().replace(/-/g, "").repeat(2);
      const base = {
        id,
        vendorId: vendor.id,
        orderKey: `order:${vendor.id}:${orderId}`,
        purchaseId,
        sourceKind: "mail_message" as const,
        sourceExternalKey: `gmail:synthetic:${id}`,
        sourceClaimId: null,
        ledgerPartyId:
          ledgerPartyOverride === undefined ? member.id : ledgerPartyOverride,
        extraction: { status: "ready" as const, candidate },
      };
      const [row] = await db
        .insert(sourceOrderObservation)
        .values({
          ...base,
          checksum,
          contentFingerprint: checksum,
          productBindings: [],
          factKeys: [
            `row:SourceOrderObservation:${id}`,
            ...orderObservationFactKeys(base),
          ],
        })
        .returning();
      return row!;
    };

    const ticketCandidate = (orderId: string): ExtractedOrderCandidate => ({
      orderId,
      merchant,
      orderedAt: orderDate,
      currency: "USD",
      printedGrandTotal: 535,
      sourceEvent: "confirmation",
      lines: [
        {
          title: "Passenger ticket A",
          amount: 250,
          quantity: 1,
          costType: "services",
          lineKind: "principal",
        },
        {
          title: "Passenger ticket B",
          amount: 250,
          quantity: 1,
          costType: "services",
          lineKind: "principal",
        },
        {
          title: "Priority seat add-on",
          amount: 35,
          quantity: 1,
          costType: "services",
          lineKind: "principal",
        },
      ],
      payments: [
        {
          amount: 250,
          tender: "card",
          cardLastFour: "4242",
          chargedAt: `${orderDate}T12:00:00.000Z`,
          description: "Ticket A",
        },
        {
          amount: 250,
          tender: "card",
          cardLastFour: "4242",
          chargedAt: `${orderDate}T12:00:00.000Z`,
          description: "Ticket B",
        },
        {
          amount: 35,
          tender: "card",
          cardLastFour: "4242",
          chargedAt: `${orderDate}T12:00:00.000Z`,
          description: "Seat add-on",
        },
      ],
    });

    const summarizeLiveLedger = async () => {
      const livePurchases = await db
        .select()
        .from(purchase)
        .where(and(eq(purchase.vendorId, vendor.id), notDeleted(purchase)));
      const liveExpenses = await db
        .select()
        .from(expense)
        .where(notDeleted(expense));
      const liveAllocs = await db
        .select()
        .from(financialTransactionAllocation)
        .where(notDeleted(financialTransactionAllocation));
      const totalSpendMinor = liveExpenses.reduce(
        (sum, row) => sum + (row.cost ?? 0n),
        0n,
      );
      return {
        livePurchaseCount: livePurchases.length,
        livePurchaseIds: livePurchases.map((p) => p.id),
        totalSpendMinor,
        allocationAmounts: liveAllocs
          .map((a) => a.amountMinor)
          .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
        allocationPurchaseIds: [
          ...new Set(liveAllocs.map((a) => a.purchaseId)),
        ],
      };
    };

    return {
      db,
      member,
      vendor,
      card,
      storedAccount,
      seedVerifiedCharge,
      insertOrderObs,
      ticketCandidate,
      summarizeLiveLedger,
    };
  }

  const assertConvergedAirfareSummary = async (
    h: Awaited<ReturnType<typeof setupMultiChargeHarness>>,
  ) => {
    const summary = await h.summarizeLiveLedger();
    expect(summary.livePurchaseCount).toBe(1);
    expect(summary.totalSpendMinor).toBe(53_500n);
    expect(summary.allocationAmounts).toEqual([3_500n, 25_000n, 25_000n]);
    expect(summary.allocationPurchaseIds).toEqual(summary.livePurchaseIds);
  };

  it("attaches nothing when no charge matches a receipt priced in fractions of a cent", async () => {
    const h = await setupMultiChargeHarness();
    const orderId = "SYN-AIR-FRACTION";
    const booked = await h.insertOrderObs(orderId, h.ticketCandidate(orderId));
    const created = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: booked.id },
      { actor: ctx.actor },
    );
    if (created.kind !== "created_from_order") throw new Error(created.kind);
    const purchaseId = parseEntityId("purchase", created.purchaseId);

    const candidate = h.ticketCandidate(orderId);
    candidate.lines[0]!.amount = 250.005;
    candidate.lines[1]!.amount = 249.995;
    const receipt = await h.insertOrderObs(orderId, candidate, purchaseId);
    expect(
      await attachResidualOrderPayments(ctx.db, {
        observation: receipt,
        purchaseId,
        purchaseDate: null,
        purchaserId: h.member.id,
        payments: candidate.payments,
        actor: ctx.actor,
      }),
    ).toEqual({ matchedTransactionIds: [], paymentOutcomes: [] });
  });

  it("converges 2 equal tickets + 1 add-on in receipt-first arrival order", async () => {
    const h = await setupMultiChargeHarness();
    const orderId = "SYN-AIR-RECEIPT-FIRST";
    const obs = await h.insertOrderObs(orderId, h.ticketCandidate(orderId));
    expect(
      (
        await reconcilePurchaseOrder(
          ctx.db,
          { kind: "order", observationId: obs.id },
          { actor: ctx.actor },
        )
      ).kind,
    ).toBe("created_from_order");

    const tx1 = await h.seedVerifiedCharge({
      amountMinor: 25_000n,
      providerId: "prov-receipt-1",
    });
    expect(
      await reconcilePurchaseOrder(
        ctx.db,
        { kind: "transaction", transactionId: tx1.id },
        { actor: ctx.actor },
      ),
    ).toMatchObject({
      kind: "noop",
      reason: "awaiting_complete_payment_proof",
    });

    const tx2 = await h.seedVerifiedCharge({
      amountMinor: 25_000n,
      providerId: "prov-receipt-2",
    });
    expect(
      await reconcilePurchaseOrder(
        ctx.db,
        { kind: "transaction", transactionId: tx2.id },
        { actor: ctx.actor },
      ),
    ).toMatchObject({
      kind: "noop",
      reason: "awaiting_complete_payment_proof",
    });

    const tx3 = await h.seedVerifiedCharge({
      amountMinor: 3_500n,
      providerId: "prov-receipt-3",
    });
    expect(
      await reconcilePurchaseOrder(
        ctx.db,
        { kind: "transaction", transactionId: tx3.id },
        { actor: ctx.actor },
      ),
    ).toMatchObject({
      kind: "allocated_existing",
      transactionId: tx3.id,
    });
    await assertConvergedAirfareSummary(h);
  });

  it("converges 2 equal tickets + 1 add-on in statement-first arrival order via payment-leg discovery", async () => {
    const h = await setupMultiChargeHarness();
    const orderId = "SYN-AIR-STATEMENT-FIRST";
    const tx1 = await h.seedVerifiedCharge({
      amountMinor: 25_000n,
      providerId: "prov-stmt-1",
    });
    const tx2 = await h.seedVerifiedCharge({
      amountMinor: 25_000n,
      providerId: "prov-stmt-2",
    });
    const tx3 = await h.seedVerifiedCharge({
      amountMinor: 3_500n,
      providerId: "prov-stmt-3",
    });
    const lumpKinds = [];
    for (const tx of [tx1, tx2, tx3]) {
      const outcome = await reconcilePurchaseOrder(
        ctx.db,
        { kind: "transaction", transactionId: tx.id },
        { actor: ctx.actor },
      );
      lumpKinds.push(outcome.kind);
    }
    expect(lumpKinds).toEqual([
      "created_from_transaction",
      "created_from_transaction",
      "created_from_transaction",
    ]);
    expect((await h.summarizeLiveLedger()).livePurchaseCount).toBe(3);

    await h.insertOrderObs(orderId, h.ticketCandidate(orderId));
    const converged = await convergeFinancialEvidence(
      ctx.db,
      {
        transactionId: parseShortcodeFor("financialTransaction", tx3.shortcode),
      },
      ctx.actor,
    );
    expect(converged.status).toBe("applied");
    await assertConvergedAirfareSummary(h);
  });

  it("converges 2 equal tickets + 1 add-on in interleaved arrival order without duplicating live spend", async () => {
    const h = await setupMultiChargeHarness();
    const orderId = "SYN-AIR-INTERLEAVED";
    const tx1 = await h.seedVerifiedCharge({
      amountMinor: 25_000n,
      providerId: "prov-inter-1",
    });
    expect(
      (
        await reconcilePurchaseOrder(
          ctx.db,
          { kind: "transaction", transactionId: tx1.id },
          { actor: ctx.actor },
        )
      ).kind,
    ).toBe("created_from_transaction");
    // Arrival 1: only $250 bank lump is live.
    expect((await h.summarizeLiveLedger()).totalSpendMinor).toBe(25_000n);

    // Arrival 2: receipt ($535) arrives while $250 bank lump already exists and
    // remaining legs are missing -> MUST hold booking (NEVER $785 live spend!).
    const obs = await h.insertOrderObs(orderId, h.ticketCandidate(orderId));
    expect(
      (
        await reconcilePurchaseOrder(
          ctx.db,
          { kind: "order", observationId: obs.id },
          { actor: ctx.actor },
        )
      ).kind,
    ).toBe("conflict");
    expect((await h.summarizeLiveLedger()).totalSpendMinor).toBe(25_000n);
    expect((await h.summarizeLiveLedger()).livePurchaseCount).toBe(1);

    // Arrival 3: second $250 charge posts -> live spend rises to $500 (never > $535).
    const tx2 = await h.seedVerifiedCharge({
      amountMinor: 25_000n,
      providerId: "prov-inter-2",
    });
    expect(
      (
        await reconcilePurchaseOrder(
          ctx.db,
          { kind: "transaction", transactionId: tx2.id },
          { actor: ctx.actor },
        )
      ).kind,
    ).toBe("created_from_transaction");
    expect((await h.summarizeLiveLedger()).totalSpendMinor).toBe(50_000n);

    // Arrival 4: final $35 add-on posts -> converges full set atomically to $535.
    const tx3 = await h.seedVerifiedCharge({
      amountMinor: 3_500n,
      providerId: "prov-inter-3",
    });
    const finalOutcome = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "transaction", transactionId: tx3.id },
      { actor: ctx.actor },
    );
    expect(finalOutcome.kind).toBe("merged_duplicate");
    await assertConvergedAirfareSummary(h);
  });

  it("blocks entire fold when an extra plausible charge exists", async () => {
    const h = await setupMultiChargeHarness();
    const tx1 = await h.seedVerifiedCharge({
      amountMinor: 25_000n,
      providerId: "prov-extra-1",
    });
    const tx2 = await h.seedVerifiedCharge({
      amountMinor: 25_000n,
      providerId: "prov-extra-2",
    });
    const txExtra = await h.seedVerifiedCharge({
      amountMinor: 25_000n,
      providerId: "prov-extra-3",
    });
    const tx3 = await h.seedVerifiedCharge({
      amountMinor: 3_500n,
      providerId: "prov-extra-4",
    });
    for (const tx of [tx1, tx2, txExtra, tx3]) {
      await reconcilePurchaseOrder(
        ctx.db,
        { kind: "transaction", transactionId: tx.id },
        { actor: ctx.actor },
      );
    }
    const obs = await h.insertOrderObs(
      "SYN-EXTRA-1",
      h.ticketCandidate("SYN-EXTRA-1"),
    );
    const outcome = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: obs.id },
      { actor: ctx.actor },
    );
    expect(outcome.kind).toBe("ambiguous");
    expect((await h.summarizeLiveLedger()).livePurchaseCount).toBe(4);
  });

  it("blocks entire fold on duplicate provider identity", async () => {
    const h = await setupMultiChargeHarness();
    const tx1 = await h.seedVerifiedCharge({
      amountMinor: 25_000n,
      providerId: "prov-dup-same",
    });
    const tx2 = await h.seedVerifiedCharge({
      amountMinor: 25_000n,
      providerId: "prov-dup-same",
    });
    const tx3 = await h.seedVerifiedCharge({
      amountMinor: 3_500n,
      providerId: "prov-dup-addon",
    });
    for (const tx of [tx1, tx2, tx3]) {
      await reconcilePurchaseOrder(
        ctx.db,
        { kind: "transaction", transactionId: tx.id },
        { actor: ctx.actor },
      );
    }
    const obs = await h.insertOrderObs(
      "SYN-DUP-1",
      h.ticketCandidate("SYN-DUP-1"),
    );
    const outcome = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: obs.id },
      { actor: ctx.actor },
    );
    expect(outcome).toMatchObject({
      kind: "conflict",
      reason: "duplicate_provider_identity",
    });
    expect((await h.summarizeLiveLedger()).livePurchaseCount).toBe(3);
  });

  it("blocks entire fold when a competing order contends for a charge", async () => {
    const h = await setupMultiChargeHarness();
    const tx1 = await h.seedVerifiedCharge({
      amountMinor: 25_000n,
      providerId: "prov-comp-1",
    });
    const tx2 = await h.seedVerifiedCharge({
      amountMinor: 25_000n,
      providerId: "prov-comp-2",
    });
    const tx3 = await h.seedVerifiedCharge({
      amountMinor: 3_500n,
      providerId: "prov-comp-3",
    });
    for (const tx of [tx1, tx2, tx3]) {
      await reconcilePurchaseOrder(
        ctx.db,
        { kind: "transaction", transactionId: tx.id },
        { actor: ctx.actor },
      );
    }
    await h.insertOrderObs("SYN-COMPETING", {
      orderId: "SYN-COMPETING",
      merchant,
      orderedAt: orderDate,
      currency: "USD",
      printedGrandTotal: 250,
      sourceEvent: "confirmation",
      lines: [{ title: "Other fare", amount: 250, lineKind: "principal" }],
      payments: [
        {
          amount: 250,
          tender: "card",
          cardLastFour: "4242",
          chargedAt: `${orderDate}T12:00:00.000Z`,
        },
      ],
    });
    const obs = await h.insertOrderObs(
      "SYN-COMP-MAIN",
      h.ticketCandidate("SYN-COMP-MAIN"),
    );
    const outcome = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: obs.id },
      { actor: ctx.actor },
    );
    expect(outcome.kind).toBe("ambiguous");
    expect((await h.summarizeLiveLedger()).livePurchaseCount).toBe(3);
  });

  it("refuses sum-only auto-fold when order has no payment-leg proof", async () => {
    const h = await setupMultiChargeHarness();
    const tx1 = await h.seedVerifiedCharge({
      amountMinor: 25_000n,
      providerId: "prov-sum-1",
    });
    const tx2 = await h.seedVerifiedCharge({
      amountMinor: 25_000n,
      providerId: "prov-sum-2",
    });
    const tx3 = await h.seedVerifiedCharge({
      amountMinor: 3_500n,
      providerId: "prov-sum-3",
    });
    for (const tx of [tx1, tx2, tx3]) {
      await reconcilePurchaseOrder(
        ctx.db,
        { kind: "transaction", transactionId: tx.id },
        { actor: ctx.actor },
      );
    }
    const sumOnlyObs = await h.insertOrderObs("SYN-SUM-ONLY", {
      ...h.ticketCandidate("SYN-SUM-ONLY"),
      payments: [],
    });
    const sumOnlyOutcome = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: sumOnlyObs.id },
      { actor: ctx.actor },
    );
    expect(sumOnlyOutcome.kind).toBe("conflict");
    // None of the 3 bank lumps was folded AND live spend stays $535 (never $1,070!).
    const liveAllocs = await h.db
      .select()
      .from(financialTransactionAllocation)
      .where(
        and(
          inArray(financialTransactionAllocation.transactionId, [
            tx1.id,
            tx2.id,
            tx3.id,
          ]),
          notDeleted(financialTransactionAllocation),
        ),
      );
    expect(new Set(liveAllocs.map((a) => a.purchaseId)).size).toBe(3);
    const sumOnlySummary = await h.summarizeLiveLedger();
    expect(sumOnlySummary.livePurchaseCount).toBe(3);
    expect(sumOnlySummary.totalSpendMinor).toBe(53_500n);
  });

  it("converges mixed stored value + multi-card bank lumps cleanly", async () => {
    const h = await setupMultiChargeHarness();
    const txA = await h.seedVerifiedCharge({
      amountMinor: 5_000n,
      providerId: "prov-sv-a",
    });
    const txB = await h.seedVerifiedCharge({
      amountMinor: 3_000n,
      providerId: "prov-sv-b",
    });
    for (const tx of [txA, txB]) {
      await reconcilePurchaseOrder(
        ctx.db,
        { kind: "transaction", transactionId: tx.id },
        { actor: ctx.actor },
      );
    }
    const obs = await h.insertOrderObs("SYN-SV-MULTI", {
      orderId: "SYN-SV-MULTI",
      merchant,
      orderedAt: orderDate,
      currency: "USD",
      printedGrandTotal: 100,
      sourceEvent: "confirmation",
      lines: [
        { title: "Flight fare", amount: 80, lineKind: "principal" },
        { title: "Cabin bag", amount: 20, lineKind: "principal" },
      ],
      payments: [
        { amount: 20, tender: "stored_value" },
        {
          amount: 50,
          tender: "card",
          cardLastFour: "4242",
          chargedAt: `${orderDate}T12:00:00.000Z`,
        },
        {
          amount: 30,
          tender: "card",
          cardLastFour: "4242",
          chargedAt: `${orderDate}T12:00:00.000Z`,
        },
      ],
    });
    const outcome = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: obs.id },
      { actor: ctx.actor },
    );
    expect(outcome.kind).toBe("merged_duplicate");
    const summary = await h.summarizeLiveLedger();
    expect(summary.livePurchaseCount).toBe(1);
    expect(summary.totalSpendMinor).toBe(10_000n);
    expect(summary.allocationAmounts).toEqual([3_000n, 5_000n]);
  });

  it("blocks entire fold when any bank lump has a protected expense edit", async () => {
    const h = await setupMultiChargeHarness();
    const txA = await h.seedVerifiedCharge({
      amountMinor: 5_000n,
      providerId: "prov-prot-a",
    });
    const txB = await h.seedVerifiedCharge({
      amountMinor: 3_000n,
      providerId: "prov-prot-b",
    });
    const resA = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "transaction", transactionId: txA.id },
      { actor: ctx.actor },
    );
    await reconcilePurchaseOrder(
      ctx.db,
      { kind: "transaction", transactionId: txB.id },
      { actor: ctx.actor },
    );
    expect(resA.kind).toBe("created_from_transaction");
    if (resA.kind === "created_from_transaction") {
      await h.db.insert(auditLog).values({
        entityKind: "expense",
        entityId: resA.expenseId,
        action: "update",
        userId: ctx.actor.userId,
        changes: { notes: { from: null, to: "Member note" } },
      });
    }
    const obs = await h.insertOrderObs("SYN-PROT-1", {
      orderId: "SYN-PROT-1",
      merchant,
      orderedAt: orderDate,
      currency: "USD",
      printedGrandTotal: 80,
      sourceEvent: "confirmation",
      lines: [
        { title: "Leg A", amount: 50, lineKind: "principal" },
        { title: "Leg B", amount: 30, lineKind: "principal" },
      ],
      payments: [
        {
          amount: 50,
          tender: "card",
          cardLastFour: "4242",
          chargedAt: `${orderDate}T12:00:00.000Z`,
        },
        {
          amount: 30,
          tender: "card",
          cardLastFour: "4242",
          chargedAt: `${orderDate}T12:00:00.000Z`,
        },
      ],
    });
    const outcome = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: obs.id },
      { actor: ctx.actor },
    );
    expect(outcome).toMatchObject({
      kind: "conflict",
      reason: "ineligible_bank_lump",
    });
    expect((await h.summarizeLiveLedger()).livePurchaseCount).toBe(2);
  });

  it("blocks entire fold when any bank lump holds a refund allocation", async () => {
    const h = await setupMultiChargeHarness();
    const txA = await h.seedVerifiedCharge({
      amountMinor: 5_000n,
      providerId: "prov-ref-a",
    });
    const txB = await h.seedVerifiedCharge({
      amountMinor: 3_000n,
      providerId: "prov-ref-b",
    });
    const resA = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "transaction", transactionId: txA.id },
      { actor: ctx.actor },
    );
    await reconcilePurchaseOrder(
      ctx.db,
      { kind: "transaction", transactionId: txB.id },
      { actor: ctx.actor },
    );
    const refundTx = await seedBankTransaction(ctx.db, {
      accountId: h.card.id,
      merchant,
      kind: "refund",
      status: "posted",
      postedDate: postDate,
      amount: -500n,
    });
    if (resA.kind === "created_from_transaction") {
      await h.db.insert(financialTransactionAllocation).values({
        transactionId: refundTx.id,
        purchaseId: parseEntityId("purchase", resA.purchaseId),
        amountMinor: -500n,
      });
    }
    const obs = await h.insertOrderObs("SYN-REF-1", {
      orderId: "SYN-REF-1",
      merchant,
      orderedAt: orderDate,
      currency: "USD",
      printedGrandTotal: 80,
      sourceEvent: "confirmation",
      lines: [
        { title: "Leg A", amount: 50, lineKind: "principal" },
        { title: "Leg B", amount: 30, lineKind: "principal" },
      ],
      payments: [
        {
          amount: 50,
          tender: "card",
          cardLastFour: "4242",
          chargedAt: `${orderDate}T12:00:00.000Z`,
        },
        {
          amount: 30,
          tender: "card",
          cardLastFour: "4242",
          chargedAt: `${orderDate}T12:00:00.000Z`,
        },
      ],
    });
    const outcome = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: obs.id },
      { actor: ctx.actor },
    );
    expect(outcome).toMatchObject({
      kind: "conflict",
      reason: "ineligible_bank_lump",
    });
    expect((await h.summarizeLiveLedger()).livePurchaseCount).toBe(2);
  });

  it("refuses re-attaching a charge with a previously removed settlement allocation", async () => {
    const h = await setupMultiChargeHarness();
    const txA = await h.seedVerifiedCharge({
      amountMinor: 5_000n,
      providerId: "prov-rem-a",
    });
    const txB = await h.seedVerifiedCharge({
      amountMinor: 3_000n,
      providerId: "prov-rem-b",
    });
    const [existingOrder] = await createPurchaseEventRecords(
      ctx.db,
      "purchase",
      [
        {
          vendorId: h.vendor.id,
          purchaserOverrideId: h.member.id,
          orderId: "SYN-REM-1",
          date: orderDate,
          statedTotal: 8_000n,
        },
      ],
    );
    await createPurchaseEventRecords(ctx.db, "expense", [
      {
        purchaseId: existingOrder!.id,
        name: "Leg A",
        cost: 5_000n,
        date: orderDate,
        costType: "services",
        trade: "other",
        lineBasis: "item_line",
        lineKind: "principal",
        economicRole: "vendor",
      },
      {
        purchaseId: existingOrder!.id,
        name: "Leg B",
        cost: 3_000n,
        date: orderDate,
        costType: "services",
        trade: "other",
        lineBasis: "item_line",
        lineKind: "principal",
        economicRole: "vendor",
      },
    ]);
    await h.db.insert(financialTransactionAllocation).values({
      transactionId: txB.id,
      purchaseId: existingOrder!.id,
      amountMinor: 3_000n,
      deletedAt: new Date("2026-10-12T00:00:00.000Z"),
    });
    const obs = await h.insertOrderObs(
      "SYN-REM-1",
      {
        orderId: "SYN-REM-1",
        merchant,
        orderedAt: orderDate,
        currency: "USD",
        printedGrandTotal: 80,
        sourceEvent: "confirmation",
        lines: [
          { title: "Leg A", amount: 50, lineKind: "principal" },
          { title: "Leg B", amount: 30, lineKind: "principal" },
        ],
        payments: [
          {
            amount: 50,
            tender: "card",
            cardLastFour: "4242",
            chargedAt: `${orderDate}T12:00:00.000Z`,
          },
          {
            amount: 30,
            tender: "card",
            cardLastFour: "4242",
            chargedAt: `${orderDate}T12:00:00.000Z`,
          },
        ],
      },
      existingOrder!.id,
    );
    await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: obs.id },
      { actor: ctx.actor },
    );
    const liveAllocs = await h.db
      .select()
      .from(financialTransactionAllocation)
      .where(
        and(
          eq(financialTransactionAllocation.purchaseId, existingOrder!.id),
          notDeleted(financialTransactionAllocation),
        ),
      );
    expect(liveAllocs).toHaveLength(0);
    expect(txA.id).toBeTruthy();
  });

  it("rolls back atomically on injected failure without retiring any bank lump", async () => {
    const h = await setupMultiChargeHarness();
    const tx1 = await h.seedVerifiedCharge({
      amountMinor: 25_000n,
      providerId: "prov-atom-1",
    });
    const tx2 = await h.seedVerifiedCharge({
      amountMinor: 25_000n,
      providerId: "prov-atom-2",
    });
    const tx3 = await h.seedVerifiedCharge({
      amountMinor: 3_500n,
      providerId: "prov-atom-3",
    });
    for (const tx of [tx1, tx2, tx3]) {
      await reconcilePurchaseOrder(
        ctx.db,
        { kind: "transaction", transactionId: tx.id },
        { actor: ctx.actor },
      );
    }
    const before = await h.summarizeLiveLedger();
    expect(before.livePurchaseCount).toBe(3);
    expect(before.totalSpendMinor).toBe(53_500n);
    const readLiveRows = () =>
      Promise.all([
        h.db
          .select({
            id: expense.id,
            purchaseId: expense.purchaseId,
            cost: expense.cost,
          })
          .from(expense)
          .where(notDeleted(expense))
          .orderBy(expense.id),
        h.db
          .select({
            id: financialTransactionAllocation.id,
            transactionId: financialTransactionAllocation.transactionId,
            purchaseId: financialTransactionAllocation.purchaseId,
            amountMinor: financialTransactionAllocation.amountMinor,
          })
          .from(financialTransactionAllocation)
          .where(notDeleted(financialTransactionAllocation))
          .orderBy(financialTransactionAllocation.id),
      ]);
    const liveRowsBefore = await readLiveRows();

    const obs = await h.insertOrderObs(
      "SYN-ATOM-1",
      h.ticketCandidate("SYN-ATOM-1"),
    );

    const originalFold = purchaseFold.foldChargeInto;
    let calls = 0;
    const spy = vi
      .spyOn(purchaseFold, "foldChargeInto")
      .mockImplementation(async (...args) => {
        calls += 1;
        if (calls === 2) {
          throw createAppError(
            "PURCHASE_SOURCE_CONVERGENCE_REFUSED",
            "Synthetic injected failure on second lump fold",
          );
        }
        return originalFold(...args);
      });

    try {
      const outcome = await reconcilePurchaseOrder(
        ctx.db,
        { kind: "order", observationId: obs.id },
        { actor: ctx.actor },
      );
      expect(outcome.kind).toBe("conflict");
      expect(calls).toBe(2);
    } finally {
      spy.mockRestore();
    }

    // Verify complete rollback: all 3 bank lumps, all 3 lump expenses, and all 3 allocations intact!
    const after = await h.summarizeLiveLedger();
    expect(await readLiveRows()).toEqual(liveRowsBefore);
    expect(after.livePurchaseCount).toBe(3);
    expect(after.livePurchaseIds.sort()).toEqual(before.livePurchaseIds.sort());
    expect(after.totalSpendMinor).toBe(53_500n);
    expect(after.allocationAmounts).toEqual([3_500n, 25_000n, 25_000n]);
    expect(after.allocationPurchaseIds.sort()).toEqual(
      before.livePurchaseIds.sort(),
    );
  });

  it("rejects separate positioned CSV imports across all multi-leg entry points with zero allocations written (P1 #1 & P1 #3)", async () => {
    const h = await setupMultiChargeHarness();
    await h.db
      .insert(externalSource)
      .values({ slug: "csv", label: "CSV Export" })
      .onConflictDoNothing();
    const impA = await insertWithShortcode(ctx.db, "transactionImport", {
      source: "csv",
      label: "Synthetic CSV A",
      fingerprint: `csv-a-${randomUUID()}`,
    });
    const impB = await insertWithShortcode(ctx.db, "transactionImport", {
      source: "csv",
      label: "Synthetic CSV B",
      fingerprint: `csv-b-${randomUUID()}`,
    });

    // Two equal unallocated positioned charges from SEPARATE CSV imports (even with
    // distinct raw providerTransactionId values!) + one distinct verified charge.
    const tx1 = await h.seedVerifiedCharge({
      amountMinor: 25_000n,
      providerId: null,
      positioned: {
        importId: impA.id,
        position: 1,
        rawProviderTransactionId: "raw-csv-1",
      },
    });
    const tx2 = await h.seedVerifiedCharge({
      amountMinor: 25_000n,
      providerId: null,
      positioned: {
        importId: impB.id,
        position: 1,
        rawProviderTransactionId: "raw-csv-2",
      },
    });
    const tx3 = await h.seedVerifiedCharge({
      amountMinor: 3_500n,
      providerId: "prov-pos-distinct-3",
    });

    const obs = await h.insertOrderObs(
      "SYN-POS-SEP",
      h.ticketCandidate("SYN-POS-SEP"),
    );
    await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: obs.id },
      { actor: ctx.actor },
    );

    // Planner rejected missing_provider_identity; createNewPurchaseFromOrder ->
    // tryAttachUnallocatedTransactionsForOrder MUST NOT fall back and write allocations!
    const liveAllocs = await h.db
      .select()
      .from(financialTransactionAllocation)
      .where(
        and(
          inArray(financialTransactionAllocation.transactionId, [
            tx1.id,
            tx2.id,
            tx3.id,
          ]),
          notDeleted(financialTransactionAllocation),
        ),
      );
    expect(liveAllocs).toHaveLength(0);
  });

  it("holds incomplete $100 ($40 + $60) receipt when $40 bank lump arrives first (P1 #2)", async () => {
    const h = await setupMultiChargeHarness();
    const tx40 = await h.seedVerifiedCharge({
      amountMinor: 4_000n,
      providerId: "prov-40-first",
    });
    expect(
      (
        await reconcilePurchaseOrder(
          ctx.db,
          { kind: "transaction", transactionId: tx40.id },
          { actor: ctx.actor },
        )
      ).kind,
    ).toBe("created_from_transaction");
    expect((await h.summarizeLiveLedger()).totalSpendMinor).toBe(4_000n);

    const obs = await h.insertOrderObs("SYN-40-60", {
      orderId: "SYN-40-60",
      merchant,
      orderedAt: orderDate,
      currency: "USD",
      printedGrandTotal: 100,
      sourceEvent: "confirmation",
      lines: [
        { title: "Item alpha", amount: 40, lineKind: "principal" },
        { title: "Item beta", amount: 60, lineKind: "principal" },
      ],
      payments: [
        {
          amount: 40,
          tender: "card",
          cardLastFour: "4242",
          chargedAt: `${orderDate}T12:00:00.000Z`,
        },
        {
          amount: 60,
          tender: "card",
          cardLastFour: "4242",
          chargedAt: `${orderDate}T12:00:00.000Z`,
        },
      ],
    });
    // Receipt arrives before the $60 charge -> MUST hold (live spend = $40, NEVER $140!).
    const held = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: obs.id },
      { actor: ctx.actor },
    );
    expect(held.kind).toBe("conflict");
    expect((await h.summarizeLiveLedger()).totalSpendMinor).toBe(4_000n);
    expect((await h.summarizeLiveLedger()).livePurchaseCount).toBe(1);

    // Second $60 charge arrives -> converges cleanly to $100.
    const tx60 = await h.seedVerifiedCharge({
      amountMinor: 6_000n,
      providerId: "prov-60-second",
    });
    const converged = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "transaction", transactionId: tx60.id },
      { actor: ctx.actor },
    );
    expect(converged.kind).toBe("merged_duplicate");
    const finalSummary = await h.summarizeLiveLedger();
    expect(finalSummary.livePurchaseCount).toBe(1);
    expect(finalSummary.totalSpendMinor).toBe(10_000n);
    expect(finalSummary.allocationAmounts).toEqual([4_000n, 6_000n]);
  });

  it("rejects second positioned CSV charge when first equal ticket is already pre-allocated (P1 #4)", async () => {
    const h = await setupMultiChargeHarness();
    await h.db
      .insert(externalSource)
      .values({ slug: "csv", label: "CSV Export" })
      .onConflictDoNothing();
    const impA = await insertWithShortcode(ctx.db, "transactionImport", {
      source: "csv",
      label: "Synthetic CSV Pre A",
      fingerprint: `csv-pre-a-${randomUUID()}`,
    });
    const impB = await insertWithShortcode(ctx.db, "transactionImport", {
      source: "csv",
      label: "Synthetic CSV Pre B",
      fingerprint: `csv-pre-b-${randomUUID()}`,
    });

    const tx1 = await h.seedVerifiedCharge({
      amountMinor: 25_000n,
      providerId: null,
      positioned: { importId: impA.id, position: 1 },
    });
    const tx2 = await h.seedVerifiedCharge({
      amountMinor: 25_000n,
      providerId: null,
      positioned: { importId: impB.id, position: 1 },
    });

    const [existingOrder] = await createPurchaseEventRecords(
      ctx.db,
      "purchase",
      [
        {
          vendorId: h.vendor.id,
          purchaserOverrideId: h.member.id,
          orderId: "SYN-PRE-ALLOC-POS",
          date: orderDate,
          statedTotal: 50_000n,
        },
      ],
    );
    await createPurchaseEventRecords(ctx.db, "expense", [
      {
        purchaseId: existingOrder!.id,
        name: "Passenger ticket A",
        cost: 25_000n,
        date: orderDate,
        costType: "services",
        trade: "other",
        lineBasis: "item_line",
        lineKind: "principal",
        economicRole: "vendor",
      },
      {
        purchaseId: existingOrder!.id,
        name: "Passenger ticket B",
        cost: 25_000n,
        date: orderDate,
        costType: "services",
        trade: "other",
        lineBasis: "item_line",
        lineKind: "principal",
        economicRole: "vendor",
      },
    ]);
    // Pre-allocate the first equal ticket onto existingOrder.
    await h.db.insert(financialTransactionAllocation).values({
      transactionId: tx1.id,
      purchaseId: existingOrder!.id,
      amountMinor: 25_000n,
      confirmsMerchant: true,
    });

    const obs = await h.insertOrderObs(
      "SYN-PRE-ALLOC-POS",
      {
        orderId: "SYN-PRE-ALLOC-POS",
        merchant,
        orderedAt: orderDate,
        currency: "USD",
        printedGrandTotal: 500,
        sourceEvent: "confirmation",
        lines: [
          { title: "Passenger ticket A", amount: 250, lineKind: "principal" },
          { title: "Passenger ticket B", amount: 250, lineKind: "principal" },
        ],
        payments: [
          {
            amount: 250,
            tender: "card",
            cardLastFour: "4242",
            chargedAt: `${orderDate}T12:00:00.000Z`,
            description: "Ticket A",
          },
          {
            amount: 250,
            tender: "card",
            cardLastFour: "4242",
            chargedAt: `${orderDate}T12:00:00.000Z`,
            description: "Ticket B",
          },
        ],
      },
      existingOrder!.id,
    );

    await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: obs.id },
      { actor: ctx.actor },
    );

    // tx2 from a separate CSV export MUST NOT be attached!
    const tx2Allocs = await h.db
      .select()
      .from(financialTransactionAllocation)
      .where(
        and(
          eq(financialTransactionAllocation.transactionId, tx2.id),
          notDeleted(financialTransactionAllocation),
        ),
      );
    expect(tx2Allocs).toHaveLength(0);
  });

  it("writes confirmsMerchant: false on card-matched unmatched-merchant allocations and keeps merchant-vendor inference clean (P1 #5)", async () => {
    const h = await setupMultiChargeHarness();
    const operatingCarrierLabel = "SYNTHETIC OPERATING CARRIER 901";
    const tx1 = await h.seedVerifiedCharge({
      amountMinor: 25_000n,
      providerId: "prov-xmerch-1",
      merchantText: operatingCarrierLabel,
      rawDescription: operatingCarrierLabel,
    });
    const tx2 = await h.seedVerifiedCharge({
      amountMinor: 25_000n,
      providerId: "prov-xmerch-2",
      merchantText: operatingCarrierLabel,
      rawDescription: operatingCarrierLabel,
    });
    const tx3 = await h.seedVerifiedCharge({
      amountMinor: 3_500n,
      providerId: "prov-xmerch-3",
      merchantText: operatingCarrierLabel,
      rawDescription: operatingCarrierLabel,
    });

    const obs = await h.insertOrderObs(
      "SYN-XMERCH-1",
      h.ticketCandidate("SYN-XMERCH-1"),
    );
    const outcome = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: obs.id },
      { actor: ctx.actor },
    );
    expect(outcome.kind).toBe("created_from_order");

    const allocs = await h.db
      .select()
      .from(financialTransactionAllocation)
      .where(
        and(
          inArray(financialTransactionAllocation.transactionId, [
            tx1.id,
            tx2.id,
            tx3.id,
          ]),
          notDeleted(financialTransactionAllocation),
        ),
      );
    expect(allocs).toHaveLength(3);
    expect(allocs.every((a) => !a.confirmsMerchant)).toBe(true);

    // Verify merchant-vendor inference is NOT contaminated with the travel portal vendor.
    const inferences = await merchantVendorInferences(ctx.db, [
      operatingCarrierLabel,
    ]);
    const entry = inferences.get(operatingCarrierLabel.toLowerCase());
    expect(entry?.status ?? "none").toBe("none");
  });

  it("enforces 60-day ORDER_ID_REUSE_DAYS guard and member-deletion protection before multi-charge settlement (P1 #6)", async () => {
    const h = await setupMultiChargeHarness();
    // (a) Reused order number > 60 days old (2026-07-01 vs 2026-10-10 = 101 days)
    // with the same total MUST NOT attach October charges to the old unsettled Purchase!
    const reusedOrderId = "SYN-REUSED-ORD-99";
    const [oldPurchase] = await createPurchaseEventRecords(ctx.db, "purchase", [
      {
        vendorId: h.vendor.id,
        purchaserOverrideId: h.member.id,
        orderId: reusedOrderId,
        date: "2026-07-01",
        statedTotal: 53_500n,
      },
    ]);
    await createPurchaseEventRecords(ctx.db, "expense", [
      {
        purchaseId: oldPurchase!.id,
        name: "Old ticket A",
        cost: 25_000n,
        date: "2026-07-01",
        costType: "services",
        trade: "other",
        lineBasis: "item_line",
        lineKind: "principal",
        economicRole: "vendor",
      },
      {
        purchaseId: oldPurchase!.id,
        name: "Old ticket B",
        cost: 25_000n,
        date: "2026-07-01",
        costType: "services",
        trade: "other",
        lineBasis: "item_line",
        lineKind: "principal",
        economicRole: "vendor",
      },
      {
        purchaseId: oldPurchase!.id,
        name: "Old add-on",
        cost: 3_500n,
        date: "2026-07-01",
        costType: "services",
        trade: "other",
        lineBasis: "item_line",
        lineKind: "principal",
        economicRole: "vendor",
      },
    ]);

    const tx1 = await h.seedVerifiedCharge({
      amountMinor: 25_000n,
      providerId: "prov-reuse-1",
    });
    const tx2 = await h.seedVerifiedCharge({
      amountMinor: 25_000n,
      providerId: "prov-reuse-2",
    });
    const tx3 = await h.seedVerifiedCharge({
      amountMinor: 3_500n,
      providerId: "prov-reuse-3",
    });
    const newObs = await h.insertOrderObs(
      reusedOrderId,
      h.ticketCandidate(reusedOrderId),
    );
    const reuseOutcome = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: newObs.id },
      { actor: ctx.actor },
    );
    expect(reuseOutcome).toMatchObject({
      kind: "conflict",
      reason: "order_id_reused_outside_window",
    });
    const oldPurchaseAllocs = await h.db
      .select()
      .from(financialTransactionAllocation)
      .where(
        and(
          eq(financialTransactionAllocation.purchaseId, oldPurchase!.id),
          notDeleted(financialTransactionAllocation),
        ),
      );
    expect(oldPurchaseAllocs).toHaveLength(0);
    const newChargeAllocs = await h.db
      .select()
      .from(financialTransactionAllocation)
      .where(
        and(
          inArray(financialTransactionAllocation.transactionId, [
            tx1.id,
            tx2.id,
            tx3.id,
          ]),
          notDeleted(financialTransactionAllocation),
        ),
      );
    expect(newChargeAllocs).toHaveLength(0);

    // (b) Bank-lump reconsideration MUST NOT recreate a member-deleted linked Purchase!
    const deletedOrderId = "SYN-DELETED-LINK";
    const [deletedPurchase] = await createPurchaseEventRecords(
      ctx.db,
      "purchase",
      [
        {
          vendorId: h.vendor.id,
          purchaserOverrideId: h.member.id,
          orderId: deletedOrderId,
          date: "2026-11-10",
          statedTotal: 8_000n,
        },
      ],
    );
    await h.insertOrderObs(
      deletedOrderId,
      {
        orderId: deletedOrderId,
        merchant,
        orderedAt: "2026-11-10",
        currency: "USD",
        printedGrandTotal: 80,
        sourceEvent: "confirmation",
        lines: [
          { title: "Leg A", amount: 50, lineKind: "principal" },
          { title: "Leg B", amount: 30, lineKind: "principal" },
        ],
        payments: [
          {
            amount: 50,
            tender: "card",
            cardLastFour: "4242",
            chargedAt: "2026-11-10T12:00:00.000Z",
          },
          {
            amount: 30,
            tender: "card",
            cardLastFour: "4242",
            chargedAt: "2026-11-10T12:00:00.000Z",
          },
        ],
      },
      deletedPurchase!.id,
    );
    // Soft-delete the linked Purchase (member deletion: deletedAt set, mergedIntoId null).
    const delAt = new Date("2026-11-11T00:00:00.000Z");
    await h.db
      .update(purchase)
      .set({ deletedAt: delAt })
      .where(eq(purchase.id, deletedPurchase!.id));
    await h.db
      .update(entityIdentity)
      .set({ deletedAt: delAt, mergedIntoId: null })
      .where(eq(entityIdentity.id, deletedPurchase!.id));

    const delTxA = await h.seedVerifiedCharge({
      amountMinor: 5_000n,
      providerId: "prov-del-a",
      date: "2026-11-11",
    });
    const delTxB = await h.seedVerifiedCharge({
      amountMinor: 3_000n,
      providerId: "prov-del-b",
      date: "2026-11-11",
    });
    await reconcilePurchaseOrder(
      ctx.db,
      { kind: "transaction", transactionId: delTxA.id },
      { actor: ctx.actor },
    );
    await reconcilePurchaseOrder(
      ctx.db,
      { kind: "transaction", transactionId: delTxB.id },
      { actor: ctx.actor },
    );
    // Reconsidering the bank lump MUST NOT recreate deletedOrderId!
    const reconsiderOutcome = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "transaction", transactionId: delTxB.id },
      { actor: ctx.actor },
    );
    expect(reconsiderOutcome).toMatchObject({
      kind: "noop",
      reason: "already_allocated",
    });
    const recreated = await h.db
      .select()
      .from(purchase)
      .where(and(eq(purchase.orderId, deletedOrderId), notDeleted(purchase)));
    expect(recreated).toHaveLength(0);
  });

  it("refuses enriching a Day-15 full-total bank lump from 2 Day-0 card legs + Day-15 notification (P1 #7)", async () => {
    const h = await setupMultiChargeHarness();
    const day15Tx = await h.seedVerifiedCharge({
      amountMinor: 10_000n,
      providerId: "prov-d15-full",
      date: "2026-10-25", // Day 15 after 2026-10-10
    });
    const lumpRes = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "transaction", transactionId: day15Tx.id },
      { actor: ctx.actor },
    );
    expect(lumpRes.kind).toBe("created_from_transaction");
    if (lumpRes.kind !== "created_from_transaction")
      throw new Error("Expected a separate Day-15 bank purchase");
    const lumpId = parseEntityId("purchase", lumpRes.purchaseId);
    const readLump = () =>
      Promise.all([
        h.db
          .select({ orderId: purchase.orderId })
          .from(purchase)
          .where(and(eq(purchase.id, lumpId), notDeleted(purchase))),
        h.db
          .select({ id: expense.id, cost: expense.cost })
          .from(expense)
          .where(and(eq(expense.purchaseId, lumpId), notDeleted(expense))),
        h.db
          .select({
            id: financialTransactionAllocation.id,
            purchaseId: financialTransactionAllocation.purchaseId,
            amountMinor: financialTransactionAllocation.amountMinor,
          })
          .from(financialTransactionAllocation)
          .where(
            and(
              eq(financialTransactionAllocation.transactionId, day15Tx.id),
              notDeleted(financialTransactionAllocation),
            ),
          ),
      ]);
    const before = await readLump();
    expect(before[0]).toEqual([{ orderId: null }]);
    expect(before[1]).toEqual([{ id: lumpRes.expenseId, cost: 10000n }]);
    expect(before[2]).toHaveLength(1);

    const obs = await h.insertOrderObs("SYN-D15-NOTIF", {
      orderId: "SYN-D15-NOTIF",
      merchant,
      orderedAt: orderDate, // 2026-10-10 (Day 0)
      currency: "USD",
      printedGrandTotal: 100,
      sourceEvent: "confirmation",
      lines: [
        { title: "Part A", amount: 40, lineKind: "principal" },
        { title: "Part B", amount: 60, lineKind: "principal" },
      ],
      payments: [
        {
          amount: 40,
          tender: "card",
          cardLastFour: "4242",
          chargedAt: `${orderDate}T12:00:00.000Z`,
        },
        {
          amount: 60,
          tender: "card",
          cardLastFour: "4242",
          chargedAt: `${orderDate}T12:00:00.000Z`,
        },
      ],
      shipments: [
        {
          trackingNumber: "SYN-NOTIF-15",
          shipmentId: null,
          sourceShipmentKey: null,
          distinctPackageEvidence: null,
          carrierId: null,
          carrierName: null,
          extraTrackingNumbers: [],
          purpose: "incoming",
          observations: [
            {
              kind: "vendor_shipped",
              time: { kind: "date", value: "2026-10-25" },
              timeBasis: "notification_received",
              sourceEventKey: null,
              carrierId: null,
              carrierName: null,
              trackingNumber: "SYN-NOTIF-15",
              rawStatus: "Notification received",
              location: null,
            },
          ],
        },
      ],
    });
    const outcome = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: obs.id },
      { actor: ctx.actor },
    );
    expect(outcome.kind).not.toBe("enriched_bank_purchase");
    expect(outcome.kind).not.toBe("merged_duplicate");
    expect(await readLump()).toEqual(before);
  });

  it("refuses automatic fold when competing unpinned/shared-account orders have null ledgerPartyId (P1 #8)", async () => {
    const h = await setupMultiChargeHarness();
    const sharedCard = await insertFieldsFixture(ctx.db, "financialAccount", {
      name: "Synthetic shared household card",
      identity: { kind: "credit_card", network: "visa" },
      ledgerPartyId: null,
      cardNumbers: [
        {
          last4: "7777",
          kind: "primary",
          note: null,
          validFrom: null,
          validTo: null,
        },
      ],
    });
    const tx1 = await h.seedVerifiedCharge({
      amountMinor: 25_000n,
      providerId: "prov-shared-1",
      accountId: sharedCard.id,
    });
    const tx2 = await h.seedVerifiedCharge({
      amountMinor: 25_000n,
      providerId: "prov-shared-2",
      accountId: sharedCard.id,
    });
    const tx3 = await h.seedVerifiedCharge({
      amountMinor: 3_500n,
      providerId: "prov-shared-3",
      accountId: sharedCard.id,
    });
    for (const tx of [tx1, tx2, tx3]) {
      await reconcilePurchaseOrder(
        ctx.db,
        { kind: "transaction", transactionId: tx.id },
        { actor: ctx.actor },
      );
    }

    // Competing unpinned order (ledgerPartyId: null) on the same shared card.
    await h.insertOrderObs(
      "SYN-SHARED-COMPETING",
      {
        orderId: "SYN-SHARED-COMPETING",
        merchant,
        orderedAt: orderDate,
        currency: "USD",
        printedGrandTotal: 250,
        sourceEvent: "confirmation",
        lines: [
          { title: "Competing fare", amount: 250, lineKind: "principal" },
        ],
        payments: [
          {
            amount: 250,
            tender: "card",
            cardLastFour: "7777",
            chargedAt: `${orderDate}T12:00:00.000Z`,
          },
        ],
      },
      null,
      null,
    );

    const sharedCandidate: ExtractedOrderCandidate = {
      ...h.ticketCandidate("SYN-SHARED-MAIN"),
      payments: h.ticketCandidate("SYN-SHARED-MAIN").payments.map((p) => ({
        ...p,
        cardLastFour: "7777",
      })),
    };
    const mainObs = await h.insertOrderObs(
      "SYN-SHARED-MAIN",
      sharedCandidate,
      null,
      null,
    );
    const outcome = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: mainObs.id },
      { actor: ctx.actor },
    );
    expect(outcome.kind).toBe("ambiguous");
    expect((await h.summarizeLiveLedger()).livePurchaseCount).toBe(3);
  });

  it("blocks bank lump eligibility on Purchase-level attachment or Purchase-level member edit (P2 #1)", async () => {
    const h = await setupMultiChargeHarness();
    const txA = await h.seedVerifiedCharge({
      amountMinor: 5_000n,
      providerId: "prov-pdep-a",
    });
    const txB = await h.seedVerifiedCharge({
      amountMinor: 3_000n,
      providerId: "prov-pdep-b",
    });
    const resA = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "transaction", transactionId: txA.id },
      { actor: ctx.actor },
    );
    const resB = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "transaction", transactionId: txB.id },
      { actor: ctx.actor },
    );
    expect(resA.kind).toBe("created_from_transaction");
    expect(resB.kind).toBe("created_from_transaction");

    // Attach a document directly to Purchase A.
    const img = await insertWithShortcode(ctx.db, "image", {
      filename: "synthetic-receipt.jpg",
      key: `synthetic/${randomUUID()}.jpg`,
      contentType: "image/jpeg",
      size: 1024,
    });
    if (resA.kind === "created_from_transaction") {
      await h.db.insert(entityAttachment).values({
        entityKind: "purchase",
        entityId: parseEntityId("purchase", resA.purchaseId),
        imageId: img.id,
        sortOrder: 0,
      });
    }

    const obs = await h.insertOrderObs("SYN-PDEP-1", {
      orderId: "SYN-PDEP-1",
      merchant,
      orderedAt: orderDate,
      currency: "USD",
      printedGrandTotal: 80,
      sourceEvent: "confirmation",
      lines: [
        { title: "Leg A", amount: 50, lineKind: "principal" },
        { title: "Leg B", amount: 30, lineKind: "principal" },
      ],
      payments: [
        {
          amount: 50,
          tender: "card",
          cardLastFour: "4242",
          chargedAt: `${orderDate}T12:00:00.000Z`,
        },
        {
          amount: 30,
          tender: "card",
          cardLastFour: "4242",
          chargedAt: `${orderDate}T12:00:00.000Z`,
        },
      ],
    });
    const blockedByAttachment = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: obs.id },
      { actor: ctx.actor },
    );
    expect(blockedByAttachment).toMatchObject({
      kind: "conflict",
      reason: "ineligible_bank_lump",
    });
    expect((await h.summarizeLiveLedger()).livePurchaseCount).toBe(2);

    // Removing the attachment and instead recording a Purchase-level member edit on Purchase B
    // must ALSO block lump eligibility (`ineligible_bank_lump`).
    if (
      resA.kind === "created_from_transaction" &&
      resB.kind === "created_from_transaction"
    ) {
      await h.db
        .update(entityAttachment)
        .set({ deletedAt: new Date() })
        .where(
          eq(
            entityAttachment.entityId,
            parseEntityId("purchase", resA.purchaseId),
          ),
        );
      await h.db.insert(auditLog).values({
        entityKind: "purchase",
        entityId: parseEntityId("purchase", resB.purchaseId),
        action: "update",
        userId: ctx.actor.userId,
        changes: { displayLabel: { from: merchant, to: "Member renamed" } },
      });
    }
    const blockedByPurchaseEdit = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: obs.id },
      { actor: ctx.actor },
    );
    expect(blockedByPurchaseEdit).toMatchObject({
      kind: "conflict",
      reason: "ineligible_bank_lump",
    });
    expect((await h.summarizeLiveLedger()).livePurchaseCount).toBe(2);
  });

  it("undoes a successful multi-charge fold cleanly and detects post-fold dependency drift (P1 #9)", async () => {
    const h = await setupMultiChargeHarness();
    const tx1 = await h.seedVerifiedCharge({
      amountMinor: 25_000n,
      providerId: "prov-undo-1",
      proofTier: "inferred",
    });
    const tx2 = await h.seedVerifiedCharge({
      amountMinor: 25_000n,
      providerId: "prov-undo-2",
      proofTier: "inferred",
    });
    const tx3 = await h.seedVerifiedCharge({
      amountMinor: 3_500n,
      providerId: "prov-undo-3",
      proofTier: "inferred",
    });
    // Fold 2 bank lumps (tx1, tx2) + 1 unallocated charge (tx3) into a newly converged Purchase.
    const lump1 = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "transaction", transactionId: tx1.id },
      { actor: ctx.actor },
    );
    const lump2 = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "transaction", transactionId: tx2.id },
      { actor: ctx.actor },
    );
    expect(lump1.kind).toBe("created_from_transaction");
    expect(lump2.kind).toBe("created_from_transaction");
    if (
      lump1.kind !== "created_from_transaction" ||
      lump2.kind !== "created_from_transaction"
    ) {
      throw new Error("Expected created_from_transaction for both bank lumps");
    }
    const lump1Id = parseEntityId("purchase", lump1.purchaseId);
    const lump2Id = parseEntityId("purchase", lump2.purchaseId);
    const lump1ExpId = parseEntityId("expense", lump1.expenseId);
    const lump2ExpId = parseEntityId("expense", lump2.expenseId);

    const obs = await h.insertOrderObs(
      "SYN-UNDO-1",
      h.ticketCandidate("SYN-UNDO-1"),
    );
    const folded = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: obs.id },
      { actor: ctx.actor },
    );
    expect(folded.kind).toBe("merged_duplicate");
    if (folded.kind !== "merged_duplicate" || !folded.settlementFoldId) {
      throw new Error("Expected merged_duplicate with settlementFoldId");
    }
    const survivorId = parseEntityId("purchase", folded.purchaseId);
    const foldId = folded.settlementFoldId;

    // Verify post-fold state: lumps retired with merge redirects, proof tiers promoted, obs linked.
    const postFoldIdentities = await h.db
      .select()
      .from(entityIdentity)
      .where(inArray(entityIdentity.id, [lump1Id, lump2Id]));
    expect(postFoldIdentities.every((r) => r.mergedIntoId === survivorId)).toBe(
      true,
    );
    expect(postFoldIdentities).toHaveLength(2);
    const postFoldTxs = await h.db
      .select()
      .from(financialTransaction)
      .where(inArray(financialTransaction.id, [tx1.id, tx2.id, tx3.id]));
    expect(postFoldTxs.every((r) => r.proofTier === "proven")).toBe(true);
    expect(postFoldTxs).toHaveLength(3);
    const [boundObservation] = await h.db
      .select({ purchaseId: sourceOrderObservation.purchaseId })
      .from(sourceOrderObservation)
      .where(eq(sourceOrderObservation.id, obs.id));
    expect(boundObservation?.purchaseId).toBe(survivorId);

    // Execute dependency-checked undo.
    const undone = await undoOrderSettlementSetFold(
      ctx.db,
      { purchaseId: survivorId, foldId },
      ctx.actor,
    );
    expect(undone).toMatchObject({
      foldId,
      survivorPurchaseId: survivorId,
      replayed: false,
    });
    expect(undone.restoredLumpPurchaseIds.sort()).toEqual(
      [lump1Id, lump2Id].sort(),
    );
    expect(undone.restoredLumpExpenseIds.sort()).toEqual(
      [lump1ExpId, lump2ExpId].sort(),
    );
    expect(undone.removedAllocationIds).toHaveLength(1);

    // Replaying the same undo is idempotent.
    const replayed = await undoOrderSettlementSetFold(
      ctx.db,
      { purchaseId: survivorId, foldId },
      ctx.actor,
    );
    expect(replayed.replayed).toBe(true);

    // Verify EVERY piece of pre-fold state is restored cleanly:
    // 1. Bank-lump Purchases & Expenses live again; survivor soft-deleted.
    const restoredPurchases = await h.db
      .select()
      .from(purchase)
      .where(
        and(inArray(purchase.id, [lump1Id, lump2Id]), notDeleted(purchase)),
      );
    expect(restoredPurchases).toHaveLength(2);
    const restoredExpenses = await h.db
      .select()
      .from(expense)
      .where(
        and(inArray(expense.id, [lump1ExpId, lump2ExpId]), notDeleted(expense)),
      );
    expect(restoredExpenses).toHaveLength(2);
    const [deletedSurvivor] = await h.db
      .select()
      .from(purchase)
      .where(eq(purchase.id, survivorId));
    expect(deletedSurvivor?.deletedAt).toBeInstanceOf(Date);

    // 2. Entity merge redirects cleared.
    const restoredIdentities = await h.db
      .select()
      .from(entityIdentity)
      .where(inArray(entityIdentity.id, [lump1Id, lump2Id]));
    expect(restoredIdentities).toHaveLength(2);
    expect(
      restoredIdentities.every(
        (r) => r.mergedIntoId === null && r.deletedAt === null,
      ),
    ).toBe(true);

    // 3. Transferred allocations back on original lumps; unallocated tx3 unallocated again.
    const restoredAllocs = await h.db
      .select()
      .from(financialTransactionAllocation)
      .where(
        and(
          inArray(financialTransactionAllocation.transactionId, [
            tx1.id,
            tx2.id,
            tx3.id,
          ]),
          notDeleted(financialTransactionAllocation),
        ),
      );
    expect(
      restoredAllocs
        .map((a) => [a.transactionId, a.purchaseId])
        .sort((a, b) => a[0]!.localeCompare(b[0]!)),
    ).toEqual(
      [
        [tx1.id, lump1Id],
        [tx2.id, lump2Id],
      ].sort((a, b) => a[0]!.localeCompare(b[0]!)),
    );

    // 4. Source observation binding restored to null.
    const [restoredObs] = await h.db
      .select()
      .from(sourceOrderObservation)
      .where(eq(sourceOrderObservation.id, obs.id));
    expect(restoredObs?.purchaseId).toBeNull();

    // 5. Promoted proof tiers restored back to "inferred".
    const restoredTxs = await h.db
      .select()
      .from(financialTransaction)
      .where(inArray(financialTransaction.id, [tx1.id, tx2.id, tx3.id]));
    expect(restoredTxs).toHaveLength(3);
    expect(restoredTxs.every((r) => r.proofTier === "inferred")).toBe(true);

    // 6. Re-fold succeeds cleanly, and mutating a survivor Expense afterwards blocks undo!
    const refolded = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: obs.id },
      { actor: ctx.actor },
    );
    expect(refolded.kind).toBe("merged_duplicate");
    if (refolded.kind !== "merged_duplicate" || !refolded.settlementFoldId) {
      throw new Error("Expected second merged_duplicate with settlementFoldId");
    }
    await h.db
      .update(expense)
      .set({ notes: "Post-fold member edit" })
      .where(
        and(
          eq(
            expense.purchaseId,
            parseEntityId("purchase", refolded.purchaseId),
          ),
          notDeleted(expense),
        ),
      );
    await expect(
      undoOrderSettlementSetFold(
        ctx.db,
        { purchaseId: refolded.purchaseId, foldId: refolded.settlementFoldId },
        ctx.actor,
      ),
    ).rejects.toThrow(/changed after the fold/i);
  });

  it("handles malformed retained date strings without crashing convergence SQL casts (P2 #3)", async () => {
    const h = await setupMultiChargeHarness();
    // Seed an unrelated observation with a malformed retained calendar date ("2026-02-30").
    await h.insertOrderObs("SYN-BAD-DATE", {
      orderId: "SYN-BAD-DATE",
      merchant,
      orderedAt: "2026-02-30",
      currency: "USD",
      printedGrandTotal: 250,
      sourceEvent: "confirmation",
      lines: [{ title: "Bad date item", amount: 250, lineKind: "principal" }],
      payments: [
        {
          amount: 250,
          tender: "card",
          cardLastFour: "4242",
          chargedAt: "2026-02-30T12:00:00Z",
        },
      ],
    });
    const tx = await h.seedVerifiedCharge({
      amountMinor: 25_000n,
      providerId: "prov-bad-date-check",
    });
    const converged = await convergeFinancialEvidence(
      ctx.db,
      {
        transactionId: parseShortcodeFor("financialTransaction", tx.shortcode),
      },
      ctx.actor,
    );
    expect(converged.status).toBe("applied");

    // Directly test safeSqlUtcDate in PostgreSQL for year 0000, non-existent calendar days,
    // non-date text (proving CASE WHEN barrier before ::int casts), and valid dates/offsets.
    const checkDate = async (value: string) => {
      const result = await h.db.execute(
        sql`SELECT ${safeSqlUtcDate(sql`${value}::text`)}::text AS parsed`,
      );
      const row = (
        result as unknown as { rows: Array<{ parsed: string | null }> }
      ).rows[0];
      return row?.parsed ?? null;
    };
    expect(await checkDate("0000-01-01")).toBeNull();
    expect(await checkDate("0000-02-29")).toBeNull();
    expect(await checkDate("2026-02-30")).toBeNull();
    expect(await checkDate("2026-02-29")).toBeNull();
    expect(await checkDate("not-a-date")).toBeNull();
    expect(await checkDate("2024-02-29")).toBe("2024-02-29");
    expect(await checkDate("2026-09-01")).toBe("2026-09-01");
    expect(await checkDate("2026-09-01T23:30:00-04:00")).toBe("2026-09-02");
  });

  it("routes bank-triggered multi-leg unique capacity match through planner and rejects positioned CSV second ticket (P1 #1)", async () => {
    const h = await setupMultiChargeHarness();
    await h.db
      .insert(externalSource)
      .values({ slug: "csv", label: "CSV Export" })
      .onConflictDoNothing();
    const impA = await insertWithShortcode(ctx.db, "transactionImport", {
      source: "csv",
      label: "Synthetic CSV BankTrig A",
      fingerprint: `csv-bt-a-${randomUUID()}`,
    });
    const impB = await insertWithShortcode(ctx.db, "transactionImport", {
      source: "csv",
      label: "Synthetic CSV BankTrig B",
      fingerprint: `csv-bt-b-${randomUUID()}`,
    });

    const tx1 = await h.seedVerifiedCharge({
      amountMinor: 25_000n,
      providerId: null,
      positioned: { importId: impA.id, position: 1 },
    });
    const tx2 = await h.seedVerifiedCharge({
      amountMinor: 25_000n,
      providerId: null,
      positioned: { importId: impB.id, position: 1 },
    });

    const [existingOrder] = await createPurchaseEventRecords(
      ctx.db,
      "purchase",
      [
        {
          vendorId: h.vendor.id,
          purchaserOverrideId: h.member.id,
          orderId: "SYN-BANK-TRIG-POS",
          date: orderDate,
          statedTotal: 50_000n,
        },
      ],
    );
    await createPurchaseEventRecords(ctx.db, "expense", [
      {
        purchaseId: existingOrder!.id,
        name: "Passenger ticket A",
        cost: 25_000n,
        date: orderDate,
        costType: "services",
        trade: "other",
        lineBasis: "item_line",
        lineKind: "principal",
        economicRole: "vendor",
      },
      {
        purchaseId: existingOrder!.id,
        name: "Passenger ticket B",
        cost: 25_000n,
        date: orderDate,
        costType: "services",
        trade: "other",
        lineBasis: "item_line",
        lineKind: "principal",
        economicRole: "vendor",
      },
    ]);
    // Pre-allocate first equal ticket so remaining capacity == 25_000n == tx2.amount!
    await h.db.insert(financialTransactionAllocation).values({
      transactionId: tx1.id,
      purchaseId: existingOrder!.id,
      amountMinor: 25_000n,
      confirmsMerchant: true,
    });
    await h.insertOrderObs(
      "SYN-BANK-TRIG-POS",
      {
        orderId: "SYN-BANK-TRIG-POS",
        merchant,
        orderedAt: orderDate,
        currency: "USD",
        printedGrandTotal: 500,
        sourceEvent: "confirmation",
        lines: [
          { title: "Passenger ticket A", amount: 250, lineKind: "principal" },
          { title: "Passenger ticket B", amount: 250, lineKind: "principal" },
        ],
        payments: [
          {
            amount: 250,
            tender: "card",
            cardLastFour: "4242",
            chargedAt: `${orderDate}T12:00:00.000Z`,
            description: "Ticket A",
          },
          {
            amount: 250,
            tender: "card",
            cardLastFour: "4242",
            chargedAt: `${orderDate}T12:00:00.000Z`,
            description: "Ticket B",
          },
        ],
      },
      existingOrder!.id,
    );

    // Trigger via the BANK TRANSACTION — must route through planOrderSettlementSet
    // and refuse instead of falling through to direct allocateBankTransactionToPurchase!
    const bankRes = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "transaction", transactionId: tx2.id },
      { actor: ctx.actor },
    );
    expect(bankRes.kind).toBe("noop");

    const tx2Allocs = await h.db
      .select()
      .from(financialTransactionAllocation)
      .where(
        and(
          eq(financialTransactionAllocation.transactionId, tx2.id),
          notDeleted(financialTransactionAllocation),
        ),
      );
    expect(tx2Allocs).toHaveLength(0);

    // Also verify bank-triggered direct single-leg match with unmatched merchant text
    // sets confirmsMerchant: false (never defaults confirmsMerchant: true!).
    const singleObs = await h.insertOrderObs("SYN-SINGLE-UNMATCHED-MERCH", {
      orderId: "SYN-SINGLE-UNMATCHED-MERCH",
      merchant,
      orderedAt: orderDate,
      currency: "USD",
      printedGrandTotal: 75,
      sourceEvent: "confirmation",
      lines: [{ title: "Single item", amount: 75, lineKind: "principal" }],
      payments: [
        {
          amount: 75,
          tender: "card",
          cardLastFour: "4242",
          chargedAt: `${orderDate}T12:00:00.000Z`,
        },
      ],
    });
    const createdSingle = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: singleObs.id },
      { actor: ctx.actor },
    );
    expect(createdSingle.kind).toBe("created_from_order");

    const unmatchedTx = await h.seedVerifiedCharge({
      amountMinor: 7_500n,
      providerId: "prov-single-unmatched",
      merchantText: "SQ *UNRELATED PAYMENT GATEWAY",
      rawDescription: "SQ *UNRELATED PAYMENT GATEWAY",
    });
    const singleBankRes = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "transaction", transactionId: unmatchedTx.id },
      { actor: ctx.actor },
    );
    expect(singleBankRes.kind).toBe("allocated_existing");
    const [unmatchedAlloc] = await h.db
      .select()
      .from(financialTransactionAllocation)
      .where(
        and(
          eq(financialTransactionAllocation.transactionId, unmatchedTx.id),
          notDeleted(financialTransactionAllocation),
        ),
      );
    expect(unmatchedAlloc?.confirmsMerchant).toBe(false);
  });

  it("refuses multi-leg changed-total revision with positioned CSV charges from separate imports without rewriting or allocating (P1 #2)", async () => {
    const h = await setupMultiChargeHarness();
    await h.db
      .insert(externalSource)
      .values({ slug: "csv", label: "CSV Export" })
      .onConflictDoNothing();
    const impA = await insertWithShortcode(ctx.db, "transactionImport", {
      source: "csv",
      label: "Synthetic CSV Rev A",
      fingerprint: `csv-rev-a-${randomUUID()}`,
    });
    const impB = await insertWithShortcode(ctx.db, "transactionImport", {
      source: "csv",
      label: "Synthetic CSV Rev B",
      fingerprint: `csv-rev-b-${randomUUID()}`,
    });

    const revOrderId = "SYN-MULTI-REV-POS-1";
    // Initial $400 order observation booked onto survivor with 0 allocations.
    const initialObs = await h.insertOrderObs(revOrderId, {
      orderId: revOrderId,
      merchant,
      orderedAt: orderDate,
      currency: "USD",
      printedGrandTotal: 400,
      sourceEvent: "confirmation",
      lines: [
        { title: "Initial fare A", amount: 200, lineKind: "principal" },
        { title: "Initial fare B", amount: 200, lineKind: "principal" },
      ],
      payments: [],
    });
    const initialBooked = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: initialObs.id },
      { actor: ctx.actor },
    );
    expect(initialBooked.kind).toBe("created_from_order");
    if (initialBooked.kind !== "created_from_order") {
      throw new Error("Expected created_from_order");
    }
    const survivorId = parseEntityId("purchase", initialBooked.purchaseId);

    // Seed 2 equal $250 positioned charges from SEPARATE CSV imports + 1 distinct $35 verified charge.
    const txPos1 = await h.seedVerifiedCharge({
      amountMinor: 25_000n,
      providerId: null,
      positioned: { importId: impA.id, position: 1 },
    });
    const txPos2 = await h.seedVerifiedCharge({
      amountMinor: 25_000n,
      providerId: null,
      positioned: { importId: impB.id, position: 1 },
    });
    const txAddOn = await h.seedVerifiedCharge({
      amountMinor: 3_500n,
      providerId: "prov-rev-addon",
    });

    // Changed-total revision ($535) with 3 payment legs arrives for the same order!
    const revisedObs = await h.insertOrderObs(
      revOrderId,
      h.ticketCandidate(revOrderId),
    );
    const revOutcome = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: revisedObs.id },
      { actor: ctx.actor },
    );
    expect(revOutcome.kind).toBe("conflict");

    // Survivor expenses MUST NOT be rewritten (still the original $400 lines),
    // and ZERO allocations may be inserted!
    const survivorExpenses = await h.db
      .select()
      .from(expense)
      .where(and(eq(expense.purchaseId, survivorId), notDeleted(expense)));
    expect(survivorExpenses.map((e) => e.cost)).toEqual([20_000n, 20_000n]);

    const allocs = await h.db
      .select()
      .from(financialTransactionAllocation)
      .where(
        and(
          inArray(financialTransactionAllocation.transactionId, [
            txPos1.id,
            txPos2.id,
            txAddOn.id,
          ]),
          notDeleted(financialTransactionAllocation),
        ),
      );
    expect(allocs).toHaveLength(0);
  });

  it("restores transitive merge redirects, blocks post-fold survivor drift, and cleans up fold-created aliases and email links on undo (P1 #4)", async () => {
    const h = await setupMultiChargeHarness();
    const orderId = "SYN-UNDO-FULL-DEP-1";
    const aliasValue = `SYN-ALIAS-UNDO-${randomUUID().slice(0, 8)}`;

    // Seed an email + OrderMailEvent matching `orderId` so `writeExactOrderEmailLinks`
    // creates an exact-order email link decision and EmailPurchaseLink row during the fold.
    const mailChecksum = randomUUID().replace(/-/g, "").repeat(2);
    const originalMail = await retainedMailFixture(ctx.db, {
      ledgerPartyId: h.member.id,
      vendorId: h.vendor.id,
      mailboxId: "synthetic-undo-mailbox",
      messageId: `undo-msg-${randomUUID()}`,
      checksum: mailChecksum,
      sender: "orders@synthetic-travel.example",
      subject: `Order ${orderId}`,
      receivedAt: new Date(`${orderDate}T13:00:00.000Z`),
    });
    const [mailEvent] = await h.db
      .insert(orderMailEvent)
      .values({
        orderMailId: originalMail.id,
        event: "placed",
        orderId,
        sourceKey: `undo-event-${randomUUID()}`,
      })
      .returning();
    const [linkedEmailRow] = await h.db
      .select()
      .from(email)
      .where(eq(email.orderMailId, originalMail.id));
    if (!mailEvent || !linkedEmailRow) {
      throw new Error("Expected retained mail and orderMailEvent");
    }

    const tx1 = await h.seedVerifiedCharge({
      amountMinor: 25_000n,
      providerId: "prov-undo4-1",
    });
    const tx2 = await h.seedVerifiedCharge({
      amountMinor: 25_000n,
      providerId: "prov-undo4-2",
    });
    await h.seedVerifiedCharge({
      amountMinor: 3_500n,
      providerId: "prov-undo4-3",
    });

    // Book tx1 and tx2 as bank lumps; leave tx3 unallocated.
    const lump1Res = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "transaction", transactionId: tx1.id },
      { actor: ctx.actor },
    );
    const lump2Res = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "transaction", transactionId: tx2.id },
      { actor: ctx.actor },
    );
    if (
      lump1Res.kind !== "created_from_transaction" ||
      lump2Res.kind !== "created_from_transaction"
    ) {
      throw new Error("Expected two bank lumps");
    }
    const lump1Id = parseEntityId("purchase", lump1Res.purchaseId);

    // (a) Seed an older soft-deleted Purchase whose Entity.mergedIntoId points to lump1Id!
    const [olderMergedPurchase] = await createPurchaseEventRecords(
      ctx.db,
      "purchase",
      [
        {
          vendorId: h.vendor.id,
          purchaserOverrideId: h.member.id,
          date: orderDate,
          statedTotal: 25_000n,
        },
      ],
    );
    const oldMergedAt = new Date("2026-10-09T12:00:00.000Z");
    await h.db
      .update(purchase)
      .set({ deletedAt: oldMergedAt })
      .where(eq(purchase.id, olderMergedPurchase!.id));
    await h.db
      .update(entityIdentity)
      .set({ deletedAt: oldMergedAt, mergedIntoId: lump1Id })
      .where(eq(entityIdentity.id, olderMergedPurchase!.id));

    const obs = await h.insertOrderObs(orderId, {
      ...h.ticketCandidate(orderId),
      orderAliases: [
        {
          source: "synthetic-portal",
          kind: "platform_order_id",
          value: aliasValue,
        },
      ],
    });
    // Pin the order's purchaser so exact-order email link projection owns the survivor.
    await h.db.insert(decision).values({
      channel: "assignment",
      subject: `order:vendor:${h.vendor.id}:${orderId}`,
      slot: "purchaserId",
      field: "purchaserId",
      kind: "set",
      value: h.member.id,
      actorKind: "member",
      actorId: ctx.actor.userId,
    });
    const folded = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: obs.id },
      { actor: ctx.actor },
    );
    expect(folded.kind).toBe("merged_duplicate");
    if (folded.kind !== "merged_duplicate" || !folded.settlementFoldId) {
      throw new Error("Expected merged_duplicate with settlementFoldId");
    }
    const survivorId = parseEntityId("purchase", folded.purchaseId);

    // Verify transitive redirect was path-compressed onto survivorId, and alias + email link exist.
    const [redirectedAfterFold] = await h.db
      .select()
      .from(entityIdentity)
      .where(eq(entityIdentity.id, olderMergedPurchase!.id));
    expect(redirectedAfterFold?.mergedIntoId).toBe(survivorId);

    const aliasesAfterFold = await h.db
      .select()
      .from(entityExternalId)
      .where(
        and(
          eq(entityExternalId.entityKind, "purchase"),
          eq(entityExternalId.entityId, survivorId),
          notDeleted(entityExternalId),
        ),
      );
    expect(aliasesAfterFold).toHaveLength(1);
    const emailLinksAfterFold = await h.db
      .select()
      .from(emailPurchaseLink)
      .where(eq(emailPurchaseLink.purchaseId, survivorId));
    expect(emailLinksAfterFold.length).toBeGreaterThanOrEqual(1);

    // Undo the fold: transitive redirect MUST restore to lump1Id, and fold-created
    // aliases & email links on the newly created survivor MUST be cleaned up!
    await undoOrderSettlementSetFold(
      ctx.db,
      { purchaseId: survivorId, foldId: folded.settlementFoldId },
      ctx.actor,
    );

    const [redirectedAfterUndo] = await h.db
      .select()
      .from(entityIdentity)
      .where(eq(entityIdentity.id, olderMergedPurchase!.id));
    expect(redirectedAfterUndo?.mergedIntoId).toBe(lump1Id);

    const liveAliasesAfterUndo = await h.db
      .select()
      .from(entityExternalId)
      .where(
        and(
          eq(entityExternalId.entityKind, "purchase"),
          eq(entityExternalId.entityId, survivorId),
          notDeleted(entityExternalId),
        ),
      );
    expect(liveAliasesAfterUndo).toHaveLength(0);

    const emailLinksAfterUndo = await h.db
      .select()
      .from(emailPurchaseLink)
      .where(eq(emailPurchaseLink.purchaseId, survivorId));
    expect(emailLinksAfterUndo).toHaveLength(0);

    const activeEmailLinkDecisions = await h.db
      .select()
      .from(decisionCurrentState)
      .where(
        and(
          eq(decisionCurrentState.subject, `email:${linkedEmailRow.id}`),
          eq(decisionCurrentState.channel, "assignment"),
          eq(decisionCurrentState.kind, "set"),
          sql`${decisionCurrentState.slot} LIKE ${`link:${survivorId}:%`}`,
        ),
      );
    expect(activeEmailLinkDecisions).toHaveLength(0);

    // (b) Re-fold succeeds cleanly (proving the cleaned-up order alias can be reclaimed!),
    // and post-fold shipment, attachment, or observation on survivor EACH block undo!
    const refolded = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: obs.id },
      { actor: ctx.actor },
    );
    expect(refolded.kind).toBe("merged_duplicate");
    if (refolded.kind !== "merged_duplicate" || !refolded.settlementFoldId) {
      throw new Error("Expected second merged_duplicate with settlementFoldId");
    }
    const survivor2Id = parseEntityId("purchase", refolded.purchaseId);
    const fold2Id = refolded.settlementFoldId;

    // 1. Post-fold shipment blocks undo.
    const postShipment = await insertWithShortcode(ctx.db, "shipment", {
      name: "Post-fold parcel",
      purchaseId: survivor2Id,
    });
    await expect(
      undoOrderSettlementSetFold(
        ctx.db,
        { purchaseId: survivor2Id, foldId: fold2Id },
        ctx.actor,
      ),
    ).rejects.toThrow(/changed after the fold/i);
    await h.db
      .update(shipment)
      .set({ deletedAt: new Date() })
      .where(eq(shipment.id, postShipment.id));

    // 2. Post-fold entityAttachment blocks undo.
    const postImg = await insertWithShortcode(ctx.db, "image", {
      filename: "post-fold-doc.jpg",
      key: `synthetic/post-fold-${randomUUID()}.jpg`,
      contentType: "image/jpeg",
      size: 512,
    });
    const [postAttach] = await h.db
      .insert(entityAttachment)
      .values({
        entityKind: "purchase",
        entityId: survivor2Id,
        imageId: postImg.id,
        sortOrder: 0,
      })
      .returning();
    await expect(
      undoOrderSettlementSetFold(
        ctx.db,
        { purchaseId: survivor2Id, foldId: fold2Id },
        ctx.actor,
      ),
    ).rejects.toThrow(/changed after the fold/i);
    await h.db
      .update(entityAttachment)
      .set({ deletedAt: new Date() })
      .where(eq(entityAttachment.id, postAttach!.id));

    // 3. Post-fold sourceOrderObservation bound to survivor blocks undo.
    const postObs = await h.insertOrderObs(
      "SYN-POST-FOLD-OBS-1",
      {
        ...h.ticketCandidate("SYN-POST-FOLD-OBS-1"),
        orderId: "SYN-POST-FOLD-OBS-1",
      },
      survivor2Id,
    );
    await expect(
      undoOrderSettlementSetFold(
        ctx.db,
        { purchaseId: survivor2Id, foldId: fold2Id },
        ctx.actor,
      ),
    ).rejects.toThrow(/changed after the fold/i);
    await h.db
      .update(sourceOrderObservation)
      .set({ purchaseId: null })
      .where(eq(sourceOrderObservation.id, postObs.id));
    await expect(
      undoOrderSettlementSetFold(
        ctx.db,
        { purchaseId: survivor2Id, foldId: fold2Id },
        ctx.actor,
      ),
    ).resolves.toMatchObject({ foldId: fold2Id, replayed: false });
  });

  it("enforces 60-day ORDER_ID_REUSE_DAYS even when an older >60-day bound observation exists in priorScopeObservations (#6)", async () => {
    const h = await setupMultiChargeHarness();
    const reusedOrderId = "SYN-REUSED-BOUND-OBS-60";
    const [oldPurchase] = await createPurchaseEventRecords(ctx.db, "purchase", [
      {
        vendorId: h.vendor.id,
        purchaserOverrideId: h.member.id,
        orderId: reusedOrderId,
        date: "2026-07-01",
        statedTotal: 53_500n,
      },
    ]);
    await createPurchaseEventRecords(ctx.db, "expense", [
      {
        purchaseId: oldPurchase!.id,
        name: "July ticket A",
        cost: 25_000n,
        date: "2026-07-01",
        costType: "services",
        trade: "other",
        lineBasis: "item_line",
        lineKind: "principal",
        economicRole: "vendor",
      },
      {
        purchaseId: oldPurchase!.id,
        name: "July ticket B",
        cost: 25_000n,
        date: "2026-07-01",
        costType: "services",
        trade: "other",
        lineBasis: "item_line",
        lineKind: "principal",
        economicRole: "vendor",
      },
      {
        purchaseId: oldPurchase!.id,
        name: "July seat add-on",
        cost: 3_500n,
        date: "2026-07-01",
        costType: "services",
        trade: "other",
        lineBasis: "item_line",
        lineKind: "principal",
        economicRole: "vendor",
      },
    ]);
    // Seed an older >60-day observation ALREADY bound to oldPurchase so it appears in priorScopeObservations!
    await h.insertOrderObs(
      reusedOrderId,
      {
        ...h.ticketCandidate(reusedOrderId),
        orderedAt: "2026-07-01",
        payments: [
          {
            amount: 250,
            tender: "card",
            cardLastFour: "4242",
            chargedAt: "2026-07-01T12:00:00.000Z",
            description: "Ticket A",
          },
          {
            amount: 250,
            tender: "card",
            cardLastFour: "4242",
            chargedAt: "2026-07-01T12:00:00.000Z",
            description: "Ticket B",
          },
          {
            amount: 35,
            tender: "card",
            cardLastFour: "4242",
            chargedAt: "2026-07-01T12:00:00.000Z",
            description: "Seat add-on",
          },
        ],
      },
      oldPurchase!.id,
    );

    const tx1 = await h.seedVerifiedCharge({
      amountMinor: 25_000n,
      providerId: "prov-reuse-bound-1",
    });
    const tx2 = await h.seedVerifiedCharge({
      amountMinor: 25_000n,
      providerId: "prov-reuse-bound-2",
    });
    const tx3 = await h.seedVerifiedCharge({
      amountMinor: 3_500n,
      providerId: "prov-reuse-bound-3",
    });
    const newObs = await h.insertOrderObs(
      reusedOrderId,
      h.ticketCandidate(reusedOrderId),
    );

    const outcome = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: newObs.id },
      { actor: ctx.actor },
    );
    expect(outcome).toMatchObject({
      kind: "conflict",
      reason: "order_id_reused_outside_window",
    });

    const oldAllocs = await h.db
      .select()
      .from(financialTransactionAllocation)
      .where(
        and(
          eq(financialTransactionAllocation.purchaseId, oldPurchase!.id),
          notDeleted(financialTransactionAllocation),
        ),
      );
    expect(oldAllocs).toHaveLength(0);
    const newAllocs = await h.db
      .select()
      .from(financialTransactionAllocation)
      .where(
        and(
          inArray(financialTransactionAllocation.transactionId, [
            tx1.id,
            tx2.id,
            tx3.id,
          ]),
          notDeleted(financialTransactionAllocation),
        ),
      );
    expect(newAllocs).toHaveLength(0);
  });

  it("enforces complete-proof conservation when reinstating a cancelled order with multi-leg charges", async () => {
    const h = await setupMultiChargeHarness();

    // Case (a): Valid 60 + 40 split restores a cancelled $100 order cleanly with both allocations.
    const validOrderId = "SYN-CANCEL-SPLIT-OK-1";
    const initialObs = await h.insertOrderObs(validOrderId, {
      orderId: validOrderId,
      merchant,
      orderedAt: orderDate,
      currency: "USD",
      printedGrandTotal: 100,
      sourceEvent: "confirmation",
      lines: [
        { title: "Segment A", amount: 60, lineKind: "principal" },
        { title: "Segment B", amount: 40, lineKind: "principal" },
      ],
      payments: [],
    });
    const booked = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: initialObs.id },
      { actor: ctx.actor },
    );
    expect(booked.kind).toBe("created_from_order");
    if (booked.kind !== "created_from_order") {
      throw new Error("Expected created_from_order");
    }
    const validPurchaseId = parseEntityId("purchase", booked.purchaseId);

    const cancelObs = await h.insertOrderObs(validOrderId, {
      orderId: validOrderId,
      merchant,
      orderedAt: orderDate,
      currency: "USD",
      printedGrandTotal: 100,
      sourceEvent: "cancelled",
      lines: [
        { title: "Segment A", amount: 60, lineKind: "principal" },
        { title: "Segment B", amount: 40, lineKind: "principal" },
      ],
      payments: [],
    });
    await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: cancelObs.id },
      { actor: ctx.actor },
    );
    const [cancelledRow] = await h.db
      .select()
      .from(purchase)
      .where(eq(purchase.id, validPurchaseId));
    expect(cancelledRow?.lifecycleDisposition).toBe("cancelled");

    const tx60 = await h.seedVerifiedCharge({
      amountMinor: 6_000n,
      providerId: "prov-cancel-ok-60",
    });
    const tx40 = await h.seedVerifiedCharge({
      amountMinor: 4_000n,
      providerId: "prov-cancel-ok-40",
    });

    const reinstateObs = await h.insertOrderObs(validOrderId, {
      orderId: validOrderId,
      merchant,
      orderedAt: orderDate,
      currency: "USD",
      printedGrandTotal: 100,
      sourceEvent: "confirmation",
      lines: [
        { title: "Segment A", amount: 60, lineKind: "principal" },
        { title: "Segment B", amount: 40, lineKind: "principal" },
      ],
      payments: [
        {
          amount: 60,
          tender: "card",
          cardLastFour: "4242",
          chargedAt: `${orderDate}T12:00:00.000Z`,
          description: "Segment A",
        },
        {
          amount: 40,
          tender: "card",
          cardLastFour: "4242",
          chargedAt: `${orderDate}T12:00:00.000Z`,
          description: "Segment B",
        },
      ],
    });
    const reinstated = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: reinstateObs.id },
      { actor: ctx.actor },
    );
    expect(reinstated).toMatchObject({
      kind: "noop",
      reason: "cancelled_order_reinstated_by_bank",
      purchaseId: validPurchaseId,
    });

    const [restoredPurchase] = await h.db
      .select()
      .from(purchase)
      .where(eq(purchase.id, validPurchaseId));
    expect(restoredPurchase?.lifecycleDisposition).toBe("active");
    expect(restoredPurchase?.statedTotal).toBe(10_000n);

    const restoredExpenses = await h.db
      .select()
      .from(expense)
      .where(and(eq(expense.purchaseId, validPurchaseId), notDeleted(expense)));
    expect(
      restoredExpenses.reduce((sum, row) => sum + (row.cost ?? 0n), 0n),
    ).toBe(10_000n);
    expect(restoredExpenses.every((row) => row.offsetsExpenseId === null)).toBe(
      true,
    );

    const restoredAllocs = await h.db
      .select()
      .from(financialTransactionAllocation)
      .where(
        and(
          eq(financialTransactionAllocation.purchaseId, validPurchaseId),
          notDeleted(financialTransactionAllocation),
        ),
      );
    expect(restoredAllocs).toHaveLength(2);
    expect(restoredAllocs.reduce((sum, row) => sum + row.amountMinor, 0n)).toBe(
      10_000n,
    );
    expect(new Set(restoredAllocs.map((row) => row.transactionId))).toEqual(
      new Set([tx60.id, tx40.id]),
    );

    // Case (b): Original $60 cancelled order with a revised 60 + 40 payment set MUST be
    // refused with zero mutations (stays cancelled, offsets intact, 0 allocations, obs unlinked).
    const mismatchOrderId = "SYN-CANCEL-SPLIT-MISMATCH-1";
    const smallObs = await h.insertOrderObs(mismatchOrderId, {
      orderId: mismatchOrderId,
      merchant,
      orderedAt: orderDate,
      currency: "USD",
      printedGrandTotal: 60,
      sourceEvent: "confirmation",
      lines: [{ title: "Original $60 leg", amount: 60, lineKind: "principal" }],
      payments: [],
    });
    const bookedSmall = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: smallObs.id },
      { actor: ctx.actor },
    );
    expect(bookedSmall.kind).toBe("created_from_order");
    if (bookedSmall.kind !== "created_from_order") {
      throw new Error("Expected created_from_order for $60 order");
    }
    const smallPurchaseId = parseEntityId("purchase", bookedSmall.purchaseId);

    const cancelSmallObs = await h.insertOrderObs(mismatchOrderId, {
      orderId: mismatchOrderId,
      merchant,
      orderedAt: orderDate,
      currency: "USD",
      printedGrandTotal: 60,
      sourceEvent: "cancelled",
      lines: [{ title: "Original $60 leg", amount: 60, lineKind: "principal" }],
      payments: [],
    });
    await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: cancelSmallObs.id },
      { actor: ctx.actor },
    );

    const revTx60 = await h.seedVerifiedCharge({
      amountMinor: 6_000n,
      providerId: "prov-cancel-bad-60",
    });
    const revTx40 = await h.seedVerifiedCharge({
      amountMinor: 4_000n,
      providerId: "prov-cancel-bad-40",
    });

    const revisedObs = await h.insertOrderObs(mismatchOrderId, {
      orderId: mismatchOrderId,
      merchant,
      orderedAt: orderDate,
      currency: "USD",
      printedGrandTotal: 100,
      sourceEvent: "confirmation",
      lines: [
        { title: "Original $60 leg", amount: 60, lineKind: "principal" },
        { title: "Added $40 leg", amount: 40, lineKind: "principal" },
      ],
      payments: [
        {
          amount: 60,
          tender: "card",
          cardLastFour: "4242",
          chargedAt: `${orderDate}T12:00:00.000Z`,
          description: "Leg 1",
        },
        {
          amount: 40,
          tender: "card",
          cardLastFour: "4242",
          chargedAt: `${orderDate}T12:00:00.000Z`,
          description: "Leg 2",
        },
      ],
    });
    const refused = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: revisedObs.id },
      { actor: ctx.actor },
    );
    expect(refused).toMatchObject({
      kind: "conservation_mismatch",
      reason: "cancelled_order_reinstatement_mismatch",
      purchaseId: smallPurchaseId,
      expectedMinor: 6_000n,
      actualMinor: 10_000n,
    });

    const [smallAfter] = await h.db
      .select()
      .from(purchase)
      .where(eq(purchase.id, smallPurchaseId));
    expect(smallAfter?.lifecycleDisposition).toBe("cancelled");
    expect(smallAfter?.statedTotal).toBe(0n);

    const smallExpensesAfter = await h.db
      .select()
      .from(expense)
      .where(and(eq(expense.purchaseId, smallPurchaseId), notDeleted(expense)));
    expect(smallExpensesAfter).toHaveLength(2);
    expect(
      smallExpensesAfter.reduce((sum, row) => sum + (row.cost ?? 0n), 0n),
    ).toBe(0n);

    const mismatchAllocs = await h.db
      .select()
      .from(financialTransactionAllocation)
      .where(
        and(
          inArray(financialTransactionAllocation.transactionId, [
            revTx60.id,
            revTx40.id,
          ]),
          notDeleted(financialTransactionAllocation),
        ),
      );
    expect(mismatchAllocs).toHaveLength(0);

    const [revisedObsAfter] = await h.db
      .select()
      .from(sourceOrderObservation)
      .where(eq(sourceOrderObservation.id, revisedObs.id));
    expect(revisedObsAfter?.purchaseId).toBeNull();
  });

  it("refuses a positive fee transaction matching the remaining balance of a partially settled purchase", async () => {
    const h = await setupMultiChargeHarness();

    const [partialPurchase] = await createPurchaseEventRecords(
      ctx.db,
      "purchase",
      [
        {
          vendorId: h.vendor.id,
          purchaserOverrideId: h.member.id,
          orderId: "SYN-FEE-BYPASS-1",
          date: orderDate,
          statedTotal: 50_000n,
        },
      ],
    );
    await createPurchaseEventRecords(ctx.db, "expense", [
      {
        purchaseId: partialPurchase!.id,
        name: "First leg",
        cost: 30_000n,
        date: orderDate,
        costType: "services",
        trade: "other",
        lineBasis: "item_line",
        lineKind: "principal",
        economicRole: "vendor",
      },
      {
        purchaseId: partialPurchase!.id,
        name: "Second leg",
        cost: 20_000n,
        date: orderDate,
        costType: "services",
        trade: "other",
        lineBasis: "item_line",
        lineKind: "principal",
        economicRole: "vendor",
      },
    ]);

    const firstCharge = await h.seedVerifiedCharge({
      amountMinor: 30_000n,
      providerId: "prov-fee-bypass-1",
    });
    await h.db.insert(financialTransactionAllocation).values({
      transactionId: firstCharge.id,
      purchaseId: partialPurchase!.id,
      amountMinor: 30_000n,
      confirmsMerchant: true,
    });

    // Positive "fee" transaction matches the exact $200 remaining balance.
    const feeTx = await h.seedVerifiedCharge({
      amountMinor: 20_000n,
      providerId: "prov-fee-bypass-2",
      kind: "fee",
    });

    const outcome = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "transaction", transactionId: feeTx.id },
      { actor: ctx.actor },
    );
    expect(outcome).toMatchObject({
      kind: "noop",
      reason: "unsupported_multi_leg_transaction_kind",
    });

    const feeAllocs = await h.db
      .select()
      .from(financialTransactionAllocation)
      .where(
        and(
          eq(financialTransactionAllocation.transactionId, feeTx.id),
          notDeleted(financialTransactionAllocation),
        ),
      );
    expect(feeAllocs).toHaveLength(0);

    const purchaseAllocs = await h.db
      .select()
      .from(financialTransactionAllocation)
      .where(
        and(
          eq(financialTransactionAllocation.purchaseId, partialPurchase!.id),
          notDeleted(financialTransactionAllocation),
        ),
      );
    expect(purchaseAllocs).toHaveLength(1);
    expect(purchaseAllocs[0]?.transactionId).toBe(firstCharge.id);
  });

  it("blocks settlement fold undo when sourceCurrency or sourceStatedTotalMinor drifts post-fold", async () => {
    const h = await setupMultiChargeHarness();
    const orderId = "SYN-UNDO-CURRENCY-DRIFT-1";

    // Seed an existing survivor Purchase with source currency metadata so the fold
    // updates this existing survivor (`createdNewSurvivor === false` and
    // `receipt.survivorBefore` populated) and both fields can drift independently
    // while satisfying `Purchase_sourceStatedTotalMinor_check`.
    const [existingSurvivor] = await createPurchaseEventRecords(
      ctx.db,
      "purchase",
      [
        {
          vendorId: h.vendor.id,
          purchaserOverrideId: h.member.id,
          orderId,
          date: orderDate,
          statedTotal: 53_500n,
          sourceCurrency: "EUR",
          sourceStatedTotalMinor: 49_000,
        },
      ],
    );
    const survivorId = existingSurvivor!.id;
    await createPurchaseEventRecords(ctx.db, "expense", [
      {
        purchaseId: survivorId,
        name: "Passenger ticket A",
        cost: 25_000n,
        date: orderDate,
        costType: "services",
        trade: "other",
        lineBasis: "item_line",
        lineKind: "principal",
        economicRole: "vendor",
      },
      {
        purchaseId: survivorId,
        name: "Passenger ticket B",
        cost: 25_000n,
        date: orderDate,
        costType: "services",
        trade: "other",
        lineBasis: "item_line",
        lineKind: "principal",
        economicRole: "vendor",
      },
      {
        purchaseId: survivorId,
        name: "Priority seat add-on",
        cost: 3_500n,
        date: orderDate,
        costType: "services",
        trade: "other",
        lineBasis: "item_line",
        lineKind: "principal",
        economicRole: "vendor",
      },
    ]);

    const tx1 = await h.seedVerifiedCharge({
      amountMinor: 25_000n,
      providerId: "prov-undo-cur-1",
    });
    const tx2 = await h.seedVerifiedCharge({
      amountMinor: 25_000n,
      providerId: "prov-undo-cur-2",
    });

    const lump1Res = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "transaction", transactionId: tx1.id },
      { actor: ctx.actor },
    );
    const lump2Res = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "transaction", transactionId: tx2.id },
      { actor: ctx.actor },
    );
    expect(lump1Res.kind).toBe("created_from_transaction");
    expect(lump2Res.kind).toBe("created_from_transaction");

    await h.seedVerifiedCharge({
      amountMinor: 3_500n,
      providerId: "prov-undo-cur-3",
    });

    const obs = await h.insertOrderObs(orderId, h.ticketCandidate(orderId));
    const folded = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: obs.id },
      { actor: ctx.actor },
    );
    expect(folded.kind).toBe("merged_duplicate");
    if (folded.kind !== "merged_duplicate" || !folded.settlementFoldId) {
      throw new Error("Expected merged_duplicate with settlementFoldId");
    }
    expect(folded.purchaseId).toBe(survivorId);
    const foldId = folded.settlementFoldId;

    const [postFoldRow] = await h.db
      .select()
      .from(purchase)
      .where(eq(purchase.id, survivorId));
    const origSourceCurrency = postFoldRow?.sourceCurrency ?? null;
    const origSourceStatedTotalMinor =
      postFoldRow?.sourceStatedTotalMinor ?? null;

    // 1. Post-fold drift in sourceCurrency MUST block undo and preserve the correction.
    await h.db
      .update(purchase)
      .set({ sourceCurrency: "CAD" })
      .where(eq(purchase.id, survivorId));
    await expect(
      undoOrderSettlementSetFold(
        ctx.db,
        { purchaseId: survivorId, foldId },
        ctx.actor,
      ),
    ).rejects.toThrow(/changed after the fold/i);
    const [afterCurrencyRefusal] = await h.db
      .select()
      .from(purchase)
      .where(eq(purchase.id, survivorId));
    expect(afterCurrencyRefusal?.sourceCurrency).toBe("CAD");

    // Restore sourceCurrency, then test independent drift in sourceStatedTotalMinor.
    await h.db
      .update(purchase)
      .set({ sourceCurrency: origSourceCurrency })
      .where(eq(purchase.id, survivorId));

    // 2. Post-fold drift in sourceStatedTotalMinor MUST block undo and preserve the correction.
    await h.db
      .update(purchase)
      .set({ sourceStatedTotalMinor: 72_500 })
      .where(eq(purchase.id, survivorId));
    await expect(
      undoOrderSettlementSetFold(
        ctx.db,
        { purchaseId: survivorId, foldId },
        ctx.actor,
      ),
    ).rejects.toThrow(/changed after the fold/i);
    const [afterTotalRefusal] = await h.db
      .select()
      .from(purchase)
      .where(eq(purchase.id, survivorId));
    expect(afterTotalRefusal?.sourceStatedTotalMinor).toBe(72_500);

    // Restore sourceStatedTotalMinor -> undo now succeeds cleanly!
    await h.db
      .update(purchase)
      .set({ sourceStatedTotalMinor: origSourceStatedTotalMinor })
      .where(eq(purchase.id, survivorId));
    const undone = await undoOrderSettlementSetFold(
      ctx.db,
      { purchaseId: survivorId, foldId },
      ctx.actor,
    );
    expect(undone.replayed).toBe(false);
    expect(undone.restoredLumpPurchaseIds).toHaveLength(2);
  });

  it("refuses bank-triggered retry of a cancelled $60 order when an unlinked 60+40 revision observation exists (zero mutations)", async () => {
    const h = await setupMultiChargeHarness();

    // Case (a): Both $60 and $40 charges posted, bank-triggered reconciliation runs on the $60 charge
    // while the $60+$40 revision observation is still unlinked -> must propagate conservation_mismatch
    // with zero mutations instead of falling through to single-leg restoration.
    const orderIdBoth = "SYN-BANK-CANCEL-RETRY-1";
    const initialObs = await h.insertOrderObs(orderIdBoth, {
      orderId: orderIdBoth,
      merchant,
      orderedAt: orderDate,
      currency: "USD",
      printedGrandTotal: 60,
      sourceEvent: "confirmation",
      lines: [{ title: "Original $60 leg", amount: 60, lineKind: "principal" }],
      payments: [],
    });
    const booked = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: initialObs.id },
      { actor: ctx.actor },
    );
    expect(booked.kind).toBe("created_from_order");
    if (booked.kind !== "created_from_order") {
      throw new Error("Expected created_from_order for cancelled $60 setup");
    }
    const cancelledPurchaseId = parseEntityId("purchase", booked.purchaseId);

    const cancelObs = await h.insertOrderObs(orderIdBoth, {
      orderId: orderIdBoth,
      merchant,
      orderedAt: orderDate,
      currency: "USD",
      printedGrandTotal: 60,
      sourceEvent: "cancelled",
      lines: [{ title: "Original $60 leg", amount: 60, lineKind: "principal" }],
      payments: [],
    });
    await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: cancelObs.id },
      { actor: ctx.actor },
    );

    const revTx60 = await h.seedVerifiedCharge({
      amountMinor: 6_000n,
      providerId: "prov-bank-retry-bad-60",
    });
    const revTx40 = await h.seedVerifiedCharge({
      amountMinor: 4_000n,
      providerId: "prov-bank-retry-bad-40",
    });

    const revisedObs = await h.insertOrderObs(orderIdBoth, {
      orderId: orderIdBoth,
      merchant,
      orderedAt: orderDate,
      currency: "USD",
      printedGrandTotal: 100,
      sourceEvent: "confirmation",
      lines: [
        { title: "Original $60 leg", amount: 60, lineKind: "principal" },
        { title: "Added $40 leg", amount: 40, lineKind: "principal" },
      ],
      payments: [
        {
          amount: 60,
          tender: "card",
          cardLastFour: "4242",
          chargedAt: `${orderDate}T12:00:00.000Z`,
          description: "Leg 1",
        },
        {
          amount: 40,
          tender: "card",
          cardLastFour: "4242",
          chargedAt: `${orderDate}T12:00:00.000Z`,
          description: "Leg 2",
        },
      ],
    });

    const bankTriggered = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "transaction", transactionId: revTx60.id },
      { actor: ctx.actor },
    );
    expect(bankTriggered).toMatchObject({
      kind: "conservation_mismatch",
      reason: "cancelled_order_reinstatement_mismatch",
      purchaseId: cancelledPurchaseId,
      observationId: revisedObs.id,
      expectedMinor: 6_000n,
      actualMinor: 10_000n,
    });

    const [purchaseAfter] = await h.db
      .select()
      .from(purchase)
      .where(eq(purchase.id, cancelledPurchaseId));
    expect(purchaseAfter?.lifecycleDisposition).toBe("cancelled");
    expect(purchaseAfter?.statedTotal).toBe(0n);

    const expensesAfter = await h.db
      .select()
      .from(expense)
      .where(
        and(eq(expense.purchaseId, cancelledPurchaseId), notDeleted(expense)),
      );
    expect(expensesAfter).toHaveLength(2);
    expect(expensesAfter.reduce((sum, row) => sum + (row.cost ?? 0n), 0n)).toBe(
      0n,
    );

    const allocsAfter = await h.db
      .select()
      .from(financialTransactionAllocation)
      .where(
        and(
          inArray(financialTransactionAllocation.transactionId, [
            revTx60.id,
            revTx40.id,
          ]),
          notDeleted(financialTransactionAllocation),
        ),
      );
    expect(allocsAfter).toHaveLength(0);

    const [revisedObsAfter] = await h.db
      .select()
      .from(sourceOrderObservation)
      .where(eq(sourceOrderObservation.id, revisedObs.id));
    expect(revisedObsAfter?.purchaseId).toBeNull();

    const allPurchases = await h.db
      .select({ id: purchase.id })
      .from(purchase)
      .where(notDeleted(purchase));
    expect(allPurchases).toHaveLength(1);

    // Case (b): Even when ONLY the $60 charge has posted (the $40 leg is still missing)
    // and the unlinked 60+40 revision observation exists on a cancelled $60 order,
    // bank-triggered reconciliation of the $60 charge MUST NOT fall through to restore
    // or allocate against the cancelled purchase.
    const orderIdSingle = "SYN-BANK-CANCEL-RETRY-2";
    const singleOrderDate = "2026-06-15";
    const initialObs2 = await h.insertOrderObs(orderIdSingle, {
      orderId: orderIdSingle,
      merchant,
      orderedAt: singleOrderDate,
      currency: "USD",
      printedGrandTotal: 60,
      sourceEvent: "confirmation",
      lines: [{ title: "Original $60 leg", amount: 60, lineKind: "principal" }],
      payments: [],
    });
    const booked2 = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: initialObs2.id },
      { actor: ctx.actor },
    );
    expect(booked2.kind).toBe("created_from_order");
    if (booked2.kind !== "created_from_order") {
      throw new Error(
        "Expected created_from_order for second cancelled $60 setup",
      );
    }
    const cancelledPurchaseId2 = parseEntityId("purchase", booked2.purchaseId);

    const cancelObs2 = await h.insertOrderObs(orderIdSingle, {
      orderId: orderIdSingle,
      merchant,
      orderedAt: singleOrderDate,
      currency: "USD",
      printedGrandTotal: 60,
      sourceEvent: "cancelled",
      lines: [{ title: "Original $60 leg", amount: 60, lineKind: "principal" }],
      payments: [],
    });
    await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: cancelObs2.id },
      { actor: ctx.actor },
    );

    const singleTx60 = await h.seedVerifiedCharge({
      amountMinor: 6_000n,
      providerId: "prov-bank-retry-single-60",
      date: "2026-06-16",
    });

    await h.insertOrderObs(orderIdSingle, {
      orderId: orderIdSingle,
      merchant,
      orderedAt: singleOrderDate,
      currency: "USD",
      printedGrandTotal: 100,
      sourceEvent: "confirmation",
      lines: [
        { title: "Original $60 leg", amount: 60, lineKind: "principal" },
        { title: "Added $40 leg", amount: 40, lineKind: "principal" },
      ],
      payments: [
        {
          amount: 60,
          tender: "card",
          cardLastFour: "4242",
          chargedAt: "2026-06-16T12:00:00.000Z",
          description: "Leg 1",
        },
        {
          amount: 40,
          tender: "card",
          cardLastFour: "4242",
          chargedAt: "2026-06-16T12:00:00.000Z",
          description: "Leg 2",
        },
      ],
    });

    const singleTriggered = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "transaction", transactionId: singleTx60.id },
      { actor: ctx.actor },
    );
    expect(singleTriggered.kind).toBe("conservation_mismatch");

    const [purchase2After] = await h.db
      .select()
      .from(purchase)
      .where(eq(purchase.id, cancelledPurchaseId2));
    expect(purchase2After?.lifecycleDisposition).toBe("cancelled");
    expect(purchase2After?.statedTotal).toBe(0n);

    const singleAllocsAfter = await h.db
      .select()
      .from(financialTransactionAllocation)
      .where(
        and(
          eq(financialTransactionAllocation.transactionId, singleTx60.id),
          notDeleted(financialTransactionAllocation),
        ),
      );
    expect(singleAllocsAfter).toHaveLength(0);

    // Case (c): Cancelled $60 purchase + $100 revision with one $60 payment fails
    // conservation before linking, and even if a conflicting $100 revision is
    // already linked, bank-triggered retry of the $60 charge refuses with
    // conservation_mismatch instead of restoring the cancelled $60 purchase.
    const orderIdConflictingSingle = "SYN-BANK-CANCEL-RETRY-3";
    // Keep the earlier cancelled order outside this charge's matching window.
    const conflictingDate = "2026-07-25";
    const conflictingChargeDate = "2026-07-26";
    const initialObs3 = await h.insertOrderObs(orderIdConflictingSingle, {
      orderId: orderIdConflictingSingle,
      merchant,
      orderedAt: conflictingDate,
      currency: "USD",
      printedGrandTotal: 60,
      sourceEvent: "confirmation",
      lines: [{ title: "Original $60 leg", amount: 60, lineKind: "principal" }],
      payments: [],
    });
    const booked3 = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: initialObs3.id },
      { actor: ctx.actor },
    );
    expect(booked3.kind).toBe("created_from_order");
    if (booked3.kind !== "created_from_order") {
      throw new Error(
        "Expected created_from_order for third cancelled $60 setup",
      );
    }
    const cancelledPurchaseId3 = parseEntityId("purchase", booked3.purchaseId);

    const cancelObs3 = await h.insertOrderObs(orderIdConflictingSingle, {
      orderId: orderIdConflictingSingle,
      merchant,
      orderedAt: conflictingDate,
      currency: "USD",
      printedGrandTotal: 60,
      sourceEvent: "cancelled",
      lines: [{ title: "Original $60 leg", amount: 60, lineKind: "principal" }],
      payments: [],
    });
    await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: cancelObs3.id },
      { actor: ctx.actor },
    );

    const conflictingTx60 = await h.seedVerifiedCharge({
      amountMinor: 6_000n,
      providerId: "prov-bank-retry-conflict-60",
      date: conflictingChargeDate,
    });

    const revisionObs3 = await h.insertOrderObs(orderIdConflictingSingle, {
      orderId: orderIdConflictingSingle,
      merchant,
      orderedAt: conflictingDate,
      currency: "USD",
      printedGrandTotal: 100,
      sourceEvent: "confirmation",
      lines: [
        { title: "Original $60 leg", amount: 60, lineKind: "principal" },
        { title: "Added $40 leg", amount: 40, lineKind: "principal" },
      ],
      payments: [
        {
          amount: 60,
          tender: "card",
          cardLastFour: "4242",
          chargedAt: `${conflictingChargeDate}T12:00:00.000Z`,
          description: "Leg 1",
        },
      ],
    });

    const revResult3 = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: revisionObs3.id },
      { actor: ctx.actor },
    );
    expect(revResult3.kind).toBe("conservation_mismatch");

    const [revObsRow3] = await h.db
      .select({ purchaseId: sourceOrderObservation.purchaseId })
      .from(sourceOrderObservation)
      .where(eq(sourceOrderObservation.id, revisionObs3.id));
    expect(revObsRow3?.purchaseId).toBeNull();

    // Even if a conflicting $100 revision observation is already linked, bank retry must still block.
    await h.db
      .update(sourceOrderObservation)
      .set({ purchaseId: cancelledPurchaseId3 })
      .where(eq(sourceOrderObservation.id, revisionObs3.id));

    const linkedBankRetry = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "transaction", transactionId: conflictingTx60.id },
      { actor: ctx.actor },
    );
    expect(linkedBankRetry.kind).toBe("conservation_mismatch");

    const [purchase3After] = await h.db
      .select()
      .from(purchase)
      .where(eq(purchase.id, cancelledPurchaseId3));
    expect(purchase3After?.lifecycleDisposition).toBe("cancelled");
    expect(purchase3After?.statedTotal).toBe(0n);

    const conflictingAllocsAfter = await h.db
      .select()
      .from(financialTransactionAllocation)
      .where(
        and(
          eq(financialTransactionAllocation.transactionId, conflictingTx60.id),
          notDeleted(financialTransactionAllocation),
        ),
      );
    expect(conflictingAllocsAfter).toHaveLength(0);

    // Case (d): A $60 revision carrying an explicit zero payment must also fail
    // conservation before linking and block bank-triggered restoration.
    await h.db
      .delete(sourceOrderObservation)
      .where(eq(sourceOrderObservation.id, revisionObs3.id));
    const zeroPayObs = await h.insertOrderObs(orderIdConflictingSingle, {
      orderId: orderIdConflictingSingle,
      merchant,
      orderedAt: conflictingDate,
      currency: "USD",
      printedGrandTotal: 60,
      sourceEvent: "confirmation",
      lines: [{ title: "Original $60 leg", amount: 60, lineKind: "principal" }],
      payments: [
        {
          amount: 0,
          tender: "card",
          cardLastFour: "4242",
          chargedAt: `${conflictingChargeDate}T12:00:00.000Z`,
          description: "Zero payment",
        },
      ],
    });
    const zeroPayResult = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: zeroPayObs.id },
      { actor: ctx.actor },
    );
    expect(zeroPayResult.kind).toBe("conservation_mismatch");
    const [zeroPayObsRow] = await h.db
      .select({ purchaseId: sourceOrderObservation.purchaseId })
      .from(sourceOrderObservation)
      .where(eq(sourceOrderObservation.id, zeroPayObs.id));
    expect(zeroPayObsRow?.purchaseId).toBeNull();
    await expect(
      reconcilePurchaseOrder(
        ctx.db,
        { kind: "transaction", transactionId: conflictingTx60.id },
        { actor: ctx.actor },
      ),
    ).resolves.toMatchObject({
      kind: "conservation_mismatch",
      observationId: zeroPayObs.id,
      expectedMinor: 6000n,
      actualMinor: 0n,
    });
    const [afterBankRetry] = await h.db
      .select({
        lifecycleDisposition: purchase.lifecycleDisposition,
        statedTotal: purchase.statedTotal,
      })
      .from(purchase)
      .where(eq(purchase.id, cancelledPurchaseId3));
    expect(afterBankRetry).toEqual({
      lifecycleDisposition: "cancelled",
      statedTotal: 0n,
    });
    expect(
      await h.db
        .select({ id: financialTransactionAllocation.id })
        .from(financialTransactionAllocation)
        .where(
          and(
            eq(
              financialTransactionAllocation.transactionId,
              conflictingTx60.id,
            ),
            notDeleted(financialTransactionAllocation),
          ),
        ),
    ).toEqual([]);
  });

  it("rolls back sibling vendor, account, and purchaser ownership changes when cancelled-order reinstatement refuses with conservation_mismatch", async () => {
    const h = await setupMultiChargeHarness();
    const orderId = "SYN-SIBLING-CANCEL-MISMATCH-1";

    const parentVendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Marketplace",
      website: "https://amazon.com",
    });
    const moreSpecificVendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Grocer",
      website: "https://wholefoodsmarket.com",
    });
    const parentAccount = await insertFieldsFixture(ctx.db, "vendorAccount", {
      vendorId: parentVendor.id,
      ledgerPartyId: h.member.id,
    });

    // Seed a cancelled $60 Purchase owned via parentAccount on parentVendor
    // (purchaserOverrideId is null so sibling convergence would rewrite vendorId,
    // clear vendorAccountId, and pin purchaserOverrideId before reinstatement validation).
    const [cancelledPurchase] = await createPurchaseEventRecords(
      ctx.db,
      "purchase",
      [
        {
          vendorId: parentVendor.id,
          vendorAccountId: parentAccount.id,
          purchaserOverrideId: null,
          orderId,
          date: orderDate,
          statedTotal: 0n,
          lifecycleDisposition: "cancelled",
        },
      ],
    );
    const cancelledPurchaseId = cancelledPurchase!.id;
    const [origExpense] = await createPurchaseEventRecords(ctx.db, "expense", [
      {
        purchaseId: cancelledPurchaseId,
        name: "Original $60 grocery bag",
        cost: 6_000n,
        date: orderDate,
        costType: "materials",
        trade: "other",
        lineBasis: "item_line",
        lineKind: "principal",
        economicRole: "vendor",
      },
    ]);
    await createPurchaseEventRecords(ctx.db, "expense", [
      {
        purchaseId: cancelledPurchaseId,
        name: "Original $60 grocery bag — cancelled",
        cost: -6_000n,
        date: orderDate,
        costType: "materials",
        trade: "other",
        lineBasis: "item_line",
        lineKind: "principal",
        economicRole: "vendor",
        offsetsExpenseId: origExpense!.id,
      },
    ]);

    const tx60 = await h.seedVerifiedCharge({
      amountMinor: 6_000n,
      providerId: "prov-sibling-cancel-60",
      merchantText: moreSpecificVendor.name,
    });
    const tx40 = await h.seedVerifiedCharge({
      amountMinor: 4_000n,
      providerId: "prov-sibling-cancel-40",
      merchantText: moreSpecificVendor.name,
    });

    const obsId = randomUUID();
    const checksum = randomUUID().replace(/-/g, "").repeat(2);
    const obsBase = {
      id: obsId,
      vendorId: moreSpecificVendor.id,
      orderKey: `order:${moreSpecificVendor.id}:${orderId}`,
      purchaseId: null,
      sourceKind: "mail_message" as const,
      sourceExternalKey: `gmail:synthetic:${obsId}`,
      sourceClaimId: null,
      ledgerPartyId: h.member.id,
      extraction: {
        status: "ready" as const,
        candidate: {
          orderId,
          merchant: moreSpecificVendor.name,
          orderedAt: orderDate,
          currency: "USD",
          printedGrandTotal: 100,
          sourceEvent: "confirmation" as const,
          lines: [
            {
              title: "Original $60 grocery bag",
              amount: 60,
              lineKind: "principal" as const,
            },
            {
              title: "Added $40 pantry box",
              amount: 40,
              lineKind: "principal" as const,
            },
          ],
          payments: [
            {
              amount: 60,
              tender: "card" as const,
              cardLastFour: "4242",
              chargedAt: `${orderDate}T12:00:00.000Z`,
              description: "Leg 1",
            },
            {
              amount: 40,
              tender: "card" as const,
              cardLastFour: "4242",
              chargedAt: `${orderDate}T12:00:00.000Z`,
              description: "Leg 2",
            },
          ],
        },
      },
    };
    await h.db.insert(sourceOrderObservation).values({
      ...obsBase,
      checksum,
      contentFingerprint: checksum,
      productBindings: [],
      factKeys: [
        `row:SourceOrderObservation:${obsId}`,
        ...orderObservationFactKeys(obsBase),
      ],
    });

    const auditCountBefore = (
      await h.db
        .select({ id: auditLog.id })
        .from(auditLog)
        .where(eq(auditLog.entityId, cancelledPurchaseId))
    ).length;

    const outcome = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: obsId },
      { actor: ctx.actor },
    );
    expect(outcome).toMatchObject({
      kind: "conservation_mismatch",
      reason: "cancelled_order_reinstatement_mismatch",
      purchaseId: cancelledPurchaseId,
      observationId: obsId,
      expectedMinor: 6_000n,
      actualMinor: 10_000n,
    });

    // Savepoint MUST have rolled back sibling vendor, account, and purchaser ownership changes.
    const [afterPurchase] = await h.db
      .select()
      .from(purchase)
      .where(eq(purchase.id, cancelledPurchaseId));
    expect(afterPurchase?.vendorId).toBe(parentVendor.id);
    expect(afterPurchase?.vendorAccountId).toBe(parentAccount.id);
    expect(afterPurchase?.purchaserOverrideId).toBeNull();
    expect(afterPurchase?.lifecycleDisposition).toBe("cancelled");
    expect(afterPurchase?.statedTotal).toBe(0n);

    const auditCountAfter = (
      await h.db
        .select({ id: auditLog.id })
        .from(auditLog)
        .where(eq(auditLog.entityId, cancelledPurchaseId))
    ).length;
    expect(auditCountAfter).toBe(auditCountBefore);

    const [obsAfter] = await h.db
      .select()
      .from(sourceOrderObservation)
      .where(eq(sourceOrderObservation.id, obsId));
    expect(obsAfter?.purchaseId).toBeNull();

    const allocsAfter = await h.db
      .select()
      .from(financialTransactionAllocation)
      .where(
        and(
          inArray(financialTransactionAllocation.transactionId, [
            tx60.id,
            tx40.id,
          ]),
          notDeleted(financialTransactionAllocation),
        ),
      );
    expect(allocsAfter).toHaveLength(0);
  });
});
