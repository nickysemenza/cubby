import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import {
  normalizeShopDeliveryStatus,
  shopDeliveryStatusLabel,
  shopDeliveryStatusTone,
} from "@cubby/schemas/shop-fields";
import { expect, it } from "vite-plus/test";

import { shopLineExpenses, shopFulfillmentLinks } from "../../variant";
import {
  mapShopOrder,
  rawShopRecordIdentity,
  shopOrderAgreesWithReceipt,
  tryMapSourceOnlyShopOrder,
} from "./order";
import { shopOrderFixture } from "./order.fixtures";
import { scrubRecord, scrubShopOrderPayload, scrubText } from "./scrub";
import { shopShipmentCaptures } from "./shipments";

it.each([
  ["one agreeing total", [null, 1500], 1500n, true],
  ["one different total", [3800, null], 3800n, false],
  ["two conflicting totals", [1500, null, 3800], null, false],
  ["a repeated agreeing total", [1500, null, 1500], 1500n, true],
  ["no usable total", [null], null, true],
] as const)(
  "checks a partial Shop order with %s beside a malformed row",
  async (_, amounts, projected, agrees) => {
    const raw = shopOrderFixture();
    const { candidate } = await mapShopOrder(raw);
    const partial = {
      ...raw,
      totals: [
        { type: "subtotal", amount: 1200 },
        ...amounts.map((amount) => ({ type: "total", amount })),
      ],
    };
    await expect(mapShopOrder(partial)).rejects.toThrow(/"totals"/u);
    const mapped = tryMapSourceOnlyShopOrder(partial);
    expect.soft(mapped).toMatchObject({
      row: { total: projected, financialChecksum: null },
      candidate: null,
    });
    const stored = { ...mapped!.row, total: null };
    expect(shopOrderAgreesWithReceipt(stored, candidate!, undefined)).toBe(
      agrees,
    );
  },
);

it.each([
  ["a matching explicit total without a unit price", [1200], true],
  ["a conflicting explicit total without a unit price", [3800], false],
  ["a malformed sibling beside a conflicting total", [null, 3800], false],
  ["a malformed sibling beside a matching total", [1200, null], true],
  ["two conflicting explicit totals", [1200, 3800], false],
  ["an explicit total that overrides the unit price", [1200], true, 1900],
  [
    "a conflicting total despite a matching unit price",
    [null, 3800],
    false,
    600,
  ],
  ["a unit price with no valid explicit total", [null], false, 1900],
  ["a conflicting unit price with no totals field", undefined, false, 1900],
] as const)(
  "compares retained Shop item evidence with %s",
  async (_, amounts, agrees, price?: number) => {
    const raw = shopOrderFixture();
    const { row, candidate } = await mapShopOrder(raw);
    const { item, quantity } = raw.line_items[0]!;
    const line = {
      item: { title: item.title, price },
      quantity,
      ...(amounts && {
        totals: amounts.map((amount) => ({ type: "total", amount })),
      }),
    };
    expect(
      shopOrderAgreesWithReceipt(
        { ...row, rawPayload: { ...raw, line_items: [line] } },
        candidate!,
        undefined,
      ),
    ).toBe(agrees);
  },
);

it.each([
  ["a matching explicit total", [1200], true],
  ["a contradictory explicit total", [3800], false],
  ["multiple conflicting explicit totals", [1200, 3800], false],
] as const)(
  "checks a retained Shop item with %s and no quantity",
  async (_, amounts, agrees) => {
    const raw = shopOrderFixture();
    const { candidate } = await mapShopOrder(raw);
    const partial = {
      ...raw,
      line_items: [
        {
          item: { title: raw.line_items[0]!.item.title },
          totals: amounts.map((amount) => ({ type: "total", amount })),
        },
      ],
    };
    const mapped = tryMapSourceOnlyShopOrder(partial);
    expect(mapped?.candidate).toBeNull();
    expect(shopOrderAgreesWithReceipt(mapped!.row, candidate!, undefined)).toBe(
      agrees,
    );
  },
);

it("checks contradictory explicit totals even when Shop maps the whole payload", async () => {
  const raw = shopOrderFixture();
  const { candidate } = await mapShopOrder(raw);
  raw.line_items[0]!.totals.push({ type: "total", amount: 3800 });
  const mapped = await mapShopOrder(raw);
  expect(mapped.candidate).not.toBeNull();
  expect(
    shopOrderAgreesWithReceipt(mapped.row, candidate!, mapped.candidate!),
  ).toBe(false);
});

it.each([
  [{ item: null, totals: [{ type: "total", amount: 3800 }] }, false],
  [
    {
      item: { title: 42 },
      quantity: { total: 1 },
      totals: [{ type: "total", amount: 1200 }],
    },
    false,
  ],
  [{ item: { title: 42, price: 600 }, quantity: { total: 2 } }, true],
  [{ item: { title: 42, price: 1900 }, quantity: { total: 2 } }, false],
  [{ item: { price: 1900 }, quantity: { total: "2" } }, true],
  [
    {
      item: { price: 1900 },
      quantity: { total: "2" },
      totals: [{ type: "total", amount: 3800 }],
    },
    false,
  ],
  [
    {
      item: { title: "Other synthetic item" },
      totals: [{ type: "total", amount: 1200 }],
    },
    false,
  ],
] as const)(
  "checks the independent fields retained in %j",
  async (line, agrees) => {
    const raw = shopOrderFixture();
    const { row, candidate } = await mapShopOrder(raw);
    expect(
      shopOrderAgreesWithReceipt(
        { ...row, rawPayload: { ...raw, line_items: [line] } },
        candidate!,
        undefined,
      ),
    ).toBe(agrees);
  },
);

it("matches partial Shop lines to distinct compatible receipt items", async () => {
  const raw = shopOrderFixture(2400);
  const exact = raw.line_items[0]!;
  const { row, candidate } = await mapShopOrder({
    ...raw,
    line_items: [exact, { ...exact, quantity: { total: 1 } }],
  });
  const partial = { item: { title: exact.item.title }, totals: exact.totals };
  const agrees = (line_items: unknown[]) =>
    shopOrderAgreesWithReceipt(
      { ...row, rawPayload: { ...raw, line_items } },
      candidate!,
      undefined,
    );
  expect(agrees([partial, exact])).toBe(true);
  expect(agrees([partial, partial])).toBe(true);
  expect(agrees([partial, partial, exact])).toBe(false);
  expect(agrees([exact, exact])).toBe(false);
});

it.each(["Partially Refunded", "partially-refunded", "partially_refunded"])(
  "refuses the reversal status %s in the retained Shop payload",
  async (payment_status) => {
    const { row, candidate } = await mapShopOrder(shopOrderFixture());
    expect(
      shopOrderAgreesWithReceipt(
        { ...row, rawPayload: { payment_status } },
        candidate!,
        candidate!,
      ),
    ).toBe(false);
  },
);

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
  expect(row).toMatchObject({ status: "pending", deliveryStatus: null });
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

it("uses the same variant in an order, its replay key and its Expense display", async () => {
  const raw = shopOrderFixture(),
    line = raw.line_items[0]!;
  const variant = line.item.id;
  expect(
    (
      await mapShopOrder({
        ...raw,
        line_items: [{ ...line, id: "", variant_id: "" }],
      })
    ).candidate?.lines[0]?.sku,
  ).toBe(variant);
  const alternate = {
    ...line,
    item: { ...line.item, id: "gid://shopify/Product/42" },
    variant_id: variant,
  };
  const mapped = await mapShopOrder({ ...raw, line_items: [alternate] });
  expect(mapped.candidate?.lines[0]?.sku).toBe(variant);
  expect(mapped.row.financialChecksum).toBe(
    (await mapShopOrder(raw)).row.financialChecksum,
  );
  const conflict = { ...line, variant_id: variant + "3" };
  expect(
    (await mapShopOrder({ ...raw, line_items: [conflict] })).candidate,
  ).toBeNull();
  const products = new Map([[variant, { productId: "correct" }]]);
  const wrong = { name: line.item.title, productId: "wrong" };
  const right = { name: "Renamed expense", productId: "correct" };
  expect(shopLineExpenses([alternate], products, [wrong, right])).toEqual([
    right,
  ]);
  expect(shopLineExpenses([line, line], products, [right])).toEqual([
    null,
    null,
  ]);
  expect(shopLineExpenses([line], products, [right, { ...right }])).toEqual([
    null,
  ]);
  expect(shopLineExpenses([conflict], products, [wrong])).toEqual([null]);
  expect(
    shopLineExpenses([line], new Map(), [wrong], new Set([variant])),
  ).toEqual([null]);
  const unbound = { name: line.item.title, productId: null };
  expect(shopLineExpenses([line], new Map(), [unbound])).toEqual([unbound]);
});

it("shows split parcels once each without guessing reused tracking numbers or duplicate lines", () => {
  const lines = [{ id: "1" }, { id: "2" }, { id: "2" }];
  const links = shopFulfillmentLinks(
    lines,
    ["A", "B", "C", "C"].map((trackingNumber, index) => ({
      id: String(index),
      trackingNumber,
    })),
    ["A", "A", "B", "C"].map((tracking_number) => ({
      tracking_number,
      line_items: lines,
    })),
  );
  expect(links.shipmentForItemId).toEqual(
    new Map([["1", new Set(["0", "1"])]]),
  );
  expect(links.shipmentByTracking.get("C")).toBeNull();
});

it("normalizes blank and overlong optional shipment fields while never truncating identities", () => {
  const longLoc = "L".repeat(499) + "📍";
  const longDesc = "D".repeat(4500);
  const longTracking = "T".repeat(350);
  const longCarrier = "C".repeat(350);
  const longEventId = "E".repeat(550);
  const captures = shopShipmentCaptures(
    {
      id: "ord-norm-1",
      source: "shopify",
      tracking_number: "PARENT-TRACK-1",
      carrier: "   ",
      fulfillment: {
        expectations: [
          {
            estimated_delivery_date: "2026-09-20",
            description: longDesc,
          },
        ],
        events: [
          {
            id: "ev-blank-loc",
            tracking_number: "PARENT-TRACK-1",
            carrier: "",
            type: "in_transit",
            occurred_at: "2026-09-10T10:00:00Z",
            location: "",
            description: "   ",
          },
          {
            id: longEventId,
            tracking_number: "TRACK-OVERLONG-DISPLAY",
            carrier: longCarrier,
            type: "in_transit",
            occurred_at: "2026-09-11T10:00:00Z",
            location: longLoc,
            description: longDesc,
          },
          {
            id: "ev-overlong-track",
            tracking_number: longTracking,
            type: "in_transit",
            occurred_at: "2026-09-12T10:00:00Z",
          },
        ],
      },
    },
    new Date("2026-09-12T12:00:00Z"),
    parseShortcodeFor("shopOrder", "SHO-2ABC"),
  );

  // Overlong tracking number is omitted rather than truncated into a match.
  expect(captures).toHaveLength(2);

  const first = captures[0]!;
  expect(first.source.carrierName).toBeNull();
  expect(first.shipments[0]?.observations[0]).toMatchObject({
    sourceEventKey: "ev-blank-loc",
    location: null,
    carrierName: null,
    rawStatus: "in_transit",
  });
  expect(first.shipments[0]?.observations[1]).toMatchObject({
    sourceEventKey: "shop_eta",
    rawStatus: "D".repeat(4000),
  });

  const second = captures[1]!;
  expect(second.source.carrierName).toBeNull();
  expect(second.shipments[0]?.observations[0]).toMatchObject({
    sourceEventKey: null,
    location: "L".repeat(499) + "\uFFFD",
    rawStatus: "D".repeat(4000),
    carrierName: null,
  });
});

it("strips NUL bytes from scrubbed Shop text, records, and raw record identity", () => {
  expect(scrubText("abc\0def?key=secret\0&keep=1")).toBe("abcdef?keep=1");
  expect(
    scrubRecord({
      "bad\0key": "val\0ue",
      nested: [{ text: "x\0y" }],
    }),
  ).toEqual({
    badkey: "value",
    nested: [{ text: "xy" }],
  });
  expect(
    rawShopRecordIdentity({
      id: "ord\0-123",
      seller: { name: "Shop\0Name" },
    }),
  ).toEqual({
    recordId: "ord-123",
    sellerName: "ShopName",
  });
  expect(rawShopRecordIdentity({ id: "\0\0" })).toEqual({
    recordId: "(missing id)",
    sellerName: null,
  });
});

it("normalizes Shop delivery status aliases to canonical options and preserves distinct order/pickup states", () => {
  for (const [raw, canonical, label, tone] of [
    ["CONFIRMED", "pending", "Pending", "secondary"],
    ["partially_fulfilled", "partially_fulfilled", "Partially shipped", "info"],
    ["fulfilled", "fulfilled", "Shipped", "info"],
    ["picked_up", "picked_up", "Picked up", "info"],
    ["label-printed", "label_created", "Label created", "secondary"],
    ["carrier_picked_up", "in_transit", "In transit", "info"],
    [
      "partially_delivered",
      "delivered_partially",
      "Partially delivered",
      "info",
    ],
    ["delivery_attempt", "attempted_delivery", "Delivery attempted", "warning"],
    ["on_hold", "delayed", "Delayed", "warning"],
    ["not_delivered", "exception", "Exception", "destructive"],
    ["canceled", "cancelled", "Cancelled", "destructive"],
    ["custom-status", "custom_status", "Custom status", "secondary"],
  ] as const) {
    expect(normalizeShopDeliveryStatus(raw)).toBe(canonical);
    expect(shopDeliveryStatusLabel(raw)).toBe(label);
    expect(shopDeliveryStatusTone(raw)).toBe(tone);
  }
  expect(normalizeShopDeliveryStatus("   ")).toBeNull();
});

it("keeps token extraction on intake and redacts private links and credentials on egress", async () => {
  const raw = shopOrderFixture();
  const token = "example-token";
  const payload = {
    ...raw,
    order_status_url: `https://shop.example/orders/${token}`,
    nested: [
      {
        status_url: `https://shop.example/${token}`,
        order_status_token: token,
        link: `https://shop.example/123/orders/${token}/authenticate?key=synthetic-key`,
        relative: `/orders/${token}`,
        encodedPath: `https://shop.example/%6Frders%2F${token}`,
        credentials: "synthetic-credential",
        tracking:
          "https://carrier.example/track?keep=yes&amp;t%6Fken=synthetic-token&ACCESS_TOKEN=synthetic-access&SIG=synthetic-sig&auth=synthetic-auth#here",
        userInfo: "https://synthetic-user:synthetic-password@shop.example/page",
        echoedToken: `Order confirmed for ${token}`,
      },
    ],
  };
  expect((await mapShopOrder(payload)).row.orderStatusToken).toBe(token);
  expect(tryMapSourceOnlyShopOrder(payload)?.row.orderStatusToken).toBe(token);
  const scrubbed = scrubShopOrderPayload(payload, token);
  expect(scrubbed).not.toHaveProperty("permalink_url");
  expect(scrubbed).not.toHaveProperty("order_status_url");
  expect(scrubbed.nested).toEqual([
    {
      link: "[Redacted]",
      relative: "[Redacted]",
      encodedPath: "[Redacted]",
      tracking: "https://carrier.example/track?keep=yes#here",
      userInfo: "https://shop.example/page",
      echoedToken: "Order confirmed for [Redacted]",
    },
  ]);
  expect(JSON.stringify(scrubbed)).not.toContain(token);
});
