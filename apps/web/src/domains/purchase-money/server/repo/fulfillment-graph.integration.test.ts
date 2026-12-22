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
  orderMailEvent,
  shipment,
  shipmentObservation,
  shipmentSourceCapture,
  shipmentSourcePackage,
} from "~/server/db/schema";

import {
  findPurchaseForShopOrderViaShipment,
  resolveShipmentPurchaseFromSources,
} from "./fulfillment-graph";

const ctx = withTestDb();

const USPS = "9400109206094434000015";
const ROUTED = `42094110${USPS}`;

it.each([
  { shipment: USPS, email: "9400-1092-0609-4434-0000-15", matches: true },
  { shipment: ROUTED, email: ROUTED, matches: true },
  { shipment: ROUTED, email: USPS, matches: true },
  { shipment: USPS, email: `420 94110 ${USPS}`, matches: true },
  { shipment: USPS, email: "9400109206094434000022", matches: false },
])(
  "confirms Shipment $shipment by Email number $email: $matches",
  async (pair) => {
    const q = getDb(ctx.db);
    const receivedAt = new Date();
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
      .set({ trackingKeys: [{ number: pair.email, carrier: null }] })
      .where(eq(email.orderMailId, original.id))
      .returning();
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
          trackingNumber: pair.shipment,
          carrierName: null,
          content: "{}",
        },
      })
      .returning();
    const [pkg] = await q
      .insert(shipmentSourcePackage)
      .values({ sourceKey, packageKey: "pkg-1", shipmentId: parcel.id })
      .returning();
    await q.insert(shipmentObservation).values({
      shipmentId: parcel.id,
      sourceCaptureId: capture!.id,
      sourceKey,
      sourcePackageId: pkg!.id,
      occurrenceKey: "occ-1",
      fingerprint: "fp-syn-parcel",
      event: {
        sourceEventKey: null,
        kind: "in_transit",
        time: { kind: "date", value: receivedAt.toISOString().slice(0, 10) },
        timeBasis: "stated_event",
        rawStatus: "In transit",
        location: null,
        carrierId: null,
        carrierName: null,
        trackingNumber: pair.shipment,
      },
      firstSeenAt: receivedAt,
      lastSeenAt: receivedAt,
    });
    await updateShipmentRowWithIdentity(ctx.db, parcel.id, {
      trackingNumber: pair.shipment,
    });

    // The Shipment has no Purchase yet, so its number finds the Email's.
    expect(await resolveShipmentPurchaseFromSources(ctx.db, parcel.id)).toEqual(
      pair.matches ? { purchaseId: purchase.id, orderId: null } : null,
    );

    // The Shop order names another seller, so only the Email can confirm it.
    await q
      .update(shipment)
      .set({ purchaseId: purchase.id })
      .where(eq(shipment.id, parcel.id));
    expect(
      await findPurchaseForShopOrderViaShipment(ctx.db, {
        id: order.id,
        ledgerPartyId: party.id,
        vendorId: storefront.id,
      }),
    ).toBe(pair.matches ? purchase.id : null);
  },
);
