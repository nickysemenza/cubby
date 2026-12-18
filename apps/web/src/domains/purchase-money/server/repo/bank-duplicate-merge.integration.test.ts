import { randomUUID } from "node:crypto";

import type { ExtractedOrderCandidate } from "@cubby/schemas/purchase-import";
import { inArray } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { loadExpenseProvenance } from "~/domains/expense/server/repo/provenance";
import { expenseAttributionSummary } from "~/domains/expense/server/repo/report-summary";
import { seedBankTransaction } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import { createPurchaseEventRecords } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { startImportRunFixture } from "~/domains/purchase-import/server/service/import-run.fixtures";
import { orderObservationFactKeys } from "~/domains/purchase-money/server/policy/payment-keys";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import {
  auditLog,
  entityIdentity,
  expense,
  expenseAttribution,
  financialTransaction,
  financialTransactionAllocation,
  importSourceClaim,
  importSourceOrder,
  purchase,
  sourceOrderObservation,
} from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import { findUnsettledOrdersWithBankDuplicates } from "~/server/generic/problems/repo/detectors-integrity";

import { reconcilePurchaseOrder } from "./reconcile-purchase-order";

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

    // Before the final receipt reconciles: detector flags the pair, and attribution report explains the missing funder.
    const beforeProblems = await findUnsettledOrdersWithBankDuplicates(ctx.db);
    expect(beforeProblems).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          orderPurchaseId: orderPurchase.shortcode,
          bankPurchaseId: bankLumpPurchase.shortcode,
          orderTotalMinor: 2150,
          bankTotalMinor: 2240,
        }),
      ]),
    );
    const beforeReport = await expenseAttributionSummary(
      ctx.db,
      beansLine.shortcode,
    );
    expect(beforeReport.figure).toBe("Funder missing");

    const finalObsId = randomUUID();
    const finalObs = {
      id: finalObsId,
      vendorId: vendor.id,
      orderKey: orderNumber,
      sourceKind: "mail_message",
      sourceExternalKey: "gmail:synthetic:final-receipt-msg",
      sourceClaimId: null,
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
  });
});
