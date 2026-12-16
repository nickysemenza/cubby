import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { expect, it } from "vite-plus/test";

import { mapShopOrder } from "./order";
import { shopOrderFixture } from "./order.fixtures";
import { shopShipmentCaptures } from "./shipments";

it.each([1000, 1200, 1500])(
  "balances the original item quantities against %i minor units",
  async (total) => {
    const raw = shopOrderFixture(total);
    const { row, candidate } = await mapShopOrder(raw);
    expect(row.lineSum).toBe(1200n);
    expect(row.orderStatusToken).toBe("example-token");
    expect(row.financialChecksum).toMatch(/^[a-f0-9]{64}$/u);
    expect(JSON.stringify([row.rawPayload, candidate])).not.toContain(
      "synthetic-secret",
    );
    expect(row.rawPayload.nested).toEqual([{ href: "/path?one=1#keep" }]);
    expect(candidate?.orderId).toBeNull();
    expect(candidate?.lines[0]).toMatchObject({
      amount: 12,
      quantity: 2,
      sku: raw.line_items[0]!.item.id,
      imageUrl: "https://cdn.shopify.com/synthetic.png",
    });
    expect(candidate?.lines.slice(1)).toEqual(
      total === 1200
        ? []
        : [
            {
              title: "Other adjustment",
              amount: (total - 1200) / 100,
              lineKind: "other_adjustment",
            },
          ],
    );
    expect(candidate?.payments).toEqual([
      {
        amount: total / 100,
        tender: "unknown",
        chargedAt: new Date(raw.placed_at).toISOString(),
      },
    ]);
    const status = await mapShopOrder({
      ...raw,
      delivery_status: "delivered",
      fulfillment: { events: ["delivery"] },
      permalink_url: "https://shop.example/orders/example-token?key=refreshed",
    });
    expect(status.row.financialChecksum).toBe(row.financialChecksum);
  },
);
it("keeps email, unknown-currency, and standalone shipments out of booking", async () => {
  const raw = shopOrderFixture();
  expect(
    (await mapShopOrder({ ...raw, source: "email" })).candidate,
  ).toBeNull();
  expect(
    (await mapShopOrder({ ...raw, currency: "XXX" })).candidate,
  ).toBeNull();
  expect(
    await mapShopOrder(
      {
        id: "synthetic-shipment",
        status: "DELIVERED",
        delivery_status: "IN_TRANSIT",
        payment_status: "PAID",
      },
      true,
    ),
  ).toMatchObject({
    candidate: null,
    row: {
      source: "shipment",
      status: "delivered",
      deliveryStatus: "in_transit",
      paymentStatus: "paid",
      financialChecksum: null,
    },
  });
});

it("reads a standalone shipment's status as its delivery status", async () => {
  const shipment = { id: "synthetic-shipment", status: " Out_For_Delivery " };
  expect((await mapShopOrder(shipment, true)).row).toMatchObject({
    source: "shipment",
    status: "out_for_delivery",
    deliveryStatus: "out_for_delivery",
  });
  // An order's status never stands in for its delivery status.
  const { row } = await mapShopOrder({
    ...shopOrderFixture(),
    status: "CONFIRMED",
    delivery_status: null,
  });
  expect(row).toMatchObject({ status: "confirmed", deliveryStatus: null });
});

it.each([
  ["JPY", 1500],
  ["KWD", 1.5],
] as const)(
  "uses the currency's original minor units for %s",
  async (currency, amount) => {
    const { candidate, row } = await mapShopOrder({
      ...shopOrderFixture(),
      currency,
    });
    expect(candidate?.printedGrandTotal).toBe(amount);
    expect(row.total).toBe(1500n);
  },
);

it("keeps each tracked package and dates an undated snapshot by receipt in Los Angeles", async () => {
  const { row } = await mapShopOrder({
    id: "example-order",
    source: "email",
    fulfillment: {
      events: [
        {
          tracking_number: "EXAMPLE-ONE",
          carrier: "Synthetic carrier",
          type: "label_created",
          description: "/track?ref=1&amp;key=example-secret",
        },
        {
          tracking_number: "EXAMPLE-TWO",
          status: "IN_TRANSIT",
          occurred_at: "2025-03-01",
        },
        {
          tracking_number: "EXAMPLE-THREE",
          type: "delivered",
          status: "DELIVERED",
          occurred_at: "2025-02-14T19:36:12",
        },
        { type: "unknown" },
      ],
    },
  });
  const captures = shopShipmentCaptures(
    row.rawPayload,
    new Date("2025-03-03T04:00:00Z"),
    parseShortcodeFor("shopOrder", "SHO-2ABC"),
  );
  expect(
    captures.map((capture) => capture.shipments[0]?.observations[0]),
  ).toMatchObject([
    {
      kind: "label_created",
      trackingNumber: "EXAMPLE-ONE",
      time: { kind: "date", value: "2025-03-02" },
      timeBasis: "notification_received",
    },
    {
      kind: "in_transit",
      trackingNumber: "EXAMPLE-TWO",
      time: { kind: "date", value: "2025-03-01" },
      timeBasis: "stated_event",
    },
    {
      kind: "delivered",
      trackingNumber: "EXAMPLE-THREE",
      time: { kind: "local", value: "2025-02-14T19:36:12", timezone: null },
      timeBasis: "stated_event",
    },
  ]);
  expect(JSON.stringify(captures)).not.toContain("example-secret");
});
