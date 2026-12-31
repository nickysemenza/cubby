import { parseEntityId } from "@cubby/schemas/identifiers";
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
import {
  resolveShipmentPurchaseFromSources,
  resolveShipmentsPurchasesFromSources,
} from "~/domains/purchase-money/server/repo/fulfillment-graph";
import { withDatabaseOperationMetrics } from "~/server/db/db-observability";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import * as moneyLock from "~/server/db/money-lock";
import {
  hasExclusiveMoneyLock,
  MoneyLockUpgradeError,
  withMoneyScope,
} from "~/server/db/money-lock";
import {
  email,
  emailTrackingRef,
  orderMail,
  orderMailEvent,
  shipment,
  shipmentObservation,
} from "~/server/db/schema";

import * as deliveredMailModule from "./delivered-mail";
import {
  convergeDeliveredOrderMail,
  convergeShipmentDeliveriesPage,
  convergeShipmentsPage,
  recordShipmentEvidence,
} from "./evidence";

describe("shipment convergence lock contention & revalidation", () => {
  const ctx = withTestDb();

  const seedTransitShipment = (input: {
    trackingNumber: string;
    externalKey: string;
    eventKey?: string;
    capturedAt: string;
    eventDate: string;
    purchaseId: Parameters<typeof recordShipmentEvidence>[1]["purchaseId"];
  }) =>
    recordShipmentEvidence(
      ctx.db,
      {
        source: {
          kind: "tracking_page",
          url: `https://carrier.example/track/${input.trackingNumber}`,
          externalKey: input.externalKey,
          capturedAt: input.capturedAt,
          content: `Tracking ${input.trackingNumber} in transit`,
        },
        purchaseId: input.purchaseId,
        shipments: [
          {
            shipmentId: null,
            sourceShipmentKey: input.trackingNumber,
            distinctPackageEvidence: null,
            carrierId: null,
            carrierName: "Synthetic Parcel Carrier",
            trackingNumber: input.trackingNumber,
            extraTrackingNumbers: [],
            purpose: "incoming",
            observations: [
              {
                sourceEventKey:
                  input.eventKey ?? `${input.externalKey}:transit`,
                kind: "in_transit",
                time: { kind: "date", value: input.eventDate },
                timeBasis: "stated_event",
                rawStatus: "In transit",
                location: null,
                carrierId: null,
                carrierName: "Synthetic Parcel Carrier",
                trackingNumber: input.trackingNumber,
              },
            ],
          },
        ],
      },
      ctx.actor,
    );

  const seedPendingDeliveredMail = async (input: {
    ledgerPartyId: Parameters<typeof retainedMailFixture>[1]["ledgerPartyId"];
    vendorId: Parameters<typeof retainedMailFixture>[1]["vendorId"];
    purchaseId: Parameters<typeof publishEmailLinkDecision>[1]["purchaseId"];
    orderId: string;
    messageId: string;
    checksum: string;
    subject: string;
    bodyText: string;
    sourceKey: string;
  }) => {
    const mail = await retainedMailFixture(ctx.db, {
      ledgerPartyId: input.ledgerPartyId,
      vendorId: input.vendorId,
      messageId: input.messageId,
      checksum: input.checksum,
      subject: input.subject,
      bodyText: input.bodyText,
    });
    const [event] = await getDb(ctx.db)
      .insert(orderMailEvent)
      .values({
        orderMailId: mail.id,
        event: "delivered",
        orderId: input.orderId,
        sourceKey: input.sourceKey,
      })
      .returning();
    await publishEmailLinkDecision(ctx.db, {
      emailId: mail.emailId,
      eventId: event!.id,
      purchaseId: input.purchaseId,
      decision: "linked",
      evidenceChecksum: mail.rawChecksum,
      proposedBy: "agent",
      decidedByUserId: ctx.actor.userId,
    });
    return mail;
  };

  it("acquires zero withMoneyLock calls on no-op convergeShipmentsPage and convergeDeliveredOrderMail", async ({
    onTestFinished,
  }) => {
    const { party, vendor: seller } = await memberImportWorld(
      ctx.db,
      ctx.actor,
    );
    // 1. Unlinked unreviewed Shipment with no matching Purchase.
    await seedTransitShipment({
      trackingNumber: "NOOP-1",
      externalKey: "noop-1",
      capturedAt: "2026-07-01T12:00:00Z",
      eventDate: "2026-07-01",
      purchaseId: null,
    });

    // 2. Purchase with TWO open shipments and a pending delivered Email ->
    //    resolveDeliveredOrderMailEvidence returns null (ambiguous sole_open).
    const order = await createPurchaseEventRecord(
      ctx.db,
      "purchase",
      { vendorId: seller.id, orderId: "SYN-AMBIG-1", date: "2026-07-01" },
      ctx.actor,
    );
    for (const track of ["AMBIG-BOX-1", "AMBIG-BOX-2"]) {
      await seedTransitShipment({
        trackingNumber: track,
        externalKey: `ambig-${track}`,
        eventKey: `${track}:transit`,
        capturedAt: "2026-07-01T12:00:00Z",
        eventDate: "2026-07-01",
        purchaseId: order.shortcode,
      });
    }

    await seedPendingDeliveredMail({
      ledgerPartyId: party.id,
      vendorId: seller.id,
      purchaseId: order.id,
      orderId: "SYN-AMBIG-1",
      messageId: "msg-ambig-delivered",
      checksum: "2".repeat(64),
      subject: "Your order SYN-AMBIG-1 was delivered",
      bodyText: "Order SYN-AMBIG-1 has been delivered.",
      sourceKey: "syn-ambig-1:delivered",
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
    await createPurchaseEventRecord(
      ctx.db,
      "purchase",
      { vendorId: seller.id, orderId: "SYN-RACE-UNLINKED", date: "2026-07-02" },
      ctx.actor,
    );
    const created = await seedTransitShipment({
      trackingNumber: "RACE-LINK-1",
      externalKey: "race-link-1",
      capturedAt: "2026-07-02T12:00:00Z",
      eventDate: "2026-07-02",
      purchaseId: null,
    });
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
  });

  it("revalidates OrderMail.contentObjectKey and shipment ambiguity under lock during convergeDeliveredOrderMail", async ({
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
    await seedTransitShipment({
      trackingNumber: "DELIV-BOX-1",
      externalKey: "deliv-box-1",
      capturedAt: "2026-07-03T12:00:00Z",
      eventDate: "2026-07-03",
      purchaseId: order.shortcode,
    });
    const deliveredMail = await seedPendingDeliveredMail({
      ledgerPartyId: party.id,
      vendorId: seller.id,
      purchaseId: order.id,
      orderId: "SYN-RACE-DELIVERED",
      messageId: "msg-race-delivered",
      checksum: "5".repeat(64),
      subject: "Delivered order SYN-RACE-DELIVERED",
      bodyText: "Your package for order SYN-RACE-DELIVERED was delivered.",
      sourceKey: "syn-race-delivered:delivered",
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
    await seedTransitShipment({
      trackingNumber: "RACE-OPEN-1",
      externalKey: "race-open-1",
      capturedAt: "2026-07-04T12:00:00Z",
      eventDate: "2026-07-04",
      purchaseId: order2.shortcode,
    });
    await seedPendingDeliveredMail({
      ledgerPartyId: party.id,
      vendorId: seller.id,
      purchaseId: order2.id,
      orderId: "SYN-RACE-AMBIGUOUS",
      messageId: "msg-race-ambiguous",
      checksum: "8".repeat(64),
      subject: "Delivered order SYN-RACE-AMBIGUOUS",
      bodyText: "Your package for order SYN-RACE-AMBIGUOUS was delivered.",
      sourceKey: "syn-race-ambiguous:delivered",
    });

    let addedSecondOpen = false;
    spy.mockImplementation(async (db, fn, options) => {
      if (
        !addedSecondOpen &&
        options?.label === "shipment.converge_delivered_mail"
      ) {
        addedSecondOpen = true;
        // Record a second open shipment on order2 concurrently before lock!
        await seedTransitShipment({
          trackingNumber: "RACE-OPEN-2",
          externalKey: "race-open-2",
          capturedAt: "2026-07-04T13:00:00Z",
          eventDate: "2026-07-04",
          purchaseId: order2.shortcode,
        });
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
    await seedTransitShipment({
      trackingNumber: "RAW-TX-BOX-1",
      externalKey: "raw-tx-box-1",
      capturedAt: "2026-07-05T12:00:00Z",
      eventDate: "2026-07-05",
      purchaseId: order.shortcode,
    });
    await seedPendingDeliveredMail({
      ledgerPartyId: party.id,
      vendorId: seller.id,
      purchaseId: order.id,
      orderId: "SYN-RAW-TX-DELIV",
      messageId: "msg-raw-tx-delivered",
      checksum: "9".repeat(64),
      subject: "Delivered order SYN-RAW-TX-DELIV",
      bodyText: "Order SYN-RAW-TX-DELIV was delivered.",
      sourceKey: "syn-raw-tx-deliv:delivered",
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
    const discoveryLocks: boolean[] = [];
    const originalPending = deliveredMailModule.pendingDeliveredOrderMail;
    const discoverySpy = vi
      .spyOn(deliveredMailModule, "pendingDeliveredOrderMail")
      .mockImplementation((db, input) => {
        discoveryLocks.push(hasExclusiveMoneyLock(db));
        return originalPending(db, input);
      });
    onTestFinished(() => {
      lockSpy.mockRestore();
      discoverySpy.mockRestore();
    });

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
    expect(discoveryLocks).toEqual([true]);
  });

  it("keeps convergeShipmentsPage queries flat O(1) as unlinked unreviewed Shipments scale (including candidate-heavy unlinked merchant Emails and out-of-window resolvedTracking)", async () => {
    const { party, vendor: seller } = await memberImportWorld(
      ctx.db,
      ctx.actor,
    );
    const oldOrder = await createPurchaseEventRecord(
      ctx.db,
      "purchase",
      { vendorId: seller.id, orderId: "SYN-OLD-REUSED", date: "2024-01-10" },
      ctx.actor,
    );

    const seedUnlinkedBatch = async (start: number, count: number) => {
      for (let i = start; i < start + count; i += 1) {
        const trackingNumber = `1Z999AA10${String(1000000 + i)}`;
        const isSms = i % 2 === 0;
        await recordShipmentEvidence(
          ctx.db,
          {
            source: isSms
              ? {
                  kind: "sms_message",
                  externalKey: `sms-scale-${i}`,
                  sender: "+15550100001",
                  sentAt: { kind: "date", value: "2026-07-06" },
                  capturedAt: "2026-07-06T12:00:00Z",
                  content: `Carrier alert for ${trackingNumber}`,
                }
              : {
                  kind: "tracking_page",
                  url: `https://carrier.example/track/${trackingNumber}`,
                  externalKey: `web-scale-${i}`,
                  capturedAt: "2026-07-06T12:00:00Z",
                  content: `Tracking ${trackingNumber} in transit`,
                },
            purchaseId: null,
            shipments: [
              {
                shipmentId: null,
                sourceShipmentKey: trackingNumber,
                distinctPackageEvidence: null,
                carrierId: null,
                carrierName: "UPS",
                trackingNumber,
                extraTrackingNumbers: [],
                purpose: "incoming",
                observations: [
                  {
                    sourceEventKey: `scale-${i}:transit`,
                    kind: "in_transit",
                    time: { kind: "date", value: "2026-07-06" },
                    timeBasis: "stated_event",
                    rawStatus: "In transit",
                    location: null,
                    carrierId: null,
                    carrierName: "UPS",
                    trackingNumber,
                  },
                ],
              },
            ],
          },
          ctx.actor,
        );
        if (isSms) {
          // Matching merchant Email in window WITHOUT any Purchase link:
          // prefilter must reject it without falling back to per-shipment SQL.
          const unlinkedMail = await retainedMailFixture(ctx.db, {
            ledgerPartyId: party.id,
            vendorId: seller.id,
            messageId: `msg-unlinked-track-${i}`,
            checksum: `a${String(i).padStart(63, "0")}`,
            subject: `Your shipment ${trackingNumber}`,
            bodyText: `Tracking ${trackingNumber} is on the way.`,
            receivedAt: new Date("2026-07-05T12:00:00Z"),
          });
          await getDb(ctx.db)
            .update(email)
            .set({
              mailKeysChecksum: unlinkedMail.rawChecksum,
              trackingKeys: [{ number: trackingNumber, carrier: "UPS" }],
            })
            .where(eq(email.id, unlinkedMail.emailId));
          await getDb(ctx.db).insert(emailTrackingRef).values({
            emailId: unlinkedMail.emailId,
            normalizedNumber: trackingNumber,
            carrier: "UPS",
          });

          // Historical linked Email with resolvedTracking outside the identity
          // window: bounded receivedAt filter must exclude it in the prefilter.
          const oldMail = await retainedMailFixture(ctx.db, {
            ledgerPartyId: party.id,
            vendorId: seller.id,
            messageId: `msg-old-resolved-track-${i}`,
            checksum: `b${String(i).padStart(63, "0")}`,
            subject: `Old order ${trackingNumber}`,
            bodyText: `Old shipment ${trackingNumber}.`,
            receivedAt: new Date("2024-01-10T12:00:00Z"),
          });
          await getDb(ctx.db)
            .update(email)
            .set({
              mailKeysChecksum: oldMail.rawChecksum,
              structuredSignals: {
                version: 1,
                parcels: [],
                orders: [],
                carrierFeed: null,
                letterOnly: false,
                trackingLinks: [],
                resolvedTracking: [
                  {
                    number: trackingNumber,
                    carrier: "UPS",
                    order: "SYN-OLD-REUSED",
                  },
                ],
              },
            })
            .where(eq(email.id, oldMail.emailId));
          const [oldEvent] = await getDb(ctx.db)
            .insert(orderMailEvent)
            .values({
              orderMailId: oldMail.id,
              event: "shipped",
              orderId: "SYN-OLD-REUSED",
              sourceKey: `old-reused-${i}:shipped`,
            })
            .returning();
          await publishEmailLinkDecision(ctx.db, {
            emailId: oldMail.emailId,
            eventId: oldEvent!.id,
            purchaseId: oldOrder.id,
            decision: "linked",
            evidenceChecksum: oldMail.rawChecksum,
            proposedBy: "agent",
            decidedByUserId: ctx.actor.userId,
          });
        }
      }
    };

    const measure = () =>
      withDatabaseOperationMetrics(async (metrics) => {
        const page = await convergeShipmentsPage(ctx.db, null);
        return { page, queryCount: metrics.queryCount };
      });

    await seedUnlinkedBatch(0, 4);
    const small = await measure();
    expect(small.page.linked).toBe(false);
    expect(small.page.after).toBeNull();

    await seedUnlinkedBatch(4, 10);
    const large = await measure();
    expect(large.page.linked).toBe(false);
    expect(large.page.after).toBeNull();

    // Must stay flat O(1) — zero per-shipment SQL scaling even with unlinked
    // merchant Emails and out-of-window resolvedTracking candidates.
    expect(large.queryCount).toBe(small.queryCount);
    expect(large.queryCount).toBeLessThanOrEqual(8);
  });

  it("normalizes uppercase Shipment UUIDs in single and batched purchase resolution", async () => {
    const { vendor: seller } = await memberImportWorld(ctx.db, ctx.actor);
    const order = await createPurchaseEventRecord(
      ctx.db,
      "purchase",
      {
        vendorId: seller.id,
        orderId: "SYN-UPPERCASE-UUID",
        date: "2026-07-08",
      },
      ctx.actor,
    );
    const created = await seedTransitShipment({
      trackingNumber: "UPPER-UUID-1",
      externalKey: "upper-uuid-1",
      capturedAt: "2026-07-08T12:00:00Z",
      eventDate: "2026-07-08",
      purchaseId: null,
    });
    const [row] = await getDb(ctx.db)
      .select({ id: shipment.id })
      .from(shipment)
      .where(eq(shipment.shortcode, created.shipmentIds[0]!));
    const upperId = parseEntityId("shipment", row!.id.toUpperCase());

    const single = await resolveShipmentPurchaseFromSources(ctx.db, upperId, {
      extraOrderIds: ["SYN-UPPERCASE-UUID"],
    });
    expect(single).toEqual({
      purchaseId: order.id,
      orderId: "SYN-UPPERCASE-UUID",
    });

    const batched = await resolveShipmentsPurchasesFromSources(
      ctx.db,
      [upperId],
      new Map([[upperId, { extraOrderIds: ["SYN-UPPERCASE-UUID"] }]]),
    );
    expect(batched.get(row!.id)).toEqual({
      purchaseId: order.id,
      orderId: "SYN-UPPERCASE-UUID",
    });
  });

  it("keeps convergeDeliveredOrderMail queries flat O(1) and skips R2 reads when Shipments are already delivered", async ({
    onTestFinished,
  }) => {
    const { party, vendor: seller } = await memberImportWorld(
      ctx.db,
      ctx.actor,
    );
    const purchaseIds: Parameters<
      typeof convergeDeliveredOrderMail
    >[1]["purchaseIds"][number][] = [];

    const seedClosedDeliveredPair = async (index: number) => {
      const orderId = `SYN-CLOSED-DELIV-${index}`;
      const order = await createPurchaseEventRecord(
        ctx.db,
        "purchase",
        { vendorId: seller.id, orderId, date: "2026-07-07" },
        ctx.actor,
      );
      await recordShipmentEvidence(
        ctx.db,
        {
          source: {
            kind: "tracking_page",
            url: `https://carrier.example/track/CLOSED-${index}`,
            externalKey: `closed-deliv-${index}`,
            capturedAt: "2026-07-07T18:00:00Z",
            content: `Package CLOSED-${index} delivered`,
          },
          purchaseId: order.shortcode,
          shipments: [
            {
              shipmentId: null,
              sourceShipmentKey: `CLOSED-${index}`,
              distinctPackageEvidence: null,
              carrierId: null,
              carrierName: "Synthetic Parcel Carrier",
              trackingNumber: `CLOSED-${index}`,
              extraTrackingNumbers: [],
              purpose: "incoming",
              observations: [
                {
                  sourceEventKey: `closed-deliv-${index}:delivered`,
                  kind: "delivered",
                  time: { kind: "date", value: "2026-07-07" },
                  timeBasis: "stated_event",
                  rawStatus: "Delivered",
                  location: null,
                  carrierId: null,
                  carrierName: "Synthetic Parcel Carrier",
                  trackingNumber: `CLOSED-${index}`,
                },
              ],
            },
          ],
        },
        ctx.actor,
      );
      await seedPendingDeliveredMail({
        ledgerPartyId: party.id,
        vendorId: seller.id,
        purchaseId: order.id,
        orderId,
        messageId: `msg-closed-deliv-${index}`,
        checksum: String(index % 10).repeat(64),
        subject: `Delivered order ${orderId}`,
        bodyText: `Order ${orderId} was delivered.`,
        sourceKey: `syn-closed-deliv-${index}:delivered`,
      });
      purchaseIds.push(order.id);
    };

    const r2Spy = vi.spyOn(contentStorage, "getOrderMailContent");
    onTestFinished(() => r2Spy.mockRestore());

    const measure = () =>
      withDatabaseOperationMetrics(async (metrics) => {
        const recorded = await convergeDeliveredOrderMail(ctx.db, {
          purchaseIds,
        });
        return { recorded, queryCount: metrics.queryCount };
      });

    for (let i = 0; i < 2; i += 1) await seedClosedDeliveredPair(i);
    r2Spy.mockClear();
    const small = await measure();
    expect(small.recorded).toBe(0);
    expect(r2Spy).not.toHaveBeenCalled();

    for (let i = 2; i < 10; i += 1) await seedClosedDeliveredPair(i);
    r2Spy.mockClear();
    const large = await measure();
    expect(large.recorded).toBe(0);

    expect(large.queryCount).toBe(small.queryCount);
    expect(large.queryCount).toBeLessThanOrEqual(8);
    expect(r2Spy).not.toHaveBeenCalled();
  });
});
