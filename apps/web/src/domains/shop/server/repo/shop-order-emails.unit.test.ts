import { testEntityId } from "@cubby/schemas/testing";
import { describe, expect, it } from "vite-plus/test";

import {
  emailMatchesShopOrderContent,
  extractShopTrackingNumbers,
  shopOrderContentMatchWindows,
} from "./shop-order-emails";

describe("shop-order-emails matching helpers", () => {
  it("normalizes and deduplicates fulfillment tracking numbers", () => {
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

  it.each([
    [true, "its own address", "orders@mail.examplecookware.test", undefined],
    [
      false,
      "another address that only names it",
      "Example Cookware <hello@forged.test>",
      undefined,
    ],
    [
      false,
      "another address that names its address",
      '"orders@examplecookware.test" <hello@forged.test>',
      undefined,
    ],
    [
      false,
      "a mailbox anyone can name after it",
      "Example Cookware <examplecookware@gmail.com>",
      undefined,
    ],
    [
      true,
      "a shared mail service under its name",
      "Example Cookware <store+1@t.shopifyemail.com>",
      undefined,
    ],
    [
      false,
      "a shared mail service under another name",
      "Another Shop <store+1@t.shopifyemail.com>",
      undefined,
    ],
    [
      false,
      "another shop under the same country ending",
      "orders@forged.co.uk",
      "shop.potterywheel.co.uk",
    ],
  ])(
    "answers %s for a confirmation from %s",
    (matches, _what, sender, sellerDomain = "examplecookware.test") => {
      expect(
        emailMatchesShopOrderContent(
          {
            source: "shopify",
            displayName: "Synthetic Cast Iron Skillet",
            sellerName: "Example Cookware",
            sellerDomain,
            placedAt: new Date("2026-06-10T18:00:00Z"),
          },
          {
            sender,
            subject: "Order #42001 confirmed",
            receivedAt: new Date("2026-06-10T18:02:30Z"),
            classification: "related",
            orderKeys: ["42001"],
          },
        ),
      ).toBe(matches);
    },
  );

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

describe("shop order content-match windows", () => {
  // A synthetic page spanning ~4 months for two members, with mail every
  // 30 minutes plus messages right at each order's window edges.
  const parties = [
    testEntityId("ledgerParty", "member-a"),
    testEntityId("ledgerParty", "member-b"),
  ];
  const start = Date.parse("2026-03-01T00:00:00Z");
  const HOUR = 3_600_000;
  const DAY = 24 * HOUR;
  const orders = Array.from({ length: 40 }, (_, i) => ({
    ledgerPartyId: parties[i % 2]!,
    source: i % 5 === 4 ? "email" : i % 7 === 6 ? "shipment" : "shopify",
    displayName: `Synthetic Order Title ${i}`,
    sellerName: "Example Cookware",
    sellerDomain: "examplecookware.test",
    placedAt: i === 13 ? null : new Date(start + i * 3 * DAY + (i % 3) * HOUR),
  }));
  const edgeOffsets = [-5 * 60_000, 30 * 60_000, -2 * DAY, 5 * DAY, 60_000];
  const interval = HOUR / 2;
  const emails = [
    ...Array.from({ length: (130 * DAY) / interval }, (_, k) => k * interval),
    ...orders.flatMap((order) =>
      order.placedAt
        ? edgeOffsets.flatMap((offset) => [
            order.placedAt!.getTime() - start + offset,
            order.placedAt!.getTime() - start + offset + (offset < 0 ? -1 : 1),
          ])
        : [],
    ),
  ].flatMap((at, k) =>
    parties.map((ledgerPartyId) => ({
      ledgerPartyId,
      sender: "Example Cookware <orders@examplecookware.test>",
      subject: k % 2 ? "Order confirmed" : "synthetic order title 1 shipped",
      receivedAt: new Date(start + at),
      classification: k % 3 ? null : "related",
      orderKeys: null,
    })),
  );

  it("keeps every content match the page-wide range found", () => {
    const placed = orders.flatMap((o) =>
      o.placedAt ? [o.placedAt.getTime()] : [],
    );
    const pageFrom = Math.min(...placed) - 2 * DAY;
    const pageTo = Math.max(...placed) + 5 * DAY;
    const windows = shopOrderContentMatchWindows(orders);
    const inWindows = emails.filter((email) =>
      windows.some(
        (w) =>
          w.ledgerPartyId === email.ledgerPartyId &&
          email.receivedAt >= w.from &&
          email.receivedAt <= w.to,
      ),
    );
    const inPage = emails.filter(
      (email) =>
        email.receivedAt.getTime() >= pageFrom &&
        email.receivedAt.getTime() <= pageTo,
    );
    const matches = (pool: typeof emails) =>
      orders.map((order) =>
        pool
          .filter(
            (email) =>
              email.ledgerPartyId === order.ledgerPartyId &&
              emailMatchesShopOrderContent(order, email),
          )
          .map((email) => email.receivedAt.toISOString()),
      );

    expect(matches(inWindows)).toEqual(matches(inPage));
    expect(matches(inPage).flat().length).toBeGreaterThan(0);
    expect(inWindows.length).toBeLessThan(inPage.length / 4);
    // Windows are disjoint per member, so the read returns no duplicates.
    const overlapping = parties.flatMap((party) => {
      const mine = windows.filter((w) => w.ledgerPartyId === party);
      return mine.slice(1).filter((w, i) => w.from <= mine[i]!.to);
    });
    expect(overlapping).toEqual([]);
  });
});
