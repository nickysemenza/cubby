import { describe, expect, it } from "vite-plus/test";

import {
  emailMatchesShopOrderContent,
  extractShopTrackingNumbers,
  normalizeTrackingNumber,
} from "./shop-order-emails";

describe("shop-order-emails matching helpers", () => {
  it("normalizes and deduplicates fulfillment tracking numbers", () => {
    expect(normalizeTrackingNumber("1z-999 aa1 0123 4567 84")).toBe(
      "1Z999AA10123456784",
    );
    expect(
      extractShopTrackingNumbers({
        fulfillment: {
          events: [
            { tracking_number: "9400-1092-0609-4434" },
            { tracking_number: "9400109206094434" },
            { tracking_number: "short" },
            { tracking_number: null },
          ],
        },
      }),
    ).toEqual(["9400109206094434"]);
  });

  it("matches native Shopify order confirmation emails while rejecting marketing promos", () => {
    const order = {
      source: "shopify",
      displayName: "Synthetic Cast Iron Skillet",
      sellerName: "Example Cookware",
      sellerDomain: "checkout.examplecookware.test",
      placedAt: new Date("2026-06-10T18:00:00Z"),
    };

    expect(
      emailMatchesShopOrderContent(order, {
        sender: "Example Cookware <orders@examplecookware.test>",
        subject: "Order #42001 confirmed",
        receivedAt: new Date("2026-06-10T18:02:30Z"),
        classification: "related",
        orderKeys: ["42001"],
      }),
    ).toBe(true);

    expect(
      emailMatchesShopOrderContent(order, {
        sender: "Example Cookware <hello@examplecookware.test>",
        subject: "Before Your Order Ships - Weekend Offers",
        receivedAt: new Date("2026-06-10T18:05:00Z"),
        classification: null,
        orderKeys: [],
      }),
    ).toBe(false);

    expect(
      emailMatchesShopOrderContent(order, {
        sender: "Example Cookware <hello@examplecookware.test>",
        subject: "Welcome! Claim your discount",
        receivedAt: new Date("2026-06-10T18:00:20Z"),
        classification: "unrelated",
        orderKeys: [],
      }),
    ).toBe(false);
  });

  it("matches Shop email leads by seller and distinctive item-title subject prefix", () => {
    const order = {
      source: "email",
      displayName: "Synthetic Ceramic Pour-Over Kettle...",
      sellerName: "ExampleMart",
      sellerDomain: null,
      placedAt: new Date("2026-06-10T12:00:00Z"),
    };

    expect(
      emailMatchesShopOrderContent(order, {
        sender: '"ExampleMart.com" <shipment-tracking@examplemart.test>',
        subject: 'Shipped: "Synthetic Ceramic Pour-Over..."',
        receivedAt: new Date("2026-06-11T15:00:00Z"),
        classification: "related",
        orderKeys: ["111-2222222-3333333"],
      }),
    ).toBe(true);

    expect(
      emailMatchesShopOrderContent(
        { ...order, displayName: "Items ordered on Monday, Jun 10" },
        {
          sender: '"ExampleMart.com" <auto-confirm@examplemart.test>',
          subject: "Items ordered on Monday, Jun 10",
          receivedAt: new Date("2026-06-11T15:00:00Z"),
          classification: "related",
          orderKeys: [],
        },
      ),
    ).toBe(false);

    // Adjacent email-source orders from the same merchant 10 minutes apart must not cross-match
    expect(
      emailMatchesShopOrderContent(order, {
        sender: '"ExampleMart.com" <auto-confirm@examplemart.test>',
        subject: 'Ordered: "Completely Different Item..."',
        receivedAt: new Date("2026-06-10T12:10:00Z"),
        classification: "related",
        orderKeys: ["111-9999999-8888888"],
      }),
    ).toBe(false);
  });
});
