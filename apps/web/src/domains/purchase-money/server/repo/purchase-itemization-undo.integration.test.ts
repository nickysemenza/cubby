import { randomUUID } from "node:crypto";

import { moneyToMinor } from "@cubby/schemas/values/money";
import { and, eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { retainedMailFixture } from "~/domains/purchase-import/server/operations/order-import.fixtures";
import { orderObservationFactKeys } from "~/domains/purchase-money/server/policy/payment-keys";
import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import {
  email,
  orderMailEvent,
  purchase,
  sourceOrderObservation,
} from "~/server/db/schema";

import {
  loadItemizationGraph,
  recordItemization,
  undoPurchaseItemization,
} from "./purchase-itemization";

describe("undoPurchaseItemization createdPurchase mail handoff", () => {
  const ctx = withTestDb();

  it("does not offer a soon-to-be-deleted created Purchase on the undone mail", async () => {
    const db = getDb(ctx.db);
    const orderDate = "2026-08-05";
    const member = await insert(ctx.db, "ledgerParty", {
      name: "Synthetic Undo Member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const vendor = await insert(ctx.db, "vendor", {
      name: "Synthetic Undo Merchant",
    });
    const checksum = "f".repeat(64);
    const retained = await retainedMailFixture(ctx.db, {
      ledgerPartyId: member.id,
      vendorId: vendor.id,
      messageId: "msg-undo-created-1",
      checksum,
      sender: "orders@synthetic-undo.test",
      subject: "Your Synthetic Order SYN-UNDO-9",
      receivedAt: new Date(`${orderDate}T12:00:00.000Z`),
      orderKeys: ["SYN-UNDO-9"],
      content: { snippet: null, bodyText: "Order SYN-UNDO-9", bodyHtml: null },
    });
    await db
      .update(email)
      .set({ classification: "related", status: "unsettled" })
      .where(eq(email.id, retained.emailId));

    const created = await insert(ctx.db, "purchase", {
      vendorId: vendor.id,
      purchaserOverrideId: member.id,
      orderId: "SYN-UNDO-9",
      date: orderDate,
      statedTotal: moneyToMinor(25),
    });

    const obsId = randomUUID();
    const obsInput = {
      id: obsId,
      vendorId: vendor.id,
      orderKey: "SYN-UNDO-9",
      sourceKind: "mail_message" as const,
      sourceExternalKey: "mail:undo-created-1",
      sourceClaimId: null,
      ledgerPartyId: member.id,
      emailId: retained.emailId,
      purchaseId: created.id,
      checksum,
      contentFingerprint: "1".repeat(64),
      extraction: {
        status: "ready" as const,
        candidate: {
          orderId: "SYN-UNDO-9",
          merchant: "Synthetic Undo Merchant",
          orderedAt: orderDate,
          currency: "USD",
          printedGrandTotal: 25,
          sourceEvent: "confirmation" as const,
          lines: [
            {
              title: "Synthetic Gadget",
              amount: 25,
              lineKind: "principal" as const,
            },
          ],
          payments: [],
        },
      },
      productBindings: [],
    };
    await db.insert(sourceOrderObservation).values({
      ...obsInput,
      factKeys: [
        `row:SourceOrderObservation:${obsId}`,
        ...orderObservationFactKeys(obsInput),
      ],
    });

    const createdLine = await insert(ctx.db, "expense", {
      purchaseId: created.id,
      name: "Synthetic Gadget",
      cost: moneyToMinor(25),
      costType: "materials",
      date: orderDate,
      economicRole: "vendor",
      future: false,
      lineBasis: "item_line",
      lineKind: "principal",
    });

    const after = await loadItemizationGraph(ctx.db, created.id, [
      `email:${retained.emailId}`,
    ]);
    const before = {
      ...after,
      expenses: [],
      attributions: [],
      observations: [],
    };

    const receipt = await recordItemization(ctx.db, ctx.actor, {
      purchaseId: created.id,
      createdPurchase: true,
      runId: null,
      requestKey: "synthetic-undo-created",
      requestDigest: "2".repeat(64),
      pageRef: null,
      commandId: null,
      mail: {
        emailId: retained.emailId,
        checksum,
        status: "unsettled",
        imported: true,
      },
      claimModel: null,
      readerModel: null,
      readingDigest: "3".repeat(64),
      includedDiscount: null,
      generation: "gen-1",
      observationId: obsId,
      effectiveVendorId: vendor.id,
      createdExpenseIds: [createdLine.id],
      closedReviews: [],
      joined: null,
      heldCopies: [],
      orderSubjects: [`email:${retained.emailId}`],
      before,
      after,
    });
    expect(receipt).not.toBeNull();

    await undoPurchaseItemization(ctx.db, ctx.actor, {
      purchaseId: created.id,
      receiptRef: receipt!.receiptRef,
    });

    const [deletedPurchase] = await db
      .select({ deletedAt: purchase.deletedAt })
      .from(purchase)
      .where(eq(purchase.id, created.id));
    expect(deletedPurchase?.deletedAt).toBeInstanceOf(Date);

    const offeredEvents = await db
      .select({ payload: orderMailEvent.payload })
      .from(orderMailEvent)
      .where(
        and(
          eq(orderMailEvent.orderMailId, retained.id),
          eq(orderMailEvent.sourceKey, "offered-purchases"),
        ),
      );
    expect(offeredEvents).toHaveLength(0);
  });
});
