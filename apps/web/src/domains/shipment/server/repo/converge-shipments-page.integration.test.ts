import type { ShipmentId, ShortcodeFor } from "@cubby/schemas/identifiers";
import { and, eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import { publishEmailLinkDecision } from "~/domains/email/server/repo/email-link-write";
import { createPurchaseEventRecord } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import {
  memberImportWorld,
  retainedMailFixture,
} from "~/domains/purchase-import/server/operations/order-import.fixtures";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import * as moneyLock from "~/server/db/money-lock";
import { entityIdentity } from "~/server/db/retained-tables";
import {
  email,
  orderMailEvent,
  purchase,
  shipment,
  shipmentObservation,
} from "~/server/db/schema";

import { convergeShipmentsPage, recordShipmentEvidence } from "./evidence";

describe("convergeShipmentsPage keyset pagination and equivalence", () => {
  const ctx = withTestDb();

  it("returns null immediately on an empty table or when all Shipments are deleted", async ({
    onTestFinished,
  }) => {
    const lockSpy = vi.spyOn(moneyLock, "withMoneyLock");
    onTestFinished(() => lockSpy.mockRestore());

    expect(await convergeShipmentsPage(ctx.db, null)).toBeNull();

    const deletedAt = new Date("2026-07-01T00:00:00Z");
    const deleted = await insertFieldsFixture(ctx.db, "shipment", {
      name: "Synthetic deleted",
    });
    await getDb(ctx.db)
      .update(shipment)
      .set({ deletedAt })
      .where(eq(shipment.id, deleted.id));
    expect(deleted.id).toBeTruthy();
    expect(await convergeShipmentsPage(ctx.db, null)).toBeNull();
    expect(lockSpy).not.toHaveBeenCalled();
  });

  it("advances past a full page of ineligible Shipments without skipping or repeating later eligible rows", async ({
    onTestFinished,
  }) => {
    const q = getDb(ctx.db);
    const { party, vendor: seller } = await memberImportWorld(
      ctx.db,
      ctx.actor,
    );

    // Seed 54 live Shipments + 5 deleted Shipments, then sort the live UUIDs
    // ascending so the first 50 (all of page 1) are guaranteed ineligible
    // (mix of reviewed unlinked + linked to fillerOrder with no pending mail),
    // and two rows on page 2 are eligible (one unlinked matching `lateOrder`
    // and one linked to `deliveredOrder` with a pending `delivered` Email).
    const fillerOrder = await createPurchaseEventRecord(
      ctx.db,
      "purchase",
      { vendorId: seller.id, orderId: "SYN-FILLER-0", date: "2026-07-01" },
      ctx.actor,
    );
    const lateOrder = await createPurchaseEventRecord(
      ctx.db,
      "purchase",
      { vendorId: seller.id, orderId: "SYN-PAGE2-LINK", date: "2026-07-02" },
      ctx.actor,
    );
    const deliveredOrder = await createPurchaseEventRecord(
      ctx.db,
      "purchase",
      { vendorId: seller.id, orderId: "SYN-PAGE2-DELIV", date: "2026-07-03" },
      ctx.actor,
    );

    const poolRows: Array<{
      id: ShipmentId;
      shortcode: ShortcodeFor<"shipment">;
    }> = [];
    for (let i = 0; i < 53; i++) {
      const row = await insertFieldsFixture(ctx.db, "shipment", {
        name: `Synthetic pool ${i + 1}`,
        purpose: "incoming",
      });
      poolRows.push({ id: row.id, shortcode: row.shortcode });
    }
    const deletedAt = new Date("2026-07-01T00:00:00Z");
    for (let i = 0; i < 5; i++) {
      const delRow = await insertFieldsFixture(ctx.db, "shipment", {
        name: `Synthetic deleted ${i + 1}`,
      });
      await q
        .update(shipment)
        .set({ deletedAt })
        .where(eq(shipment.id, delRow.id));
    }

    poolRows.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const page1Rows = poolRows.slice(0, 50);
    const page2Rows = poolRows.slice(50);
    for (const [idx, row] of page1Rows.entries()) {
      await q
        .update(shipment)
        .set(
          idx % 2 === 0
            ? { purchaseAssociationReviewed: true }
            : { purchaseId: fillerOrder.id },
        )
        .where(eq(shipment.id, row.id));
    }
    // Mark page2Rows[0] ineligible too; make page2Rows[1] unlinkedLate and
    // page2Rows[2] the open linked Shipment for deliveredOrder.
    await q
      .update(shipment)
      .set({ purchaseAssociationReviewed: true })
      .where(eq(shipment.id, page2Rows[0]!.id));

    const unlinkedLate = page2Rows[1]!;
    await q
      .update(shipment)
      .set({ orderId: "SYN-PAGE2-LINK" })
      .where(eq(shipment.id, unlinkedLate.id));

    const delivTarget = page2Rows[2]!;
    await q
      .update(shipment)
      .set({ purchaseId: deliveredOrder.id })
      .where(eq(shipment.id, delivTarget.id));
    await recordShipmentEvidence(
      ctx.db,
      {
        source: {
          kind: "tracking_page",
          url: "https://carrier.example/track/PAGE2-DELIV-2",
          externalKey: "page2-deliv-2",
          capturedAt: "2026-07-03T12:00:00Z",
          content: "Tracking PAGE2-DELIV-2 in transit",
        },
        purchaseId: deliveredOrder.shortcode,
        shipments: [
          {
            shipmentId: delivTarget.shortcode,
            sourceShipmentKey: "PAGE2-DELIV-2",
            distinctPackageEvidence: null,
            carrierId: null,
            carrierName: "Synthetic Parcel Carrier",
            trackingNumber: "PAGE2-DELIV-2",
            extraTrackingNumbers: [],
            purpose: "incoming",
            observations: [
              {
                sourceEventKey: "page2-deliv-2:transit",
                kind: "in_transit",
                time: { kind: "date", value: "2026-07-03" },
                timeBasis: "stated_event",
                rawStatus: "In transit",
                location: null,
                carrierId: null,
                carrierName: "Synthetic Parcel Carrier",
                trackingNumber: "PAGE2-DELIV-2",
              },
            ],
          },
        ],
      },
      ctx.actor,
    );

    const deliveredMail = await retainedMailFixture(ctx.db, {
      ledgerPartyId: party.id,
      vendorId: seller.id,
      messageId: "msg-page2-delivered",
      checksum: "6".repeat(64),
      subject: "Delivered order SYN-PAGE2-DELIV",
      bodyText: "Order SYN-PAGE2-DELIV has been delivered.",
      receivedAt: new Date("2026-07-04T12:00:00Z"),
    });
    const [event] = await q
      .insert(orderMailEvent)
      .values({
        orderMailId: deliveredMail.id,
        event: "delivered",
        orderId: "SYN-PAGE2-DELIV",
        sourceKey: "syn-page2-deliv:delivered",
      })
      .returning();
    await publishEmailLinkDecision(ctx.db, {
      emailId: deliveredMail.emailId,
      eventId: event!.id,
      purchaseId: deliveredOrder.id,
      decision: "linked",
      evidenceChecksum: deliveredMail.rawChecksum,
      proposedBy: "agent",
      decidedByUserId: ctx.actor.userId,
    });

    const lockSpy = vi.spyOn(moneyLock, "withMoneyLock");
    onTestFinished(() => lockSpy.mockRestore());

    // Page 1 contains ONLY the 50 ineligible Shipments, yet must return a
    // non-null cursor at page1Rows[49].id and take zero locks!
    const cursor1 = await convergeShipmentsPage(ctx.db, null);
    expect(cursor1).toBe(page1Rows[49]!.id);
    expect(lockSpy).not.toHaveBeenCalled();

    // Walk remaining pages until end-of-list, verifying strict keyset progression.
    let cursor: ShipmentId | null = cursor1;
    const cursors: ShipmentId[] = cursor1 ? [cursor1] : [];
    let pages = 1;
    while (cursor !== null) {
      const next = await convergeShipmentsPage(ctx.db, cursor);
      if (next !== null) cursors.push(next);
      cursor = next;
      pages += 1;
      expect(pages).toBeLessThanOrEqual(4);
    }
    expect(pages).toBe(2);
    expect(
      cursors.every((id, index) => index === 0 || id > cursors[index - 1]!),
    ).toBe(true);

    // Both late eligible Shipments converged!
    const [linkedAfter] = await q
      .select({ purchaseId: shipment.purchaseId })
      .from(shipment)
      .where(eq(shipment.id, unlinkedLate.id));
    expect(linkedAfter?.purchaseId).toBe(lateOrder.id);

    const [deliveredEmailRow] = await q
      .select({ shortcode: email.shortcode })
      .from(email)
      .where(eq(email.id, deliveredMail.emailId));
    const delivObs = await q
      .select({ id: shipmentObservation.id })
      .from(shipmentObservation)
      .where(
        and(
          eq(shipmentObservation.shipmentId, delivTarget.id),
          eq(
            shipmentObservation.sourceEventKey,
            `${deliveredEmailRow!.shortcode}:delivered`,
          ),
        ),
      );
    expect(delivObs).toHaveLength(1);
  });

  it("terminates on an exact 50-row boundary without a trailing empty page", async () => {
    for (let i = 0; i < 50; i++) {
      await insertFieldsFixture(ctx.db, "shipment", {
        name: `Synthetic exact-50 ${i + 1}`,
        purchaseAssociationReviewed: true,
      });
    }
    expect(await convergeShipmentsPage(ctx.db, null)).toBeNull();
  });

  it("converges pending delivered order mail whose link decision targeted an absorbed merged Purchase", async () => {
    const q = getDb(ctx.db);
    const { party, vendor: seller } = await memberImportWorld(
      ctx.db,
      ctx.actor,
    );
    const absorbedOrder = await createPurchaseEventRecord(
      ctx.db,
      "purchase",
      { vendorId: seller.id, orderId: "SYN-MERGED-OLD", date: "2026-07-05" },
      ctx.actor,
    );
    const survivorOrder = await createPurchaseEventRecord(
      ctx.db,
      "purchase",
      { vendorId: seller.id, orderId: "SYN-MERGED-DELIV", date: "2026-07-05" },
      ctx.actor,
    );

    // Create the open Shipment BEFORE merging and linking so recordShipmentEvidence
    // does not converge it before convergeShipmentsPage runs.
    const created = await recordShipmentEvidence(
      ctx.db,
      {
        source: {
          kind: "tracking_page",
          url: "https://carrier.example/track/MERGED-BOX-1",
          externalKey: "merged-box-1",
          capturedAt: "2026-07-06T12:00:00Z",
          content: "Tracking MERGED-BOX-1 in transit",
        },
        purchaseId: survivorOrder.shortcode,
        shipments: [
          {
            shipmentId: null,
            sourceShipmentKey: "MERGED-BOX-1",
            distinctPackageEvidence: null,
            carrierId: null,
            carrierName: "Synthetic Parcel Carrier",
            trackingNumber: "MERGED-BOX-1",
            extraTrackingNumbers: [],
            purpose: "incoming",
            observations: [
              {
                sourceEventKey: "merged-box-1:transit",
                kind: "in_transit",
                time: { kind: "date", value: "2026-07-06" },
                timeBasis: "stated_event",
                rawStatus: "In transit",
                location: null,
                carrierId: null,
                carrierName: "Synthetic Parcel Carrier",
                trackingNumber: "MERGED-BOX-1",
              },
            ],
          },
        ],
      },
      ctx.actor,
    );
    const [ship] = await q
      .select({ id: shipment.id })
      .from(shipment)
      .where(eq(shipment.shortcode, created.shipmentIds[0]!));

    const deliveredMail = await retainedMailFixture(ctx.db, {
      ledgerPartyId: party.id,
      vendorId: seller.id,
      messageId: "msg-merged-delivered",
      checksum: "7".repeat(64),
      subject: "Delivered order SYN-MERGED-DELIV",
      bodyText: "Your package for order SYN-MERGED-DELIV was delivered.",
      receivedAt: new Date("2026-07-07T12:00:00Z"),
    });
    const [event] = await q
      .insert(orderMailEvent)
      .values({
        orderMailId: deliveredMail.id,
        event: "delivered",
        orderId: "SYN-MERGED-DELIV",
        sourceKey: "syn-merged-deliv:delivered",
      })
      .returning();
    await publishEmailLinkDecision(ctx.db, {
      emailId: deliveredMail.emailId,
      eventId: event!.id,
      purchaseId: absorbedOrder.id,
      decision: "linked",
      evidenceChecksum: deliveredMail.rawChecksum,
      proposedBy: "agent",
      decidedByUserId: ctx.actor.userId,
    });

    // Merge absorbedOrder into survivorOrder after the link decision was written.
    const mergedAt = new Date("2026-07-06T00:00:00Z");
    await q
      .update(purchase)
      .set({ deletedAt: mergedAt })
      .where(eq(purchase.id, absorbedOrder.id));
    await q
      .update(entityIdentity)
      .set({ mergedIntoId: survivorOrder.id, deletedAt: mergedAt })
      .where(eq(entityIdentity.id, absorbedOrder.id));

    expect(await convergeShipmentsPage(ctx.db, null)).toBeNull();

    const [mergedEmailRow] = await q
      .select({ shortcode: email.shortcode })
      .from(email)
      .where(eq(email.id, deliveredMail.emailId));
    const obs = await q
      .select({ id: shipmentObservation.id })
      .from(shipmentObservation)
      .where(
        and(
          eq(shipmentObservation.shipmentId, ship!.id),
          eq(
            shipmentObservation.sourceEventKey,
            `${mergedEmailRow!.shortcode}:delivered`,
          ),
        ),
      );
    expect(obs).toHaveLength(1);
  });

  it("links an unlinked Shipment and converges its Purchase's pending delivered mail in the same page", async () => {
    const q = getDb(ctx.db);
    const { party, vendor: seller } = await memberImportWorld(
      ctx.db,
      ctx.actor,
    );
    const order = await createPurchaseEventRecord(
      ctx.db,
      "purchase",
      { vendorId: seller.id, orderId: "SYN-TWO-PHASE", date: "2026-07-10" },
      ctx.actor,
    );
    const created = await recordShipmentEvidence(
      ctx.db,
      {
        source: {
          kind: "tracking_page",
          url: "https://carrier.example/track/TWO-PHASE-1",
          externalKey: "two-phase-1",
          capturedAt: "2026-07-10T12:00:00Z",
          content: "Tracking TWO-PHASE-1 in transit",
        },
        purchaseId: null,
        shipments: [
          {
            shipmentId: null,
            sourceShipmentKey: "TWO-PHASE-1",
            distinctPackageEvidence: null,
            carrierId: null,
            carrierName: "Synthetic Parcel Carrier",
            trackingNumber: "TWO-PHASE-1",
            extraTrackingNumbers: [],
            purpose: "incoming",
            observations: [
              {
                sourceEventKey: "two-phase-1:transit",
                kind: "in_transit",
                time: { kind: "date", value: "2026-07-10" },
                timeBasis: "stated_event",
                rawStatus: "In transit",
                location: null,
                carrierId: null,
                carrierName: "Synthetic Parcel Carrier",
                trackingNumber: "TWO-PHASE-1",
              },
            ],
          },
        ],
      },
      ctx.actor,
    );
    const [ship] = await q
      .select({ id: shipment.id })
      .from(shipment)
      .where(eq(shipment.shortcode, created.shipmentIds[0]!));
    await q
      .update(shipment)
      .set({ orderId: "SYN-TWO-PHASE" })
      .where(eq(shipment.id, ship!.id));

    const deliveredMail = await retainedMailFixture(ctx.db, {
      ledgerPartyId: party.id,
      vendorId: seller.id,
      messageId: "msg-two-phase-delivered",
      checksum: "9".repeat(64),
      subject: "Delivered order SYN-TWO-PHASE",
      bodyText: "Order SYN-TWO-PHASE has been delivered.",
      receivedAt: new Date("2026-07-11T12:00:00Z"),
    });
    const [event] = await q
      .insert(orderMailEvent)
      .values({
        orderMailId: deliveredMail.id,
        event: "delivered",
        orderId: "SYN-TWO-PHASE",
        sourceKey: "syn-two-phase:delivered",
      })
      .returning();
    await publishEmailLinkDecision(ctx.db, {
      emailId: deliveredMail.emailId,
      eventId: event!.id,
      purchaseId: order.id,
      decision: "linked",
      evidenceChecksum: deliveredMail.rawChecksum,
      proposedBy: "agent",
      decidedByUserId: ctx.actor.userId,
    });

    expect(await convergeShipmentsPage(ctx.db, null)).toBeNull();

    const [afterShip] = await q
      .select({ purchaseId: shipment.purchaseId })
      .from(shipment)
      .where(eq(shipment.id, ship!.id));
    expect(afterShip?.purchaseId).toBe(order.id);

    const [mailRow] = await q
      .select({ shortcode: email.shortcode })
      .from(email)
      .where(eq(email.id, deliveredMail.emailId));
    const obs = await q
      .select({ id: shipmentObservation.id })
      .from(shipmentObservation)
      .where(
        and(
          eq(shipmentObservation.shipmentId, ship!.id),
          eq(
            shipmentObservation.sourceEventKey,
            `${mailRow!.shortcode}:delivered`,
          ),
        ),
      );
    expect(obs).toHaveLength(1);
  });
});
