import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import type { ExtractedOrderCandidate } from "@cubby/schemas/purchase-import";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { expect, it } from "vite-plus/test";

import { seedBankTransaction } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import { createPurchaseEventRecord } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import {
  auditLog,
  financialTransactionAllocation,
  sourceOrderObservation,
} from "~/server/db/schema";

import { applyFinancialSettlementAllocation } from "./financial-settlement-allocation";
import { reconcilePurchaseOrder } from "./reconcile-purchase-order";

const ctx = withTestDb();

it.each([false, true])(
  "requires valid line proof for an already allocated shipment debit (valid: %s)",
  async (valid) => {
    const db = getDb(ctx.db);
    const date = "2026-09-01";
    const orderId = "SYN-SHIPMENT-1001";
    const merchant = "Synthetic Shipment Shop";
    const member = await insert(ctx.db, "ledgerParty", {
      name: "Synthetic shipment buyer",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const vendor = await insert(ctx.db, "vendor", { name: merchant });
    const account = await insert(ctx.db, "financialAccount", {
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
    const booked = await createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId: vendor.id,
      purchaserOverrideId: member.id,
      orderId,
      date,
      statedTotal: 6000n,
    });
    const lines = [
      { title: "First synthetic item", amount: 40, lineKind: "principal" },
      { title: "Second synthetic item", amount: 20, lineKind: "principal" },
    ] as const;
    const lineIds: string[] = [];
    for (const line of lines) {
      const saved = await createPurchaseEventRecord(ctx.db, "expense", {
        purchaseId: booked.id,
        name: line.title,
        cost: BigInt(line.amount * 100),
        date,
        costType: "materials",
        trade: "other",
        lineBasis: "item_line",
        lineKind: line.lineKind,
        economicRole: "vendor",
      });
      lineIds.push(saved.id);
    }
    const confirmation: ExtractedOrderCandidate = {
      orderId,
      orderedAt: date,
      merchant,
      currency: "USD",
      printedGrandTotal: 60,
      lines: [...lines],
      payments: [],
    };
    const save = async (candidate: ExtractedOrderCandidate, suffix: string) => {
      const [row] = await db
        .insert(sourceOrderObservation)
        .values({
          orderKey: orderId,
          purchaseId: booked.id,
          vendorId: vendor.id,
          ledgerPartyId: member.id,
          sourceKind: "vendor_export",
          sourceExternalKey: `synthetic:${suffix}`,
          checksum: suffix.repeat(64),
          contentFingerprint: suffix.repeat(64),
          productBindings: [],
          extraction: { status: "ready", candidate },
          factKeys: [`order:vendor:${vendor.id}:${orderId}`],
        })
        .returning();
      return row!;
    };
    await save(confirmation, "a");
    const original = await seedBankTransaction(ctx.db, {
      accountId: account.id,
      amount: 2000n,
      kind: "purchase",
      status: "posted",
      transactionDate: date,
      postedDate: date,
      merchant,
    });
    await applyFinancialSettlementAllocation(
      ctx.db,
      {
        transactionId: parseShortcodeFor(
          "financialTransaction",
          original.shortcode,
        ),
        priorAllocations: [],
        allocations: [
          { purchaseId: booked.shortcode, amount: 20, confirmsMerchant: false },
        ],
      },
      ctx.actor,
    );
    const [allocation] = await db
      .select()
      .from(financialTransactionAllocation)
      .where(eq(financialTransactionAllocation.transactionId, original.id));
    await db.insert(auditLog).values({
      entityKind: "purchase",
      entityId: booked.id,
      action: "update",
      userId: ctx.actor.userId,
      changes: {
        allocationAdded: {
          from: null,
          to: {
            allocationId: allocation!.id,
            tracking: "SYNTHETIC-OTHER-PARCEL",
            ...(valid ? { lineIds: [lineIds[0]!] } : {}),
          },
        },
      },
    });
    const trackingNumber = "SYNTHETIC-NEXT-PARCEL";
    const invoice = await save(
      {
        ...confirmation,
        sourceEvent: "shipped",
        printedGrandTotal: 20,
        lines: [lines[1]],
        payments: [
          {
            amount: 20,
            tender: "card",
            chargedAt: `${date}T12:00:00Z`,
            cardLastFour: "1234",
          },
        ],
        shipments: [
          {
            trackingNumber,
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
                trackingNumber,
                rawStatus: "Shipped",
                location: null,
              },
            ],
          },
        ],
      },
      "b",
    );
    await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: invoice.id },
      { actor: ctx.actor },
    );
    const next = await seedBankTransaction(ctx.db, {
      accountId: account.id,
      amount: 2000n,
      kind: "purchase",
      status: "posted",
      transactionDate: date,
      postedDate: date,
      merchant,
      rawDescription: `${merchant} ORDER #${orderId}`,
    });

    expect(
      await reconcilePurchaseOrder(
        ctx.db,
        {
          kind: "transaction",
          transactionId: next.id,
        },
        { actor: ctx.actor },
      ),
    ).toMatchObject({ kind: valid ? "allocated_existing" : "noop" });
    expect(
      await db
        .select()
        .from(financialTransactionAllocation)
        .where(eq(financialTransactionAllocation.transactionId, next.id)),
    ).toHaveLength(valid ? 1 : 0);
  },
);
