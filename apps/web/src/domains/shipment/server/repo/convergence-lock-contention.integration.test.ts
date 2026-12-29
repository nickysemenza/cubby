import { and, eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import { publishEmailLinkDecision } from "~/domains/email/server/repo/email-link-write";
import { createPurchaseEventRecord } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import * as contentStorage from "~/domains/mail/server/repo/order-mail-content-storage";
import {
  orderMailContentKey,
  productionOrderMailContentStorage,
  putOrderMailContent,
} from "~/domains/mail/server/repo/order-mail-content-storage";
import {
  memberImportWorld,
  retainedMailFixture,
} from "~/domains/purchase-import/server/operations/order-import.fixtures";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import * as moneyLock from "~/server/db/money-lock";
import {
  hasExclusiveMoneyLock,
  MoneyLockUpgradeError,
  withMoneyScope,
} from "~/server/db/money-lock";
import {
  orderMail,
  orderMailEvent,
  shipment,
  shipmentObservation,
} from "~/server/db/schema";

import {
  convergeDeliveredOrderMail,
  convergeShipmentDeliveriesPage,
  convergeShipmentsPage,
  recordShipmentEvidence,
} from "./evidence";

describe("shipment convergence lock contention & revalidation", () => {
  const ctx = withTestDb();

  it("acquires zero withMoneyLock calls on no-op convergeShipmentsPage and convergeDeliveredOrderMail", async ({
    onTestFinished,
  }) => {
    const { party, vendor: seller } = await memberImportWorld(
      ctx.db,
      ctx.actor,
    );
    // 1. Unlinked unreviewed Shipment with no matching Purchase.
    await recordShipmentEvidence(
      ctx.db,
      {
        source: {
          kind: "tracking_page",
          url: "https://carrier.example/track/NOOP-1",
          externalKey: "noop-1",
          capturedAt: "2026-07-01T12:00:00Z",
          content: "Tracking NOOP-1 in transit",
        },
        purchaseId: null,
        shipments: [
          {
            shipmentId: null,
            sourceShipmentKey: "NOOP-1",
            distinctPackageEvidence: null,
            carrierId: null,
            carrierName: "Synthetic Parcel Carrier",
            trackingNumber: "NOOP-1",
            extraTrackingNumbers: [],
            purpose: "incoming",
            observations: [
              {
                sourceEventKey: "noop-1:transit",
                kind: "in_transit",
                time: { kind: "date", value: "2026-07-01" },
                timeBasis: "stated_event",
                rawStatus: "In transit",
                location: null,
                carrierId: null,
                carrierName: "Synthetic Parcel Carrier",
                trackingNumber: "NOOP-1",
              },
            ],
          },
        ],
      },
      ctx.actor,
    );

    // 2. Purchase with TWO open shipments and a pending delivered Email ->
    //    deliveredOrderMailEvidence returns null (ambiguous sole_open).
    const order = await createPurchaseEventRecord(
      ctx.db,
      "purchase",
      { vendorId: seller.id, orderId: "SYN-AMBIG-1", date: "2026-07-01" },
      ctx.actor,
    );
    for (const track of ["AMBIG-BOX-1", "AMBIG-BOX-2"]) {
      await recordShipmentEvidence(
        ctx.db,
        {
          source: {
            kind: "tracking_page",
            url: `https://carrier.example/track/${track}`,
            externalKey: `ambig-${track}`,
            capturedAt: "2026-07-01T12:00:00Z",
            content: `Tracking ${track} in transit`,
          },
          purchaseId: order.shortcode,
          shipments: [
            {
              shipmentId: null,
              sourceShipmentKey: track,
              distinctPackageEvidence: null,
              carrierId: null,
              carrierName: "Synthetic Parcel Carrier",
              trackingNumber: track,
              extraTrackingNumbers: [],
              purpose: "incoming",
              observations: [
                {
                  sourceEventKey: `${track}:transit`,
                  kind: "in_transit",
                  time: { kind: "date", value: "2026-07-01" },
                  timeBasis: "stated_event",
                  rawStatus: "In transit",
                  location: null,
                  carrierId: null,
                  carrierName: "Synthetic Parcel Carrier",
                  trackingNumber: track,
                },
              ],
            },
          ],
        },
        ctx.actor,
      );
    }

    const deliveredMail = await retainedMailFixture(ctx.db, {
      ledgerPartyId: party.id,
      vendorId: seller.id,
      messageId: "msg-ambig-delivered",
      checksum: "2".repeat(64),
      subject: "Your order SYN-AMBIG-1 was delivered",
      bodyText: "Order SYN-AMBIG-1 has been delivered.",
    });
    const [event] = await getDb(ctx.db)
      .insert(orderMailEvent)
      .values({
        orderMailId: deliveredMail.id,
        event: "delivered",
        orderId: "SYN-AMBIG-1",
        sourceKey: "syn-ambig-1:delivered",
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

    const lockSpy = vi.spyOn(moneyLock, "withMoneyLock");
    onTestFinished(() => lockSpy.mockRestore());

    await convergeShipmentsPage(ctx.db, null);
    await convergeShipmentDeliveriesPage(ctx.db, null);
    expect(lockSpy).not.toHaveBeenCalled();

    const recorded = await convergeDeliveredOrderMail(ctx.db, {
      purchaseIds: [order.id],
    });
    expect(recorded).toBe(0);
    expect(lockSpy).not.toHaveBeenCalled();
  });

  it("revalidates unlinked shipments under lock if reviewed concurrently between preflight and lock", async ({
    onTestFinished,
  }) => {
    const { vendor: seller } = await memberImportWorld(ctx.db, ctx.actor);
    const order = await createPurchaseEventRecord(
      ctx.db,
      "purchase",
      { vendorId: seller.id, orderId: "SYN-RACE-UNLINKED", date: "2026-07-02" },
      ctx.actor,
    );
    const created = await recordShipmentEvidence(
      ctx.db,
      {
        source: {
          kind: "tracking_page",
          url: "https://carrier.example/track/RACE-LINK-1",
          externalKey: "race-link-1",
          capturedAt: "2026-07-02T12:00:00Z",
          content: "Tracking RACE-LINK-1 in transit",
        },
        purchaseId: null,
        shipments: [
          {
            shipmentId: null,
            sourceShipmentKey: "RACE-LINK-1",
            distinctPackageEvidence: null,
            carrierId: null,
            carrierName: "Synthetic Parcel Carrier",
            trackingNumber: "RACE-LINK-1",
            extraTrackingNumbers: [],
            purpose: "incoming",
            observations: [
              {
                sourceEventKey: "race-link-1:transit",
                kind: "in_transit",
                time: { kind: "date", value: "2026-07-02" },
                timeBasis: "stated_event",
                rawStatus: "In transit",
                location: null,
                carrierId: null,
                carrierName: "Synthetic Parcel Carrier",
                trackingNumber: "RACE-LINK-1",
              },
            ],
          },
        ],
      },
      ctx.actor,
    );
    const [row] = await getDb(ctx.db)
      .select()
      .from(shipment)
      .where(eq(shipment.shortcode, created.shipmentIds[0]!));
    // Give the unlinked shipment the matching orderId directly so preflight matches `order`.
    await getDb(ctx.db)
      .update(shipment)
      .set({ orderId: "SYN-RACE-UNLINKED" })
      .where(eq(shipment.id, row!.id));

    const originalWithMoneyLock = moneyLock.withMoneyLock;
    let intercepted = false;
    const spy = vi
      .spyOn(moneyLock, "withMoneyLock")
      .mockImplementation(async (db, fn, options) => {
        if (!intercepted && options?.label === "shipment.converge_unlinked") {
          intercepted = true;
          // Concurrently mark the shipment reviewed between preflight and lock!
          await getDb(ctx.db)
            .update(shipment)
            .set({ purchaseAssociationReviewed: true })
            .where(eq(shipment.id, row!.id));
        }
        return originalWithMoneyLock(db, fn, options);
      });
    onTestFinished(() => spy.mockRestore());

    await convergeShipmentsPage(ctx.db, null);
    expect(intercepted).toBe(true);

    const [after] = await getDb(ctx.db)
      .select()
      .from(shipment)
      .where(eq(shipment.id, row!.id));
    expect(after?.purchaseAssociationReviewed).toBe(true);
    expect(after?.purchaseId).toBeNull();
    expect(order.id).toBeTruthy();
  });

  it("revalidates Email.rawChecksum and shipment ambiguity under lock during convergeDeliveredOrderMail", async ({
    onTestFinished,
  }) => {
    const { party, vendor: seller } = await memberImportWorld(
      ctx.db,
      ctx.actor,
    );
    const order = await createPurchaseEventRecord(
      ctx.db,
      "purchase",
      {
        vendorId: seller.id,
        orderId: "SYN-RACE-DELIVERED",
        date: "2026-07-03",
      },
      ctx.actor,
    );
    await recordShipmentEvidence(
      ctx.db,
      {
        source: {
          kind: "tracking_page",
          url: "https://carrier.example/track/DELIV-BOX-1",
          externalKey: "deliv-box-1",
          capturedAt: "2026-07-03T12:00:00Z",
          content: "Tracking DELIV-BOX-1 in transit",
        },
        purchaseId: order.shortcode,
        shipments: [
          {
            shipmentId: null,
            sourceShipmentKey: "DELIV-BOX-1",
            distinctPackageEvidence: null,
            carrierId: null,
            carrierName: "Synthetic Parcel Carrier",
            trackingNumber: "DELIV-BOX-1",
            extraTrackingNumbers: [],
            purpose: "incoming",
            observations: [
              {
                sourceEventKey: "deliv-box-1:transit",
                kind: "in_transit",
                time: { kind: "date", value: "2026-07-03" },
                timeBasis: "stated_event",
                rawStatus: "In transit",
                location: null,
                carrierId: null,
                carrierName: "Synthetic Parcel Carrier",
                trackingNumber: "DELIV-BOX-1",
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
      messageId: "msg-race-delivered",
      checksum: "5".repeat(64),
      subject: "Delivered order SYN-RACE-DELIVERED",
      bodyText: "Your package for order SYN-RACE-DELIVERED was delivered.",
    });
    const [event] = await getDb(ctx.db)
      .insert(orderMailEvent)
      .values({
        orderMailId: deliveredMail.id,
        event: "delivered",
        orderId: "SYN-RACE-DELIVERED",
        sourceKey: "syn-race-delivered:delivered",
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

    // Case A: Concurrently replace OrderMail contentObjectKey between preflight
    // and lock (e.g. restore/re-upload). matchesPreloadedMail must detect the
    // mismatch, re-read cleanly from R2 under lock, and succeed.
    const newContentKey = orderMailContentKey(
      deliveredMail.id,
      crypto.randomUUID(),
    );
    await putOrderMailContent(
      productionOrderMailContentStorage,
      newContentKey,
      {
        snippet: "Updated delivery notice",
        bodyText: "Updated: Order SYN-RACE-DELIVERED was delivered to porch.",
        bodyHtml: null,
      },
    );

    let insideLock = false;
    let r2CallsInsideLock = 0;
    const originalGet =
      contentStorage.productionOrderMailContentStorage.get.bind(
        contentStorage.productionOrderMailContentStorage,
      );
    const r2Spy = vi
      .spyOn(contentStorage.productionOrderMailContentStorage, "get")
      .mockImplementation(async (...args) => {
        if (insideLock) r2CallsInsideLock += 1;
        return originalGet(...args);
      });
    const originalWithMoneyLock = moneyLock.withMoneyLock;
    let mutatedContent = false;
    const spy = vi
      .spyOn(moneyLock, "withMoneyLock")
      .mockImplementation(async (db, fn, options) => {
        if (
          !mutatedContent &&
          options?.label === "shipment.converge_delivered_mail"
        ) {
          mutatedContent = true;
          await getDb(ctx.db)
            .update(orderMail)
            .set({ contentObjectKey: newContentKey })
            .where(eq(orderMail.id, deliveredMail.id));
        }
        return originalWithMoneyLock(
          db,
          async (tx) => {
            insideLock = true;
            try {
              return await fn(tx);
            } finally {
              insideLock = false;
            }
          },
          options,
        );
      });
    onTestFinished(() => {
      spy.mockRestore();
      r2Spy.mockRestore();
    });

    const recorded = await convergeDeliveredOrderMail(ctx.db, {
      purchaseIds: [order.id],
    });
    expect(mutatedContent).toBe(true);
    expect(r2CallsInsideLock).toBeGreaterThanOrEqual(1);
    expect(recorded).toBe(1);

    // Case B: Second open shipment added concurrently between preflight and lock -> abstains!
    const order2 = await createPurchaseEventRecord(
      ctx.db,
      "purchase",
      {
        vendorId: seller.id,
        orderId: "SYN-RACE-AMBIGUOUS",
        date: "2026-07-04",
      },
      ctx.actor,
    );
    await recordShipmentEvidence(
      ctx.db,
      {
        source: {
          kind: "tracking_page",
          url: "https://carrier.example/track/RACE-OPEN-1",
          externalKey: "race-open-1",
          capturedAt: "2026-07-04T12:00:00Z",
          content: "Tracking RACE-OPEN-1 in transit",
        },
        purchaseId: order2.shortcode,
        shipments: [
          {
            shipmentId: null,
            sourceShipmentKey: "RACE-OPEN-1",
            distinctPackageEvidence: null,
            carrierId: null,
            carrierName: "Synthetic Parcel Carrier",
            trackingNumber: "RACE-OPEN-1",
            extraTrackingNumbers: [],
            purpose: "incoming",
            observations: [
              {
                sourceEventKey: "race-open-1:transit",
                kind: "in_transit",
                time: { kind: "date", value: "2026-07-04" },
                timeBasis: "stated_event",
                rawStatus: "In transit",
                location: null,
                carrierId: null,
                carrierName: "Synthetic Parcel Carrier",
                trackingNumber: "RACE-OPEN-1",
              },
            ],
          },
        ],
      },
      ctx.actor,
    );
    const mail2 = await retainedMailFixture(ctx.db, {
      ledgerPartyId: party.id,
      vendorId: seller.id,
      messageId: "msg-race-ambiguous",
      checksum: "8".repeat(64),
      subject: "Delivered order SYN-RACE-AMBIGUOUS",
      bodyText: "Your package for order SYN-RACE-AMBIGUOUS was delivered.",
    });
    const [event2] = await getDb(ctx.db)
      .insert(orderMailEvent)
      .values({
        orderMailId: mail2.id,
        event: "delivered",
        orderId: "SYN-RACE-AMBIGUOUS",
        sourceKey: "syn-race-ambiguous:delivered",
      })
      .returning();
    await publishEmailLinkDecision(ctx.db, {
      emailId: mail2.emailId,
      eventId: event2!.id,
      purchaseId: order2.id,
      decision: "linked",
      evidenceChecksum: mail2.rawChecksum,
      proposedBy: "agent",
      decidedByUserId: ctx.actor.userId,
    });

    let addedSecondOpen = false;
    spy.mockImplementation(async (db, fn, options) => {
      if (
        !addedSecondOpen &&
        options?.label === "shipment.converge_delivered_mail"
      ) {
        addedSecondOpen = true;
        // Record a second open shipment on order2 concurrently before lock!
        await recordShipmentEvidence(
          ctx.db,
          {
            source: {
              kind: "tracking_page",
              url: "https://carrier.example/track/RACE-OPEN-2",
              externalKey: "race-open-2",
              capturedAt: "2026-07-04T13:00:00Z",
              content: "Tracking RACE-OPEN-2 in transit",
            },
            purchaseId: order2.shortcode,
            shipments: [
              {
                shipmentId: null,
                sourceShipmentKey: "RACE-OPEN-2",
                distinctPackageEvidence: null,
                carrierId: null,
                carrierName: "Synthetic Parcel Carrier",
                trackingNumber: "RACE-OPEN-2",
                extraTrackingNumbers: [],
                purpose: "incoming",
                observations: [
                  {
                    sourceEventKey: "race-open-2:transit",
                    kind: "in_transit",
                    time: { kind: "date", value: "2026-07-04" },
                    timeBasis: "stated_event",
                    rawStatus: "In transit",
                    location: null,
                    carrierId: null,
                    carrierName: "Synthetic Parcel Carrier",
                    trackingNumber: "RACE-OPEN-2",
                  },
                ],
              },
            ],
          },
          ctx.actor,
        );
      }
      return originalWithMoneyLock(db, fn, options);
    });

    const recorded2 = await convergeDeliveredOrderMail(ctx.db, {
      purchaseIds: [order2.id],
    });
    expect(addedSecondOpen).toBe(true);
    expect(recorded2).toBe(0);

    const obs2 = await getDb(ctx.db)
      .select()
      .from(shipmentObservation)
      .innerJoin(shipment, eq(shipment.id, shipmentObservation.shipmentId))
      .where(
        and(
          eq(shipment.purchaseId, order2.id),
          sql`${shipmentObservation.event}->>'timeBasis' = ${"notification_received"}`,
        ),
      );
    expect(obs2).toHaveLength(0);
  });

  it("acquires exclusive cubby:money before discovery inside a raw transaction and refuses upgrade under shared scope", async ({
    onTestFinished,
  }) => {
    const { party, vendor: seller } = await memberImportWorld(
      ctx.db,
      ctx.actor,
    );
    const order = await createPurchaseEventRecord(
      ctx.db,
      "purchase",
      { vendorId: seller.id, orderId: "SYN-RAW-TX-DELIV", date: "2026-07-05" },
      ctx.actor,
    );
    await recordShipmentEvidence(
      ctx.db,
      {
        source: {
          kind: "tracking_page",
          url: "https://carrier.example/track/RAW-TX-BOX-1",
          externalKey: "raw-tx-box-1",
          capturedAt: "2026-07-05T12:00:00Z",
          content: "Tracking RAW-TX-BOX-1 in transit",
        },
        purchaseId: order.shortcode,
        shipments: [
          {
            shipmentId: null,
            sourceShipmentKey: "RAW-TX-BOX-1",
            distinctPackageEvidence: null,
            carrierId: null,
            carrierName: "Synthetic Parcel Carrier",
            trackingNumber: "RAW-TX-BOX-1",
            extraTrackingNumbers: [],
            purpose: "incoming",
            observations: [
              {
                sourceEventKey: "raw-tx-box-1:transit",
                kind: "in_transit",
                time: { kind: "date", value: "2026-07-05" },
                timeBasis: "stated_event",
                rawStatus: "In transit",
                location: null,
                carrierId: null,
                carrierName: "Synthetic Parcel Carrier",
                trackingNumber: "RAW-TX-BOX-1",
              },
            ],
          },
        ],
      },
      ctx.actor,
    );
    const mail = await retainedMailFixture(ctx.db, {
      ledgerPartyId: party.id,
      vendorId: seller.id,
      messageId: "msg-raw-tx-delivered",
      checksum: "9".repeat(64),
      subject: "Delivered order SYN-RAW-TX-DELIV",
      bodyText: "Order SYN-RAW-TX-DELIV was delivered.",
    });
    const [event] = await getDb(ctx.db)
      .insert(orderMailEvent)
      .values({
        orderMailId: mail.id,
        event: "delivered",
        orderId: "SYN-RAW-TX-DELIV",
        sourceKey: "syn-raw-tx-deliv:delivered",
      })
      .returning();
    await publishEmailLinkDecision(ctx.db, {
      emailId: mail.emailId,
      eventId: event!.id,
      purchaseId: order.id,
      decision: "linked",
      evidenceChecksum: mail.rawChecksum,
      proposedBy: "agent",
      decidedByUserId: ctx.actor.userId,
    });

    // Under a shared money scope, convergeDeliveredOrderMail must refuse cleanly
    // with MoneyLockUpgradeError rather than running unlocked discovery.
    await withMoneyScope(ctx.db, [`purchase:${order.id}`], async (scopedTx) => {
      await expect(
        convergeDeliveredOrderMail(scopedTx, { purchaseIds: [order.id] }),
      ).rejects.toBeInstanceOf(MoneyLockUpgradeError);
    });

    // Inside a raw non-locked transaction, convergeDeliveredOrderMail must
    // acquire exclusive cubby:money before discovery and promote it onto the tx.
    const lockSpy = vi.spyOn(moneyLock, "withMoneyLock");
    onTestFinished(() => lockSpy.mockRestore());

    const recorded = await withTransactionDatabase(ctx.db, async (rawTx) => {
      expect(hasExclusiveMoneyLock(rawTx)).toBe(false);
      const count = await convergeDeliveredOrderMail(rawTx, {
        purchaseIds: [order.id],
      });
      expect(hasExclusiveMoneyLock(rawTx)).toBe(true);
      return count;
    });
    expect(recorded).toBe(1);
    expect(lockSpy).toHaveBeenCalled();
  });
});
