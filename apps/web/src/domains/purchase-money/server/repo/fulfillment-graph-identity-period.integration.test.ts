import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { expect, it } from "vite-plus/test";

import { publishEmailLinkDecision } from "~/domains/email/server/repo/email-link-write";
import { syntheticRetainedMail } from "~/domains/purchase-import/server/service/gmail/retained-mail.fixtures";
import { updateShipmentRowWithIdentity } from "~/domains/shipment/server/repo/shipment-identity-writer";
import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import {
  email,
  emailTrackingRef,
  orderMailEvent,
  shipment,
  shipmentObservation,
  shipmentSourceCapture,
  shipmentSourcePackage,
} from "~/server/db/schema";

import {
  extractShopPayloadOrderId,
  findPurchaseForShopOrderViaShipment,
  findPurchasesForEmailViaShipment,
} from "./fulfillment-graph";

const ctx = withTestDb();
const TRACKING = "9400109206094434000015";

it("uses the secondary order number when the primary is blank", () => {
  expect(
    extractShopPayloadOrderId({ merchant_order_id: "  ", order_number: 0 }),
  ).toBe("0");
});

it("uses only period-compatible tracking links and preserves direct captures", async () => {
  const q = getDb(ctx.db);
  const receivedAt = new Date("2025-06-10T18:00:00.000Z");
  const checksum = "e".repeat(64);
  const party = await insert(ctx.db, "ledgerParty", {
    name: "Synthetic parcel owner",
    kind: "member",
    userId: ctx.actor.userId,
  });
  const [seller, storefront] = await Promise.all([
    insert(ctx.db, "vendor", { name: "Synthetic seller" }),
    insert(ctx.db, "vendor", { name: "Synthetic storefront" }),
  ]);
  const purchase = await insert(ctx.db, "purchase", {
    vendorId: seller.id,
    orderId: "SYN-1001",
    purchaserOverrideId: party.id,
  });
  const original = await syntheticRetainedMail(ctx.db, {
    ledgerPartyId: party.id,
    vendorId: seller.id,
    mailboxId: "synthetic-mailbox",
    messageId: "synthetic-parcel-message",
    threadId: "synthetic-parcel-thread",
    sender: "orders@example.test",
    subject: "Synthetic parcel",
    receivedAt,
    rawChecksum: checksum,
    content: { bodyText: "Synthetic parcel", bodyHtml: null, snippet: null },
  });
  const [event] = await q
    .insert(orderMailEvent)
    .values({
      orderMailId: original.id,
      event: "shipped",
      orderId: "SYN-1001",
      sourceKey: "synthetic-parcel-event",
    })
    .returning();
  const [mail] = await q
    .update(email)
    .set({ trackingKeys: [{ number: TRACKING, carrier: null }] })
    .where(eq(email.orderMailId, original.id))
    .returning();
  await q.insert(emailTrackingRef).values({
    emailId: mail!.id,
    normalizedNumber: TRACKING.replaceAll(/[^A-Za-z0-9]/gu, "").toUpperCase(),
    carrier: null,
  });
  await publishEmailLinkDecision(
    ctx.db,
    {
      eventId: event!.id,
      purchaseId: purchase.id,
      decision: "linked",
      evidenceChecksum: checksum,
      decidedByUserId: ctx.actor.userId,
      proposedBy: "agent",
      emailId: mail!.id,
    },
    "automatic",
  );

  // A Shipment known only from one Shop order.
  const order = await insert(ctx.db, "shopOrder", {
    ledgerPartyId: party.id,
    shopOrderId: "synthetic-shop-order",
    source: "email",
    displayName: "Synthetic item",
    rawPayload: {},
  });
  const parcel = await insert(ctx.db, "shipment", {
    name: "Synthetic parcel",
    purpose: "incoming",
  });
  const sourceKey = "shop_order:synthetic-shop-order";
  const [capture] = await q
    .insert(shipmentSourceCapture)
    .values({
      sourceKey,
      checksum,
      shopOrderId: order.id,
      actorUserId: ctx.actor.userId,
      source: {
        kind: "shop_order",
        shopOrderId: parseShortcodeFor("shopOrder", order.shortcode),
        capturedAt: receivedAt.toISOString(),
        trackingNumber: TRACKING,
        carrierName: null,
        content: "{}",
      },
    })
    .returning();
  const [pkg] = await q
    .insert(shipmentSourcePackage)
    .values({ sourceKey, packageKey: "pkg-1", shipmentId: parcel.id })
    .returning();
  const parcelEvent = {
    sourceEventKey: null,
    kind: "in_transit",
    time: { kind: "date", value: "2025-06-10" },
    timeBasis: "stated_event",
    rawStatus: "In transit",
    location: null,
    carrierId: null,
    carrierName: null,
    trackingNumber: TRACKING,
  } as const;
  await q.insert(shipmentObservation).values({
    shipmentId: parcel.id,
    sourceCaptureId: capture!.id,
    sourceKey,
    sourcePackageId: pkg!.id,
    occurrenceKey: "occ-1",
    fingerprint: "fp-syn-parcel",
    event: parcelEvent,
    firstSeenAt: receivedAt,
    lastSeenAt: receivedAt,
  });
  await updateShipmentRowWithIdentity(ctx.db, parcel.id, {
    trackingNumber: TRACKING,
  });

  // The Shop order names another seller, so only the Email can confirm it.
  await q
    .update(shipment)
    .set({ purchaseId: purchase.id })
    .where(eq(shipment.id, parcel.id));
  const shop = {
    id: order.id,
    ledgerPartyId: party.id,
    vendorId: storefront.id,
  };
  expect(await findPurchaseForShopOrderViaShipment(ctx.db, shop)).toBe(
    purchase.id,
  );
  expect(await findPurchasesForEmailViaShipment(ctx.db, mail!.id)).toEqual([
    purchase.id,
  ]);

  await q
    .update(shipmentObservation)
    .set({
      event: { ...parcelEvent, time: { kind: "date", value: "2026-06-10" } },
    })
    .where(eq(shipmentObservation.shipmentId, parcel.id));

  expect(await findPurchaseForShopOrderViaShipment(ctx.db, shop)).toBeNull();
  expect(await findPurchasesForEmailViaShipment(ctx.db, mail!.id)).toEqual([]);

  // A direct capture is evidence even when the email was received outside the number's period.
  await q
    .update(shipmentSourceCapture)
    .set({ emailId: mail!.id })
    .where(eq(shipmentSourceCapture.id, capture!.id));

  expect(await findPurchaseForShopOrderViaShipment(ctx.db, shop)).toBe(
    purchase.id,
  );
  expect(await findPurchasesForEmailViaShipment(ctx.db, mail!.id)).toEqual([
    purchase.id,
  ]);
});
