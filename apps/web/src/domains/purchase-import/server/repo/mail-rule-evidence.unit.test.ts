import { describe, expect, it } from "vite-plus/test";

import {
  extractMailKeys,
  needsAmazonOrderKeyRefresh,
} from "./mail-rule-evidence";

// Every order identifier and URL here is synthetic.
describe("extractMailKeys Amazon Order Details extraction", () => {
  it("extracts 3-7-7 order numbers printed after 'Order Details:' on Amazon or WFM mail", () => {
    const keys = extractMailKeys({
      sender: '"Amazon.com" <order-update@amazon.com>',
      subject: "Your Whole Foods Market order has been received",
      text: "Order Details: 111-0000001-0000001\nTake care, Whole Foods Market",
      links: [],
    });
    expect(keys.orderKeys).toContain("111-0000001-0000001");

    // Non-Amazon senders must not trigger the Amazon-specific text extractor.
    const nonAmazon = extractMailKeys({
      sender: "orders@example.test",
      subject: "Your order has been received",
      text: "Order Details: 111-0000001-0000001",
      links: [],
    });
    expect(nonAmazon.orderKeys).not.toContain("111-0000001-0000001");
  });

  it("extracts orderID from direct and wrapped Amazon grocery detail links", () => {
    const direct =
      "https://www.amazon.com/uff/your-account/order-details?orderID=111-0000002-0000002";
    const wrapped = `https://www.amazon.com/gp/r.html?U=${encodeURIComponent(
      "https://www.amazon.com/fopo/order-details?orderID=111-0000003-0000003",
    )}`;
    const keys = extractMailKeys({
      subject: "Your Whole Foods Market order has been delivered",
      text: "View your order online.",
      links: [direct, wrapped],
    });
    expect(keys.orderKeys).toEqual(
      expect.arrayContaining(["111-0000002-0000002", "111-0000003-0000003"]),
    );
  });

  it("ignores non-Amazon detail URLs and non-3-7-7 tokens", () => {
    const keys = extractMailKeys({
      subject: "Delivery update",
      text: "Order Details: 12345",
      links: [
        "https://shop.example/uff/your-account/order-details?orderID=111-0000004-0000004",
      ],
    });
    expect(keys.orderKeys).not.toContain("111-0000004-0000004");
    expect(keys.orderKeys).not.toContain("12345");
  });

  it("flags previously cached empty Amazon/WFM orderKeys for one-time refresh", () => {
    const baseSignals = {
      version: 1 as const,
      parcels: [],
      orders: [],
      carrierFeed: null,
      letterOnly: false,
      trackingLinks: [],
      trackingIndexVersion: 2 as const,
    };
    expect(
      needsAmazonOrderKeyRefresh({
        sender: '"Amazon.com" <order-update@amazon.com>',
        subject: "Delivery update",
        orderKeys: [],
        structuredSignals: baseSignals,
      }),
    ).toBe(true);
    expect(
      needsAmazonOrderKeyRefresh({
        sender: "notices@other.example",
        subject: "Your Whole Foods Market order has been delivered",
        orderKeys: [],
        structuredSignals: baseSignals,
      }),
    ).toBe(true);
    expect(
      needsAmazonOrderKeyRefresh({
        sender: '"Amazon.com" <order-update@amazon.com>',
        subject: "Delivery update",
        orderKeys: [],
        structuredSignals: { ...baseSignals, amazonOrderKeyVersion: 1 },
      }),
    ).toBe(false);
    expect(
      needsAmazonOrderKeyRefresh({
        sender: '"Amazon.com" <order-update@amazon.com>',
        subject: "Delivery update",
        orderKeys: ["111-0000001-0000001"],
        structuredSignals: baseSignals,
      }),
    ).toBe(false);
  });

  it("ignores Reference ID message footer tokens while keeping real references", () => {
    const keys = extractMailKeys({
      subject: "Order update",
      text: "Order reference: A-100\nReference ID: [#0a1b2c3d4e5f60718293a4b5c6d7e8f9#]",
      links: [],
    });
    expect(keys.orderKeys).toEqual(["A-100"]);
  });
});
