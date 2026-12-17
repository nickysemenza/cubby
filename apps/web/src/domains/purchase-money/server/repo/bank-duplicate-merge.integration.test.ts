import { randomUUID } from "node:crypto";

import type { ExtractedOrderCandidate } from "@cubby/schemas/purchase-import";
import { inArray } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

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
  financialTransaction,
  financialTransactionAllocation,
  importSourceClaim,
  importSourceOrder,
  purchase,
  sourceOrderObservation,
} from "~/server/db/schema";
import { AppError } from "~/server/errors/app-error";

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
      const outcome = await f.reconcile().catch((error: unknown) => {
        if (
          !(error instanceof AppError) ||
          error.reason !== "CONSTRAINT_VIOLATION"
        )
          throw error;
        return { kind: "conflict", reason: error.message };
      });
      expect.soft(outcome).toMatchObject({
        kind: "conflict",
        reason: expect.stringMatching(message),
      });
      expect(await f.readGraph()).toEqual(before);
    },
  );
});
