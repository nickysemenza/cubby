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

import { pendingDeliveredOrderMailPage } from "./delivered-mail";
import {
  convergeShipmentDeliveriesPage,
  convergeShipmentsPage,
  recordShipmentEvidence,
} from "./evidence";

describe("convergeShipmentsPage and convergeShipmentDeliveriesPage keyset pagination", () => {
  const ctx = withTestDb();

  it("returns null immediately on an empty table or when all Shipments are deleted", async ({
    onTestFinished,
  }) => {
    const lockSpy = vi.spyOn(moneyLock, "withMoneyLock");
    onTestFinished(() => lockSpy.mockRestore());

    expect((await convergeShipmentsPage(ctx.db, null)).after).toBeNull();
    expect(await convergeShipmentDeliveriesPage(ctx.db, null)).toBeNull();

    const deletedAt = new Date("2026-07-01T00:00:00Z");
    const deleted = await insertFieldsFixture(ctx.db, "shipment", {
      name: "Synthetic deleted",
    });
    await getDb(ctx.db)
      .update(shipment)
      .set({ deletedAt })
      .where(eq(shipment.id, deleted.id));
    expect((await convergeShipmentsPage(ctx.db, null)).after).toBeNull();
    expect(await convergeShipmentDeliveriesPage(ctx.db, null)).toBeNull();
    expect(lockSpy).not.toHaveBeenCalled();
  });

  it("resumes pending delivered mail past a full unresolved page for one Purchase", async () => {
    const { party, vendor: seller } = await memberImportWorld(
      ctx.db,
      ctx.actor,
    );
    const order = await createPurchaseEventRecord(
      ctx.db,
      "purchase",
      {
        vendorId: seller.id,
        orderId: "SYN-DELIVERED-MAIL-PAGE",
        date: "2026-07-01",
      },
      ctx.actor,
    );
    const ids: string[] = [];
    for (let index = 0; index < 51; index++) {
      const message = await retainedMailFixture(ctx.db, {
        ledgerPartyId: party.id,
        vendorId: seller.id,
        messageId: `synthetic-delivered-page-${index}`,
        checksum: index.toString(16).padStart(64, "0"),
        receivedAt: new Date("2026-07-04T12:00:00Z"),
      });
      const [event] = await getDb(ctx.db)
        .insert(orderMailEvent)
        .values({
          orderMailId: message.id,
          event: "delivered",
          orderId: "SYN-DELIVERED-MAIL-PAGE",
          sourceKey: `synthetic-delivered-page-${index}:delivered`,
        })
        .returning();
      await publishEmailLinkDecision(ctx.db, {
        emailId: message.emailId,
        eventId: event!.id,
        purchaseId: order.id,
        decision: "linked",
        evidenceChecksum: message.rawChecksum,
        proposedBy: "agent",
        decidedByUserId: ctx.actor.userId,
      });
      ids.push(message.emailId);
    }

    const first = await pendingDeliveredOrderMailPage(ctx.db, {
      purchaseIds: [order.id],
    });
    expect(first.items).toHaveLength(50);
    expect(first.next).not.toBeNull();
    const next = await pendingDeliveredOrderMailPage(ctx.db, {
      purchaseIds: [order.id],
      after: first.next ?? undefined,
    });
    expect(next.next).toBeNull();
    expect(next.items).toHaveLength(1);
    expect(
      [...first.items, ...next.items].map((item) => item.email.id),
    ).toEqual(ids.sort());
  });

  it("advances each split phase past a full page of ineligible Shipments without skipping or repeating later eligible rows", async ({
    onTestFinished,
  }) => {
    const q = getDb(ctx.db);
    const { party, vendor: seller } = await memberImportWorld(
      ctx.db,
      ctx.actor,
    );

    // Seed 50 unlinked non-matching Shipments + 1 later matching unlinked
    // Shipment (for convergeShipmentsPage), 50 linked filler Shipments + 1
    // later linked Shipment with pending delivered mail (for
    // convergeShipmentDeliveriesPage), plus reviewed and deleted Shipments.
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

    const unlinkedPool: Array<{
      id: ShipmentId;
      shortcode: ShortcodeFor<"shipment">;
    }> = [];
    for (let i = 0; i < 51; i++) {
      const row = await insertFieldsFixture(ctx.db, "shipment", {
        name: `Synthetic unlinked pool ${i + 1}`,
        purpose: "incoming",
      });
      unlinkedPool.push({ id: row.id, shortcode: row.shortcode });
    }
    const linkedPool: Array<{
      id: ShipmentId;
      shortcode: ShortcodeFor<"shipment">;
    }> = [];
    for (let i = 0; i < 51; i++) {
      const row = await insertFieldsFixture(ctx.db, "shipment", {
        name: `Synthetic linked pool ${i + 1}`,
        purpose: "incoming",
        purchaseId: fillerOrder.id,
      });
      linkedPool.push({ id: row.id, shortcode: row.shortcode });
    }
    // Reviewed and deleted Shipments must be ignored by both phases.
    for (let i = 0; i < 3; i++) {
      await insertFieldsFixture(ctx.db, "shipment", {
        name: `Synthetic reviewed ${i + 1}`,
        purchaseAssociationReviewed: true,
      });
    }
    const deletedAt = new Date("2026-07-01T00:00:00Z");
    for (let i = 0; i < 3; i++) {
      const delRow = await insertFieldsFixture(ctx.db, "shipment", {
        name: `Synthetic deleted ${i + 1}`,
      });
      await q
        .update(shipment)
        .set({ deletedAt })
        .where(eq(shipment.id, delRow.id));
    }

    unlinkedPool.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    linkedPool.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

    const unlinkedLate = unlinkedPool[50]!;
    await q
      .update(shipment)
      .set({ orderId: "SYN-PAGE2-LINK" })
      .where(eq(shipment.id, unlinkedLate.id));

    const delivTarget = linkedPool[50]!;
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

    const { after: linkCursor1 } = await convergeShipmentsPage(ctx.db, null);
    expect(linkCursor1).toBe(unlinkedPool[49]!.id);
    expect(lockSpy).not.toHaveBeenCalled();

    // Page 2 links unlinkedLate and terminates without recording delivered mail.
    expect((await convergeShipmentsPage(ctx.db, linkCursor1)).after).toBeNull();
    const [linkedAfter] = await q
      .select({ purchaseId: shipment.purchaseId })
      .from(shipment)
      .where(eq(shipment.id, unlinkedLate.id));
    expect(linkedAfter?.purchaseId).toBe(lateOrder.id);

    const [deliveredEmailRow] = await q
      .select({ shortcode: email.shortcode })
      .from(email)
      .where(eq(email.id, deliveredMail.emailId));
    const deliveredKey = `${deliveredEmailRow!.shortcode}:delivered`;
    expect(
      await q
        .select({ id: shipmentObservation.id })
        .from(shipmentObservation)
        .where(
          and(
            eq(shipmentObservation.shipmentId, delivTarget.id),
            eq(shipmentObservation.sourceEventKey, deliveredKey),
          ),
        ),
    ).toHaveLength(0);

    // Delivery phase walks linked Shipments (now 52 including unlinkedLate):
    // page 1 takes zero locks; remaining page(s) converge delivTarget.
    lockSpy.mockClear();
    let delivCursor = await convergeShipmentDeliveriesPage(ctx.db, null);
    expect(delivCursor).not.toBeNull();
    expect(lockSpy).not.toHaveBeenCalled();
    const cursors: ShipmentId[] =
      typeof delivCursor === "string" ? [delivCursor] : [];
    let delivPages = 1;
    while (delivCursor !== null) {
      const next = await convergeShipmentDeliveriesPage(ctx.db, delivCursor);
      if (typeof next === "string") cursors.push(next);
      delivCursor = next;
      delivPages += 1;
      expect(delivPages).toBeLessThanOrEqual(4);
    }
    expect(delivPages).toBe(2);
    expect(cursors).toHaveLength(1);
    expect(
      cursors.every((id, index) => index === 0 || id > cursors[index - 1]!),
    ).toBe(true);

    const delivObs = await q
      .select({ id: shipmentObservation.id })
      .from(shipmentObservation)
      .where(
        and(
          eq(shipmentObservation.shipmentId, delivTarget.id),
          eq(shipmentObservation.sourceEventKey, deliveredKey),
        ),
      );
    expect(delivObs).toHaveLength(1);
  });

  it("terminates on an exact 50-row boundary without a trailing empty page for both phases", async () => {
    const { vendor: seller } = await memberImportWorld(ctx.db, ctx.actor);
    const fillerOrder = await createPurchaseEventRecord(
      ctx.db,
      "purchase",
      { vendorId: seller.id, orderId: "SYN-EXACT-50", date: "2026-07-01" },
      ctx.actor,
    );
    for (let i = 0; i < 50; i++) {
      await insertFieldsFixture(ctx.db, "shipment", {
        name: `Synthetic exact-50 unlinked ${i + 1}`,
      });
      await insertFieldsFixture(ctx.db, "shipment", {
        name: `Synthetic exact-50 linked ${i + 1}`,
        purchaseId: fillerOrder.id,
      });
    }
    expect((await convergeShipmentsPage(ctx.db, null)).after).toBeNull();
    expect(await convergeShipmentDeliveriesPage(ctx.db, null)).toBeNull();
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

    expect(await convergeShipmentDeliveriesPage(ctx.db, null)).toBeNull();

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

  it("links an unlinked Shipment in convergeShipmentsPage without recording delivered mail until convergeShipmentDeliveriesPage runs", async () => {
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

    expect((await convergeShipmentsPage(ctx.db, null)).after).toBeNull();

    const [afterShip] = await q
      .select({ purchaseId: shipment.purchaseId })
      .from(shipment)
      .where(eq(shipment.id, ship!.id));
    expect(afterShip?.purchaseId).toBe(order.id);

    const [mailRow] = await q
      .select({ shortcode: email.shortcode })
      .from(email)
      .where(eq(email.id, deliveredMail.emailId));
    const obsBeforeDeliveryPhase = await q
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
    expect(obsBeforeDeliveryPhase).toHaveLength(0);

    expect(await convergeShipmentDeliveriesPage(ctx.db, null)).toBeNull();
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
