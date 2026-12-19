import { expect, it } from "vite-plus/test";

import { shopOrderFixture } from "./order.fixtures";
import type { ShopRecord } from "./read";
import { repairShopMatches } from "./repair-matches";

const label = { orderId: "1042", number: "SYNTH-TRACK-1" };
const scope = {
  domains: ["shop.example"],
  shopIds: ["61002"],
  labels: [label],
};

function order(overrides: ShopRecord = {}): ShopRecord {
  return {
    ...shopOrderFixture(),
    order_name: "#1042",
    fulfillment: {
      events: [
        {
          tracking_number: label.number,
          tracking_url: "https://carrier.example/secret",
          type: "shipped",
          status: "in_transit",
          occurred_at: "2026-09-02T18:00:00Z",
        },
        {
          tracking: { number: label.number },
          type: "delivered",
          description: "Synthetic private detail",
        },
        { tracking_number: "SYNTH-TRACK-OTHER", type: "shipped" },
      ],
    },
    ...overrides,
  };
}

it("projects the verified order and only its matching fulfillment events", () => {
  expect(repairShopMatches([order()], scope)).toEqual([
    {
      orderId: "1042",
      shopifyOrderId: "41001",
      placedAt: "2026-09-01T18:00:00Z",
      currency: "USD",
      totalMinor: 1500,
      items: [{ title: "Synthetic notebook", quantity: 2, amountMinor: 1200 }],
      events: [
        {
          trackingNumber: label.number,
          type: "shipped",
          status: "in_transit",
          occurredAt: "2026-09-02T18:00:00Z",
        },
        {
          trackingNumber: label.number,
          type: "delivered",
          status: null,
          occurredAt: null,
        },
      ],
    },
  ]);
});

it("requires Shopify and an exact seller domain or pinned shop ID", () => {
  expect(repairShopMatches([order()], { ...scope, domains: [] })).toHaveLength(
    1,
  );
  expect(
    repairShopMatches([order({ shopify_shop_id: null })], scope),
  ).toHaveLength(1);
  expect(repairShopMatches([order({ source: "shipment" })], scope)).toEqual([]);
  expect(
    repairShopMatches([order({ shopify_shop_id: "61003" })], scope),
  ).toEqual([]);
  expect(
    repairShopMatches(
      [
        order({
          seller: { domain: "sub.shop.example", shopify_shop_id: "61003" },
        }),
      ],
      scope,
    ),
  ).toEqual([]);
  expect(
    repairShopMatches(
      [
        order({
          shopify_shop_id: null,
          seller: { domain: "sub.shop.example" },
        }),
      ],
      scope,
    ),
  ).toEqual([]);
});

it("requires an exact tracking number on a fulfillment event", () => {
  expect(
    repairShopMatches(
      [
        order({
          tracking_number: label.number,
          fulfillment: {
            events: [{ tracking_number: label.number.toLowerCase() }],
          },
        }),
      ],
      scope,
    ),
  ).toEqual([]);
});

it("holds tracking claimed by competing labels, records, or event fields", () => {
  expect(
    repairShopMatches([order()], {
      ...scope,
      labels: [label, { ...label, orderId: "1043" }],
    }),
  ).toEqual([]);
  expect(
    repairShopMatches(
      [order(), order({ shopify_order_id: "41002", totals: [] })],
      scope,
    ),
  ).toEqual([]);
  expect(
    repairShopMatches(
      [
        order({
          fulfillment: {
            events: [
              { tracking_number: label.number, tracking: { number: "OTHER" } },
              { tracking_number: label.number },
            ],
          },
        }),
      ],
      scope,
    ),
  ).toEqual([]);
});

it("holds a record with a conflicting printed order number", () => {
  expect(repairShopMatches([order({ order_name: "#1043" })], scope)).toEqual(
    [],
  );
  expect(repairShopMatches([order({ order_number: 1043 })], scope)).toEqual([]);
});

it("keeps missing item amounts nullable and bounds optional event fields", () => {
  const matches = repairShopMatches(
    [
      order({
        line_items: [
          { item: { title: "Synthetic notebook" }, quantity: { total: 2 } },
        ],
        fulfillment: {
          events: [
            {
              tracking_number: label.number,
              type: "https://carrier.example/secret",
              status: "x".repeat(65),
              occurred_at: "arbitrary text",
            },
          ],
        },
      }),
    ],
    scope,
  );
  expect(matches[0]?.items).toEqual([
    { title: "Synthetic notebook", quantity: 2, amountMinor: null },
  ]);
  expect(matches[0]?.events).toEqual([
    {
      trackingNumber: label.number,
      type: "unknown",
      status: null,
      occurredAt: null,
    },
  ]);
});
