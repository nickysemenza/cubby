import { createHash } from "node:crypto";

import { parseShortcodeFor, type PurchaseId } from "@cubby/schemas/identifiers";
import type { ExtractedOrderCandidate } from "@cubby/schemas/purchase-import";
import { moneyToMinor } from "@cubby/shared";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import {
  financialTransaction,
  sourceOrderObservation,
} from "~/server/db/schema";
import {
  seedBankTransaction,
  updateSeedBankTransaction,
} from "~/server/domains/financial-transaction/repo/bank.fixtures";
import { createPurchaseEventRecord } from "~/server/domains/financial-transaction/repo/purchase-event-mutations";
import { readPurchaseById } from "~/server/domains/purchase/repo/purchase";

import { applyFinancialSettlementAllocation } from "./financial-settlement-allocation";
import { reconcilePurchaseOrder } from "./reconcile-purchase-order";

describe("shipment settlement", () => {
  const ctx = withTestDb();
  const date = "2026-09-01";
  const orderId = "SYNTHETIC-61001";
  const merchant = "Synthetic shipment shop";
  const first: ExtractedOrderCandidate["lines"] = [
    { title: "First item", amount: 38, lineKind: "principal" },
    { title: "Tax", amount: 3, lineKind: "tax" },
    { title: "Shipping", amount: 2, lineKind: "shipping" },
    { title: "Discount", amount: -3, lineKind: "discount" },
  ];
  const second: ExtractedOrderCandidate["lines"] = [
    { title: "Second item", amount: 20, lineKind: "principal" },
  ];

  async function fixture() {
    const member = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic shipment member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const vendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: merchant,
    });
    const account = await insertFieldsFixture(ctx.db, "financialAccount", {
      name: "Synthetic shipment card",
      identity: { kind: "credit_card", network: "visa" },
      ledgerPartyId: member.id,
      cardNumbers: [
        {
          last4: "1234",
          kind: "primary",
          note: null,
          validFrom: null,
          validTo: null,
        },
      ],
    });
    const candidate: ExtractedOrderCandidate = {
      orderId,
      orderedAt: date,
      merchant,
      currency: "USD",
      printedGrandTotal: 60,
      lines: [...first, ...second],
      payments: [],
    };
    const save = async (
      purchaseId: PurchaseId | null,
      source: ExtractedOrderCandidate,
      key: string,
      held = false,
    ) => {
      const fingerprint = createHash("sha256").update(key).digest("hex");
      const [observation] = await getDb(ctx.db)
        .insert(sourceOrderObservation)
        .values({
          orderKey: orderId,
          purchaseId,
          vendorId: vendor.id,
          ledgerPartyId: member.id,
          sourceKind: "vendor_export",
          sourceExternalKey: key,
          checksum: fingerprint,
          contentFingerprint: fingerprint,
          factKeys: [`order:vendor:${vendor.id}:${orderId}`],
          productBindings: [],
          extraction: {
            status: "ready",
            candidate: source,
            ...(held && { browserReviewHold: { detail: "Synthetic review" } }),
          },
        })
        .returning();
      return observation!;
    };
    const book = async () => {
      const purchase = await createPurchaseEventRecord(ctx.db, "purchase", {
        vendorId: vendor.id,
        purchaserOverrideId: member.id,
        orderId,
        date,
        statedTotal: 6000n,
      });
      for (const line of candidate.lines)
        await createPurchaseEventRecord(ctx.db, "expense", {
          purchaseId: purchase.id,
          name: line.title,
          cost: moneyToMinor(line.amount!),
          date,
          costType: "materials",
          trade: "other",
          lineBasis: "item_line",
          lineKind: line.lineKind,
          economicRole: "vendor",
        });
      await save(purchase.id, candidate, "confirmation");
      return purchase;
    };
    const invoice = async (
      lines: ExtractedOrderCandidate["lines"],
      amount: number,
      tracking: string,
      held = false,
    ) =>
      save(
        null,
        {
          ...candidate,
          sourceEvent: "shipped",
          lines,
          printedGrandTotal: amount,
          payments: [
            {
              amount,
              tender: "card",
              chargedAt: `${date}T12:00:00Z`,
              cardLastFour: "1234",
            },
          ],
          shipments: [
            {
              trackingNumber: tracking,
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
                  time: { kind: "date", value: date },
                  sourceEventKey: null,
                  carrierId: null,
                  carrierName: null,
                  trackingNumber: tracking,
                  rawStatus: "Shipped",
                  location: null,
                },
              ],
            },
          ],
        },
        tracking,
        held,
      );
    const statement = (
      amount: number,
      status: "posted" | "pending" = "posted",
    ) =>
      seedBankTransaction(ctx.db, {
        accountId: account.id,
        amount: moneyToMinor(amount),
        kind: "purchase",
        status,
        transactionDate: date,
        postedDate: status === "posted" ? date : null,
        merchant,
        rawDescription: `${merchant} ORDER #${orderId}`,
      });
    const reconcile = (id: string) =>
      reconcilePurchaseOrder(
        ctx.db,
        { kind: "transaction", transactionId: id },
        { actor: ctx.actor },
      );
    const intake = (id: string) =>
      reconcilePurchaseOrder(
        ctx.db,
        { kind: "order", observationId: id },
        { actor: ctx.actor },
      );
    return { book, invoice, statement, reconcile, intake };
  }

  it("projects, allocates each posted leg once, and recomputes after undo", async () => {
    const { book, invoice, statement, reconcile, intake } = await fixture();
    const purchase = await book();
    const read = () => readPurchaseById(ctx.db, purchase.id);
    expect((await read()).financialReconciliation).toMatchObject({
      status: "pending",
      expectedRemainder: 60,
      postedTotal: 0,
      projectedTotal: 0,
    });
    expect(
      await getDb(ctx.db).select().from(financialTransaction),
    ).toHaveLength(0);
    const posting = await statement(40, "pending");
    expect((await reconcile(posting.id)).kind).toBe("noop");
    await intake((await invoice(first, 40, "SYNTHETIC-TRACK-1")).id);
    expect((await read()).financialReconciliation).toMatchObject({
      status: "pending",
      expectedRemainder: 60,
      postedTotal: 0,
    });
    await updateSeedBankTransaction(ctx.db, posting.id, {
      status: "posted",
      postedDate: date,
    });
    expect((await reconcile(posting.id)).kind).toBe("allocated_existing");
    expect((await reconcile(posting.id)).kind).toBe("noop");
    expect((await read()).financialReconciliation).toMatchObject({
      status: "partly_settled",
      expectedRemainder: 20,
      postedTotal: 40,
      projectedTotal: 40,
    });
    const last = await statement(20);
    expect((await reconcile(last.id)).kind).toBe("noop");
    expect(
      (await intake((await invoice(second, 20, "SYNTHETIC-TRACK-2")).id)).kind,
    ).toBe("allocated_existing");
    expect((await read()).financialReconciliation).toMatchObject({
      status: "match",
      expectedRemainder: 0,
      postedTotal: 60,
    });
    expect((await read()).expenseTotal).toBe(60);

    const undo = {
      transactionId: parseShortcodeFor("financialTransaction", last.shortcode),
      priorAllocations: [
        { purchaseId: purchase.shortcode, amount: 20, confirmsMerchant: false },
      ],
      allocations: [],
    };
    expect(
      await applyFinancialSettlementAllocation(ctx.db, undo, ctx.actor),
    ).toMatchObject({ allocations: [] });
    expect((await reconcile(last.id)).kind).toBe("noop");
    await expect(
      applyFinancialSettlementAllocation(ctx.db, undo, ctx.actor),
    ).rejects.toThrow(/allocations changed/u);
    expect((await read()).financialReconciliation).toMatchObject({
      status: "partly_settled",
      expectedRemainder: 20,
      postedTotal: 40,
    });
  });

  it("defers bank-first and preserves a held clip when a second source arrives", async () => {
    const { book, invoice, statement, reconcile, intake } = await fixture();
    const posting = await statement(40);
    expect((await reconcile(posting.id)).kind).toBe("noop");
    const purchase = await book();
    const held = await invoice(first, 40, "SYNTHETIC-HELD", true);
    expect(await intake(held.id)).toMatchObject({
      kind: "noop",
      reason: "browser_review_hold",
    });
    await intake((await invoice(first, 40, "SYNTHETIC-TRACK-1")).id);
    expect((await reconcile(posting.id)).kind).toBe("noop");
    expect(
      (await readPurchaseById(ctx.db, purchase.id)).financialReconciliation,
    ).toMatchObject({
      status: "pending",
      expectedRemainder: 60,
      postedTotal: 0,
    });
  });

  it("leaves a posting unallocated when independent shipments both fit", async () => {
    const { book, invoice, statement, reconcile, intake } = await fixture();
    const purchase = await book();
    await intake((await invoice(first, 40, "SYNTHETIC-TRACK-A")).id);
    await intake((await invoice(first, 40, "SYNTHETIC-TRACK-B")).id);
    const posting = await statement(40);
    expect(await reconcile(posting.id)).toMatchObject({
      kind: "ambiguous",
      candidatePurchaseIds: [purchase.id],
    });
    expect(
      (await readPurchaseById(ctx.db, purchase.id)).financialReconciliation,
    ).toMatchObject({
      status: "pending",
      expectedRemainder: 60,
      postedTotal: 0,
    });
  });
});
