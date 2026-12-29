import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { email as emailTable, emailTrackingRef } from "~/server/db/schema";

import {
  findPurchaseForShopOrderViaEmails,
  loadEmailsByShopOrderIds,
  loadShopOrdersByEmailIds,
} from "./shop-order-emails";

const USPS = "9400109206094434000015";
const ROUTED = `42094110${USPS}`;
const ROUTED_ZIP4 = `420941101234${USPS}`;

describe("Shop order matching through an Email", () => {
  const ctx = withTestDb();

  async function world(input: {
    emailNumber: string;
    emailOrderKey: string;
    purchaseOrderId: string;
    receivedAt?: Date | null;
  }) {
    const party = await insert(ctx.db, "ledgerParty", {
      name: "Synthetic Shop member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const vendor = await insert(ctx.db, "vendor", { name: "Synthetic seller" });
    const purchase = await insert(ctx.db, "purchase", {
      vendorId: vendor.id,
      orderId: input.purchaseOrderId,
      purchaserOverrideId: party.id,
    });
    const email = await insert(ctx.db, "email", {
      ledgerPartyId: party.id,
      mailboxId: "synthetic-mailbox",
      messageId: "synthetic-parcel-message",
      checksum: "a".repeat(64),
      classificationVersion: "synthetic",
      status: "unsettled",
      sender: "orders@seller.example",
      subject: "Synthetic parcel",
      receivedAt:
        input.receivedAt === undefined
          ? new Date("2026-06-10T18:00:00Z")
          : input.receivedAt,
      orderKeys: [input.emailOrderKey],
      mailKeysChecksum: "a".repeat(64),
      trackingKeys: [{ number: input.emailNumber, carrier: null }],
    });
    await getDb(ctx.db)
      .insert(emailTrackingRef)
      .values({
        emailId: email.id,
        normalizedNumber: input.emailNumber
          .replaceAll(/[^A-Za-z0-9]/gu, "")
          .toUpperCase(),
      });
    return { party, vendor, purchase, email };
  }

  it.each(["tracking", "subject"])(
    "requires a current order key after matching an Email by %s",
    async (matchBy) => {
      const f = await world({
        emailNumber: USPS,
        emailOrderKey: "SYN-1001",
        purchaseOrderId: "SYN-1001",
      });
      const indexChecksum = (mailKeysChecksum: string) =>
        getDb(ctx.db)
          .update(emailTable)
          .set({ mailKeysChecksum })
          .where(eq(emailTable.id, f.email.id));
      const resolve = () =>
        findPurchaseForShopOrderViaEmails(ctx.db, {
          ledgerPartyId: f.party.id,
          vendorId: f.vendor.id,
          source: "email",
          displayName: "Synthetic parcel",
          sellerName: null,
          sellerDomain: "seller.example",
          placedAt: matchBy === "subject" ? f.email.receivedAt : null,
          rawPayload:
            matchBy === "tracking"
              ? { fulfillment: { events: [{ tracking_number: USPS }] } }
              : {},
        });
      await indexChecksum("b".repeat(64));
      expect(await resolve()).toBeNull();
      await indexChecksum(f.email.checksum);
      expect(await resolve()).toBe(f.purchase.id);
    },
  );

  // The last column is whether the pair already matched before the USPS
  // routing prefix was ignored; every such pair must keep matching.
  it.each([
    { shop: USPS, email: USPS, matches: true, before: true },
    {
      shop: "9400-1092-0609-4434-0000-15",
      email: USPS,
      matches: true,
      before: true,
    },
    { shop: ROUTED, email: ROUTED, matches: true, before: true },
    { shop: ROUTED, email: USPS, matches: true, before: false },
    { shop: USPS, email: ROUTED, matches: true, before: false },
    { shop: ROUTED_ZIP4, email: ROUTED, matches: true, before: false },
    {
      shop: "1z-999-aa1-01-2345-6784",
      email: "1Z999AA10123456784",
      matches: true,
      before: true,
    },
    { shop: "420941101234", email: "1234", matches: false, before: false },
    {
      shop: USPS,
      email: "9400109206094434000022",
      matches: false,
      before: false,
    },
  ])("compares Shop $shop with Email $email: $matches", async (pair) => {
    const f = await world({
      emailNumber: pair.email,
      emailOrderKey: "SYN-1001",
      purchaseOrderId: "SYN-1001",
    });
    const rawPayload = {
      fulfillment: { events: [{ tracking_number: pair.shop }] },
    };
    const found = await findPurchaseForShopOrderViaEmails(ctx.db, {
      ledgerPartyId: f.party.id,
      vendorId: f.vendor.id,
      source: "email",
      displayName: "Synthetic item",
      sellerName: null,
      sellerDomain: null,
      placedAt: null,
      rawPayload,
    });
    expect(found).toBe(pair.matches ? f.purchase.id : null);

    // The same rule fills the pills on both records.
    const order = await insert(ctx.db, "shopOrder", {
      ledgerPartyId: f.party.id,
      shopOrderId: "synthetic-shop-order",
      source: "email",
      displayName: "Synthetic item",
      rawPayload,
    });
    const emails = await loadEmailsByShopOrderIds(ctx.db, [order.id]);
    const orders = await loadShopOrdersByEmailIds(ctx.db, [f.email.id]);
    expect(emails.get(order.id)).toHaveLength(pair.matches ? 1 : 0);
    expect(orders.get(f.email.id)).toHaveLength(pair.matches ? 1 : 0);
  });

  it.each([null, new Date("2026-07-01T12:00:00Z")])(
    "matches a tracking Email with receivedAt %s independently of content dates",
    async (receivedAt) => {
      const f = await world({
        emailNumber: ROUTED,
        emailOrderKey: "SYN-1001",
        purchaseOrderId: "SYN-1001",
        receivedAt,
      });
      const order = await insert(ctx.db, "shopOrder", {
        ledgerPartyId: f.party.id,
        shopOrderId: "synthetic-tracked-order",
        source: "shopify",
        displayName: "Synthetic tracked order",
        placedAt: new Date("2026-06-01T12:00:00Z"),
        rawPayload: { fulfillment: { events: [{ tracking_number: USPS }] } },
      });
      expect(
        (await loadShopOrdersByEmailIds(ctx.db, [f.email.id])).get(f.email.id),
      ).toEqual([{ id: order.shortcode, name: "Synthetic tracked order" }]);
    },
  );

  it.each([
    { stored: "#syn-1001", printed: "SYN-1001", matches: true },
    { stored: "Order #SYN-1001", printed: "SYN-1001", matches: true },
    { stored: "SYN1001", printed: "SYN-1001", matches: false },
    { stored: "SYN-100-2", printed: "SYN-1002", matches: false },
    { stored: "SYN-1001-2", printed: "SYN-1001", matches: false },
    { stored: "Order #", printed: "Order #", matches: false },
  ])(
    "compares Purchase order $stored with Email order $printed: $matches",
    async ({ stored, printed, matches }) => {
      const f = await world({
        emailNumber: USPS,
        emailOrderKey: printed,
        purchaseOrderId: stored,
      });
      expect(
        await findPurchaseForShopOrderViaEmails(ctx.db, {
          ledgerPartyId: f.party.id,
          vendorId: f.vendor.id,
          source: "email",
          displayName: "Synthetic item",
          sellerName: null,
          sellerDomain: null,
          placedAt: null,
          rawPayload: { fulfillment: { events: [{ tracking_number: USPS }] } },
        }),
      ).toBe(matches ? f.purchase.id : null);
    },
  );
});
